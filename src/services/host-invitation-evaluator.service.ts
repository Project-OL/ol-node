/**
 * Host Invitation Bonus evaluator: pays the inviter for every task an invited host has reached.
 *
 * Triggered (debounced, see queues/host-invitation.queue.ts) after a points credit, a stream end,
 * or a face verification of an invited host, plus a daily sweep over every ACTIVE invitation.
 *
 * Safe under any concurrency and any number of re-runs:
 *  - progress is recomputed from the source tables every time (never a running counter);
 *  - payouts happen under a row lock on the invitation (SELECT ... FOR UPDATE), which re-reads
 *    status and the already-paid tasks inside the transaction;
 *  - host_invitation_rewards' primary key (invitee, task) and the ledger idempotency key
 *    `host-invite:{invitee}:{task}` each make a second payout of a task impossible.
 *
 * Docs: docs/flow-md/host-invitation-flow.md
 */
import { PointTxType, type HostInvitationStatus } from '@prisma/client'
import { prisma } from '../config/database'
import {
  HOST_INVITATION_TASKS,
  dueTasks,
  hostInvitationRewardIdempotencyKey,
  progressValueFor,
  type HostInvitationProgress,
} from '../config/host-invitation'
import { hostInvitationRepository } from '../repositories/hostInvitation.repository'
import { hostInvitationConfigService, tasksForConfig } from './hostInvitationConfig.service'
import { pointWalletService } from './point-wallet.service'
import { walletService } from './wallet.service'
import {
  clearHostInvitationPending,
  markHostInvitationPending,
} from '../queues/host-invitation.queue'
import { withSerializationRetry } from '../utils/txRetry'
import { rootLogger } from '../utils/rootLogger'

const log = rootLogger.child({ module: 'host-invitation-evaluator' })

const TX_TIMEOUT_MS = 20_000
/** host_invitations.status_reason set by an admin reinstate (see host-invitation.service). */
export const ADMIN_REINSTATED = 'ADMIN_REINSTATED'

export type HostInvitationEvaluation =
  | { outcome: 'disabled' | 'not_found' }
  | { outcome: 'inactive'; status: HostInvitationStatus }
  | { outcome: 'deferred'; reason: 'INVITER_NOT_ACTIVE' | 'INVITEE_NOT_ACTIVE' }
  | { outcome: 'ineligible'; reason: string }
  | {
      outcome: 'evaluated'
      paidTasks: string[]
      pointsPaid: string
      status: HostInvitationStatus
      progress: { faceVerified: boolean; liveSecondsCapped: string; receivedPoints: string }
    }

const LIVE_KEYS = HOST_INVITATION_TASKS.filter((t) => t.kind === 'LIVE').map((t) => t.key)
const RECEIVE_KEYS = HOST_INVITATION_TASKS.filter((t) => t.kind === 'RECEIVE').map((t) => t.key)
const FACE_KEYS = HOST_INVITATION_TASKS.filter((t) => t.kind === 'FACE').map((t) => t.key)

const allPaid = (keys: string[], paid: ReadonlySet<string>) => keys.every((k) => paid.has(k))

/** Same rule as faceVerificationRepository.getMeFaceState, read from the primary. */
async function isFaceVerified(userId: string): Promise<boolean> {
  const [kyc, profile] = await Promise.all([
    prisma.agencyApplicationKyc.findUnique({ where: { userId }, select: { faceVerified: true } }),
    prisma.userFaceProfile.findUnique({ where: { userId }, select: { status: true } }),
  ])
  return Boolean(kyc?.faceVerified) || profile?.status === 'INDEXED'
}

const maxBig = (a: bigint, b: bigint) => (a > b ? a : b)

