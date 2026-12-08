/**
 * Host Invitation Bonus: binding an inviter at signup, the inviter's views (app), and the admin
 * user-detail "Invitations" tab + admin actions. Payouts: host-invitation-evaluator.service.ts.
 * Docs: docs/flow-md/host-invitation-flow.md
 */
import type { HostInvitationStatus } from '@prisma/client'
import { prismaRead } from '../config/database'
import {
  HOST_INVITATION_MAX_REWARD_POINTS,
  HOST_INVITATION_TASKS,
  buildTaskViews,
  type HostInvitationTaskView,
} from '../config/host-invitation'
import { AppError } from '../middlewares/errorHandler'
import { InviteCodeSchema, type HostInvitationListSort } from '../models/hostInvitation.schemas'
import {
  enqueueHostInvitationEvaluation,
  clearHostInvitationPending,
  markHostInvitationPending,
} from '../queues/host-invitation.queue'
import { hostInvitationRepository } from '../repositories/hostInvitation.repository'
import { hostInvitationConfigService } from './hostInvitationConfig.service'
import { buildUserDisplayName } from '../utils/user-display'
import { rootLogger } from '../utils/rootLogger'

const log = rootLogger.child({ module: 'host-invitation' })

export type InviteBindOutcome = {
  status: 'BOUND' | 'INELIGIBLE'
  /** Set when INELIGIBLE: NO_DEVICE_ID | SHARED_DEVICE | DEVICE_ALREADY_INVITED. */
  reason: string | null
  inviter: { publicId: string; displayName: string; avatarUrl: string | null }
}

type InviterCard = {
  userId: string
  publicId: string
  displayName: string
  avatarUrl: string | null
}

function parseCode(raw: string): bigint {
  const parsed = InviteCodeSchema.safeParse(raw)
  if (!parsed.success) throw new AppError(400, 'Invalid invite code', 'INVALID_INVITE_CODE')
  return BigInt(parsed.data)
}

/** Resolve a code to an active inviter other than `selfUserId`, or throw INVALID_INVITE_CODE. */
async function resolveInviter(rawCode: string, selfUserId: string) {
  const code = parseCode(rawCode)
  const inviter = await hostInvitationRepository.findUserByInviteCode(code)
  if (!inviter || inviter.id === selfUserId || inviter.status !== 'active') {
    throw new AppError(400, 'Invite code not found', 'INVALID_INVITE_CODE')
  }
  return inviter
}

async function inviterCard(userId: string): Promise<InviterCard | null> {
  const u = await prismaRead.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      username: true,
      firstName: true,
      lastName: true,
      avatarUrl: true,
      defaultPublicId: true,
    },
  })
  if (!u) return null
  return {
    userId: u.id,
    publicId: u.defaultPublicId.toString(),
    displayName: buildUserDisplayName(u),
    avatarUrl: u.avatarUrl,
  }
}

type ListQuery = { limit: number; cursor?: string; sort?: HostInvitationListSort }

type ListCursor =
  | { sort: 'recent'; boundAt: Date; inviteeUserId: string }
  | { sort: 'rewards'; pointsPaid: bigint; inviteeUserId: string }

/** `recent`: `${boundAt ISO}|${id}`. `rewards`: `p:${pointsPaid}|${id}`. */
function encodeCursor(
  sort: HostInvitationListSort,
  row: { boundAt: Date; pointsPaid: bigint; inviteeUserId: string },
): string {
  return sort === 'rewards'
    ? `p:${row.pointsPaid.toString()}|${row.inviteeUserId}`
    : `${row.boundAt.toISOString()}|${row.inviteeUserId}`
}

function decodeCursor(sort: HostInvitationListSort, raw?: string): ListCursor | undefined {
  if (!raw) return undefined
  const bad = () => new AppError(400, 'Invalid cursor', 'INVALID_REQUEST')
  const [key, id] = raw.split('|')
  if (!key || !id || !/^[0-9a-f-]{36}$/i.test(id)) throw bad()
  if (sort === 'rewards') {
    // A cursor from the other sort order is rejected rather than silently misread.
    const m = /^p:(\d{1,19})$/.exec(key)
    if (!m) throw bad()
    return { sort, pointsPaid: BigInt(m[1]!), inviteeUserId: id }
  }
  const boundAt = new Date(key)
  if (key.startsWith('p:') || Number.isNaN(boundAt.getTime())) throw bad()
  return { sort, boundAt, inviteeUserId: id }
}