async function computeProgress(
  inv: {
    inviteeUserId: string
    boundAt: Date
    faceVerified: boolean
    liveSecondsCapped: bigint
    receivedPoints: bigint
  },
  paid: ReadonlySet<string>,
  liveDailyCapMinutes: number,
): Promise<HostInvitationProgress> {
  // Finished kinds keep their snapshot: no need to keep scanning a host's whole history.
  const [faceVerified, liveSecondsCapped, receivedPoints] = await Promise.all([
    allPaid(FACE_KEYS, paid) ? true : isFaceVerified(inv.inviteeUserId),
    allPaid(LIVE_KEYS, paid)
      ? inv.liveSecondsCapped
      : hostInvitationRepository.liveSecondsCappedSince(
          inv.inviteeUserId,
          inv.boundAt,
          liveDailyCapMinutes * 60,
        ),
    allPaid(RECEIVE_KEYS, paid)
      ? inv.receivedPoints
      : hostInvitationRepository.receivedPointsSince(inv.inviteeUserId, inv.boundAt),
  ])
  return { faceVerified, liveSecondsCapped, receivedPoints }
}

export const hostInvitationEvaluatorService = {
  async evaluate(inviteeUserId: string): Promise<HostInvitationEvaluation> {
    const config = await hostInvitationConfigService.getConfigFresh()
    if (!config.enabled) return { outcome: 'disabled' }
    // Admin-set reward per task, as of now (a task already paid keeps its paid amount).
    const tasks = tasksForConfig(config)

    const inv = await hostInvitationRepository.findByInvitee(inviteeUserId)
    if (!inv) {
      await clearHostInvitationPending(inviteeUserId).catch(() => {})
      return { outcome: 'not_found' }
    }
    if (inv.status !== 'ACTIVE') {
      await clearHostInvitationPending(inviteeUserId).catch(() => {})
      return { outcome: 'inactive', status: inv.status }
    }

    // Banned / deleted / suspended accounts are not paid now. The invitation stays ACTIVE, so a
    // reactivated account is paid by its next event or the daily sweep.
    const users = await prisma.user.findMany({
      where: { id: { in: [inv.inviterUserId, inv.inviteeUserId] } },
      select: { id: true, status: true },
    })
    const statusOf = (id: string) => users.find((u) => u.id === id)?.status
    if (statusOf(inv.inviterUserId) !== 'active') {
      return { outcome: 'deferred', reason: 'INVITER_NOT_ACTIVE' }
    }
    if (statusOf(inv.inviteeUserId) !== 'active') {
      return { outcome: 'deferred', reason: 'INVITEE_NOT_ACTIVE' }
    }

    const paidRows = await hostInvitationRepository.paidRewards(inviteeUserId)
    const paidBefore = new Set(paidRows.map((r) => r.task))
    const progress = await computeProgress(inv, paidBefore, config.liveDailyCapMinutes)
    const due = dueTasks(progress, paidBefore, tasks)

    // Anti-fraud, re-checked before any payout: inviter and invitee must never have used the
    // same device (any account link, device record or session, by any login method). Skipped
    // only when an admin reinstated this invitation over the rule.
    if (due.length > 0 && inv.statusReason !== ADMIN_REINSTATED) {
      const shared = await hostInvitationRepository.findSharedDevice(
        inv.inviterUserId,
        inv.inviteeUserId,
        [inv.inviteeDeviceId, inv.inviteeStableDeviceId].filter((v): v is string => !!v),
      )
      if (shared) {
        await prisma.$transaction(async (tx) => {
          const locked = await hostInvitationRepository.lockByInvitee(tx, inviteeUserId)
          if (locked?.status !== 'ACTIVE') return
          await hostInvitationRepository.setStatus(
            inviteeUserId,
            { status: 'INELIGIBLE', reason: 'SHARED_DEVICE', changedBy: null },
            tx,
          )
        })
        await clearHostInvitationPending(inviteeUserId).catch(() => {})
        log.warn(
          { inviteeUserId, inviterUserId: inv.inviterUserId },
          'host invitation: shared device, marked ineligible',
        )
        return { outcome: 'ineligible', reason: 'SHARED_DEVICE' }
      }
    }

    const settled = await withSerializationRetry(() =>
      prisma.$transaction(
        async (tx) => {
          const locked = await hostInvitationRepository.lockByInvitee(tx, inviteeUserId)
          if (!locked || locked.status !== 'ACTIVE') {
            return { skipped: true as const, status: locked?.status ?? null }
          }
          // Re-read under the lock: a concurrent evaluation may have paid some tasks already.
          const current = await tx.hostInvitation.findUniqueOrThrow({ where: { inviteeUserId } })
          const paidNow = await hostInvitationRepository.paidRewards(inviteeUserId, tx)
          const paidKeys = new Set(paidNow.map((r) => r.task))
          // Progress only grows; never let an older concurrent computation lower the snapshot.
          const effective: HostInvitationProgress = {
            faceVerified: progress.faceVerified || current.faceVerified,
            liveSecondsCapped: maxBig(progress.liveSecondsCapped, current.liveSecondsCapped),
            receivedPoints: maxBig(progress.receivedPoints, current.receivedPoints),
          }
          const toPay = dueTasks(effective, paidKeys, tasks)

          let newPoints = 0n
          for (const task of toPay) {
            const credit = await pointWalletService.creditInTransaction(
              locked.inviter_user_id,
              task.rewardPoints,
              PointTxType.HOST_INVITATION_REWARD,
              tx,
              {
                idempotencyKey: hostInvitationRewardIdempotencyKey(inviteeUserId, task.key),
                refId: inviteeUserId,
                description: `Host invitation reward: ${task.label}`,
                metadata: {
                  inviteeUserId,
                  task: task.key,
                  progressValue: progressValueFor(task, effective).toString(),
                },
                // Excluded from livestream XP; commission/ranking skip this tx type.
                applyLivestreamLevel: false,
              },
            )
            await tx.hostInvitationReward.create({
              data: {
                inviteeUserId,
                task: task.key,
                inviterUserId: locked.inviter_user_id,
                pointsAmount: task.rewardPoints,
                progressValue: progressValueFor(task, effective),
                ledgerEntryId: credit.ledgerEntryId,
              },
            })
            newPoints += task.rewardPoints
          }

          const paidCount = paidKeys.size + toPay.length
          const pointsPaid = paidNow.reduce((sum, r) => sum + r.pointsAmount, 0n) + newPoints
          const completed = paidCount >= HOST_INVITATION_TASKS.length
          await hostInvitationRepository.updateSnapshot(
            inviteeUserId,
            {
              ...effective,
              rewardsPaidCount: paidCount,
              pointsPaid,
              ...(completed ? { status: 'COMPLETED' as const, statusReason: null } : {}),
            },
            tx,
          )
          return {
            skipped: false as const,
            inviterUserId: locked.inviter_user_id,
            paidTasks: toPay.map((t) => t.key),
            newPoints,
            status: (completed ? 'COMPLETED' : 'ACTIVE') as HostInvitationStatus,
            effective,
          }
        },
        { timeout: TX_TIMEOUT_MS },
      ),
    )

    if (settled.skipped) {
      await clearHostInvitationPending(inviteeUserId).catch(() => {})
      return { outcome: 'inactive', status: settled.status ?? 'VOID' }
    }

    // Post-commit, best effort: balance cache + pending set.
    if (settled.newPoints > 0n) {
      await walletService
        .adjustPointBalanceCache(settled.inviterUserId, settled.newPoints)
        .catch(() => {})
      log.info(
        { inviteeUserId, inviterUserId: settled.inviterUserId, tasks: settled.paidTasks },
        'host invitation rewards paid',
      )
    }
    if (settled.status === 'COMPLETED') {
      await clearHostInvitationPending(inviteeUserId).catch(() => {})
    } else {
      await markHostInvitationPending(inviteeUserId).catch(() => {})
    }

    return {
      outcome: 'evaluated',
      paidTasks: settled.paidTasks,
      pointsPaid: settled.newPoints.toString(),
      status: settled.status,
      progress: {
        faceVerified: settled.effective.faceVerified,
        liveSecondsCapped: settled.effective.liveSecondsCapped.toString(),
        receivedPoints: settled.effective.receivedPoints.toString(),
      },
    }
  },
}