export type InviteeView = {
  inviteeUserId: string
  publicId: string
  displayName: string
  avatarUrl: string | null
  status: HostInvitationStatus
  statusReason: string | null
  boundAt: string
  evaluatedAt: string | null
  progress: { faceVerified: boolean; liveSecondsCapped: string; receivedPoints: string }
  rewardsPaidCount: number
  pointsCredited: string
  pointsPending: string
  tasks: HostInvitationTaskView[]
}

/**
 * Invitee rows with per-task progress, for the app and the admin tab. Newest first, or with
 * `sort: 'rewards'` ranked by the points the inviter earned from each invitee.
 */
async function listInvitees(
  inviterUserId: string,
  query: ListQuery,
): Promise<{ items: InviteeView[]; nextCursor: string | null }> {
  const sort = query.sort ?? 'recent'
  const rows = await hostInvitationRepository.listByInviter(inviterUserId, {
    limit: query.limit,
    cursor: decodeCursor(sort, query.cursor),
    sort,
  })
  const page = rows.slice(0, query.limit)
  const rewards = await hostInvitationRepository.paidRewardsForInvitees(
    page.map((r) => r.inviteeUserId),
  )
  const items = page.map((r): InviteeView => {
    const paid = new Map(
      rewards
        .filter((w) => w.inviteeUserId === r.inviteeUserId)
        .map((w) => [w.task, { paidAt: w.paidAt, ledgerEntryId: w.ledgerEntryId }]),
    )
    const credited = rewards
      .filter((w) => w.inviteeUserId === r.inviteeUserId)
      .reduce((s, w) => s + w.pointsAmount, 0n)
    return {
      inviteeUserId: r.inviteeUserId,
      publicId: r.invitee.publicId.toString(),
      displayName: buildUserDisplayName(r.invitee),
      avatarUrl: r.invitee.avatarUrl,
      status: r.status,
      statusReason: r.statusReason,
      boundAt: r.boundAt.toISOString(),
      evaluatedAt: r.evaluatedAt?.toISOString() ?? null,
      progress: {
        faceVerified: r.faceVerified,
        liveSecondsCapped: r.liveSecondsCapped.toString(),
        receivedPoints: r.receivedPoints.toString(),
      },
      rewardsPaidCount: paid.size,
      pointsCredited: credited.toString(),
      // Only an ACTIVE invitation can still earn; others have nothing pending.
      pointsPending:
        r.status === 'ACTIVE' ? (HOST_INVITATION_MAX_REWARD_POINTS - credited).toString() : '0',
      tasks: buildTaskViews(
        {
          faceVerified: r.faceVerified,
          liveSecondsCapped: r.liveSecondsCapped,
          receivedPoints: r.receivedPoints,
        },
        paid,
      ),
    }
  })
  const last = page[page.length - 1]
  return {
    items,
    nextCursor: rows.length > query.limit && last ? encodeCursor(sort, last) : null,
  }
}

function taskReference() {
  return HOST_INVITATION_TASKS.map((t) => ({
    task: t.key,
    order: t.order,
    phase: t.phase,
    kind: t.kind,
    label: t.label,
    unit: t.kind === 'LIVE' ? 'seconds' : t.kind === 'RECEIVE' ? 'points' : 'boolean',
    stageSize: t.stageSize.toString(),
    cumulativeTarget: t.cumulativeTarget.toString(),
    rewardPoints: t.rewardPoints.toString(),
  }))
}

export const hostInvitationService = {
  /**
   * Called by signup complete-profile BEFORE the profile is saved: throws INVALID_INVITE_CODE
   * for a code that matches no active user (or the user themself), so the user can fix it.
   * A shared device does NOT fail signup: the invitation is stored INELIGIBLE (admin-visible).
   */
  async bindAtSignup(params: {
    inviteeUserId: string
    inviteCode: string
    deviceId: string | null
  }): Promise<InviteBindOutcome> {
    const inviter = await resolveInviter(params.inviteCode, params.inviteeUserId)
    const deviceId = params.deviceId?.trim() || null

    let reason: string | null = null
    if (!deviceId) {
      reason = 'NO_DEVICE_ID'
    } else if (
      await hostInvitationRepository.findSharedDevice(inviter.id, params.inviteeUserId, [deviceId])
    ) {
      reason = 'SHARED_DEVICE'
    } else if (
      await hostInvitationRepository.findOtherInviteeOnDevice(deviceId, params.inviteeUserId)
    ) {
      reason = 'DEVICE_ALREADY_INVITED'
    }
    const status: HostInvitationStatus = reason ? 'INELIGIBLE' : 'ACTIVE'

    await hostInvitationRepository.upsertForSignup({
      inviteeUserId: params.inviteeUserId,
      inviterUserId: inviter.id,
      inviteCode: parseCode(params.inviteCode).toString(),
      status,
      statusReason: reason,
      inviteeDeviceId: deviceId,
    })
    try {
      if (status === 'ACTIVE') await markHostInvitationPending(params.inviteeUserId)
      else await clearHostInvitationPending(params.inviteeUserId)
    } catch (err) {
      log.warn(
        { err, inviteeUserId: params.inviteeUserId },
        'pending set update failed (sweep repairs)',
      )
    }
    if (reason) {
      log.warn(
        { inviteeUserId: params.inviteeUserId, inviterUserId: inviter.id, reason },
        'host invitation bound as ineligible',
      )
    }

    const card = await inviterCard(inviter.id)
    return {
      status: reason ? 'INELIGIBLE' : 'BOUND',
      reason,
      inviter: {
        publicId: card?.publicId ?? inviter.defaultPublicId.toString(),
        displayName: card?.displayName ?? '',
        avatarUrl: card?.avatarUrl ?? null,
      },
    }
  },

  /** GET /invitation/code/:code: preview who a code belongs to (signup screen check). */
  async lookupCode(rawCode: string, selfUserId: string) {
    const inviter = await resolveInviter(rawCode, selfUserId)
    const card = await inviterCard(inviter.id)
    return {
      valid: true,
      inviter: {
        publicId: card?.publicId ?? inviter.defaultPublicId.toString(),
        displayName: card?.displayName ?? '',
        avatarUrl: card?.avatarUrl ?? null,
      },
    }
  },

  /** GET /invitation/me: my code, totals and the task table. */
  async getMine(userId: string, shareLinkBase: string | null) {
    const [me, summary, config] = await Promise.all([
      prismaRead.user.findUnique({ where: { id: userId }, select: { defaultPublicId: true } }),
      hostInvitationRepository.summaryForInviter(userId),
      hostInvitationConfigService.getConfig(),
    ])
    if (!me) throw new AppError(404, 'User not found', 'USER_NOT_FOUND')
    const code = me.defaultPublicId.toString()
    return {
      enabled: config.enabled,
      inviteCode: code,
      shareLink: shareLinkBase ? `${shareLinkBase.replace(/\/+$/, '')}/${code}` : null,
      maxRewardPointsPerInvite: HOST_INVITATION_MAX_REWARD_POINTS.toString(),
      liveDailyCapMinutes: config.liveDailyCapMinutes,
      totals: {
        invited: summary.total,
        active: summary.counts.ACTIVE,
        completed: summary.counts.COMPLETED,
        ineligible: summary.counts.INELIGIBLE + summary.counts.VOID,
        rewardsPaid: summary.rewardsPaid,
        pointsEarned: summary.pointsEarned.toString(),
      },
      tasks: taskReference(),
    }
  },

  /** GET /invitation/invitees: the inviter's list (device / admin fields left out). */
  async listMyInvitees(userId: string, query: ListQuery) {
    const page = await listInvitees(userId, query)
    return {
      items: page.items.map(({ statusReason: _r, ...rest }) => rest),
      nextCursor: page.nextCursor,
    }
  },

  /** Admin user-detail "Invitations" tab: who invited this user + everyone they invited. */
  async getAdminUserInvitations(userId: string, query: ListQuery) {
    const [user, invitedByRow, summary, page] = await Promise.all([
      prismaRead.user.findUnique({ where: { id: userId }, select: { id: true } }),
      prismaRead.hostInvitation.findUnique({ where: { inviteeUserId: userId } }),
      hostInvitationRepository.summaryForInviter(userId),
      listInvitees(userId, query),
    ])
    if (!user) throw new AppError(404, 'User not found', 'USER_NOT_FOUND')
    const inviter = invitedByRow ? await inviterCard(invitedByRow.inviterUserId) : null
    return {
      invitedBy: invitedByRow
        ? {
            inviter,
            inviteCode: invitedByRow.inviteCode,
            status: invitedByRow.status,
            statusReason: invitedByRow.statusReason,
            boundAt: invitedByRow.boundAt.toISOString(),
            inviteeDeviceId: invitedByRow.inviteeDeviceId,
            rewardsPaidCount: invitedByRow.rewardsPaidCount,
            pointsPaid: invitedByRow.pointsPaid.toString(),
          }
        : null,
      summary: {
        invited: summary.total,
        byStatus: summary.counts,
        rewardsPaid: summary.rewardsPaid,
        pointsEarned: summary.pointsEarned.toString(),
        maxRewardPointsPerInvite: HOST_INVITATION_MAX_REWARD_POINTS.toString(),
      },
      invitees: page.items,
      nextCursor: page.nextCursor,
    }
  },

  /** Admin: stop an invitation (no further payouts; paid rewards stay). */
  async adminVoid(inviteeUserId: string, adminUserId: string) {
    const inv = await hostInvitationRepository.findByInvitee(inviteeUserId)
    if (!inv) throw new AppError(404, 'Invitation not found', 'INVITATION_NOT_FOUND')
    if (inv.status === 'VOID') return { inviteeUserId, status: 'VOID' as const }
    if (inv.status === 'COMPLETED') {
      throw new AppError(409, 'Every task is already paid', 'INVITATION_COMPLETED')
    }
    // The admin's free-text reason goes to the admin audit log; the row stores a fixed code.
    await hostInvitationRepository.setStatus(inviteeUserId, {
      status: 'VOID',
      reason: 'ADMIN_VOID',
      changedBy: adminUserId,
    })
    await clearHostInvitationPending(inviteeUserId).catch(() => {})
    return { inviteeUserId, status: 'VOID' as const }
  },

  /**
   * Admin: put a VOID / INELIGIBLE invitation back to ACTIVE. Reason ADMIN_REINSTATED also tells
   * the evaluator to skip the shared-device re-check (the admin overrode it on purpose).
   */
  async adminReinstate(inviteeUserId: string, adminUserId: string) {
    const inv = await hostInvitationRepository.findByInvitee(inviteeUserId)
    if (!inv) throw new AppError(404, 'Invitation not found', 'INVITATION_NOT_FOUND')
    if (inv.status === 'ACTIVE' || inv.status === 'COMPLETED') {
      return { inviteeUserId, status: inv.status }
    }
    await hostInvitationRepository.setStatus(inviteeUserId, {
      status: 'ACTIVE',
      reason: 'ADMIN_REINSTATED',
      changedBy: adminUserId,
    })
    await markHostInvitationPending(inviteeUserId).catch(() => {})
    await enqueueHostInvitationEvaluation(inviteeUserId, { immediate: true }).catch(() => {})
    return { inviteeUserId, status: 'ACTIVE' as const }
  },

  /** Admin: evaluate now (normally automatic). */
  async adminEvaluateNow(inviteeUserId: string) {
    const inv = await hostInvitationRepository.findByInvitee(inviteeUserId)
    if (!inv) throw new AppError(404, 'Invitation not found', 'INVITATION_NOT_FOUND')
    const { hostInvitationEvaluatorService } = await import('./host-invitation-evaluator.service')
    return hostInvitationEvaluatorService.evaluate(inviteeUserId)
  },
}
