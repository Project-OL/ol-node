/**
 * Host Invitation Bonus: binding an inviter at signup, the inviter's views (app), and the admin
 * user-detail "Invitations" tab + admin actions. Payouts: host-invitation-evaluator.service.ts.
 * Docs: docs/flow-md/host-invitation-flow.md
 */
import type { HostInvitationStatus } from '@prisma/client'
import { prismaRead } from '../config/database'
import {
  buildTaskViews,
  type HostInvitationTask,
  type HostInvitationTaskView,
} from '../config/host-invitation'
import { AppError } from '../middlewares/errorHandler'
import {
  InviteCodeSchema,
  type HostInvitationAdminListQuery,
  type HostInvitationListSort,
  type HostInvitationRangeQuery,
  type HostInvitationTopInvitersQuery,
} from '../models/hostInvitation.schemas'
import {
  enqueueHostInvitationEvaluation,
  clearHostInvitationPending,
  markHostInvitationPending,
} from '../queues/host-invitation.queue'
import { hostInvitationRepository } from '../repositories/hostInvitation.repository'
import {
  hostInvitationConfigService,
  tasksForConfig,
  type HostInvitationConfigDto,
} from './hostInvitationConfig.service'
import { parseStableDeviceId, stableDeviceService } from './stableDevice.service'
import { buildUserDisplayName } from '../utils/user-display'
import { rootLogger } from '../utils/rootLogger'

const log = rootLogger.child({ module: 'host-invitation' })

export type InviteBindOutcome = {
  status: 'BOUND' | 'INELIGIBLE'
  /**
   * Set when INELIGIBLE: NO_DEVICE_ID | SHARED_DEVICE | DEVICE_ALREADY_INVITED |
   * DEVICE_HAS_OTHER_ACCOUNT.
   */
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

/** Admin filter value → user id: a public id (default / current / VIP) or a user UUID. */
async function resolveUserRef(ref: string): Promise<string | null> {
  const v = ref.trim()
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return v
  if (!/^\d{1,19}$/.test(v)) return null
  const u = await hostInvitationRepository.findUserByInviteCode(BigInt(v))
  return u?.id ?? null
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
  /** Rewards the INVITER has earned from this invitee (points). */
  pointsCredited: string
  /** Rewards still earnable from this invitee at the current task rewards (0 unless ACTIVE). */
  pointsPending: string
  /**
   * The INVITEE's own earnings since joining: receiving points (live / lucky / video-call /
   * chat gifts + call minutes), the same definition as the receiving tasks, live (not capped
   * at the last task's target).
   */
  earnings: string
  tasks: HostInvitationTaskView[]
}

/**
 * Invitee rows with per-task progress, for the app and the admin tab. Newest first, or with
 * `sort: 'rewards'` ranked by the points the inviter earned from each invitee.
 */
async function listInvitees(
  inviterUserId: string,
  query: ListQuery,
): Promise<{
  items: InviteeView[]
  nextCursor: string | null
  config: HostInvitationConfigDto
}> {
  const sort = query.sort ?? 'recent'
  const rows = await hostInvitationRepository.listByInviter(inviterUserId, {
    limit: query.limit,
    cursor: decodeCursor(sort, query.cursor),
    sort,
  })
  const page = rows.slice(0, query.limit)
  const [rewards, earnings, config] = await Promise.all([
    hostInvitationRepository.paidRewardsForInvitees(page.map((r) => r.inviteeUserId)),
    hostInvitationRepository.receivedPointsForInvitees(
      page.map((r) => ({ userId: r.inviteeUserId, since: r.boundAt })),
    ),
    hostInvitationConfigService.getConfig(),
  ])
  const tasks = tasksForConfig(config)
  const items = page.map((r): InviteeView => {
    const mine = rewards.filter((w) => w.inviteeUserId === r.inviteeUserId)
    const paid = new Map(
      mine.map((w) => [
        w.task,
        { paidAt: w.paidAt, ledgerEntryId: w.ledgerEntryId, pointsAmount: w.pointsAmount },
      ]),
    )
    const credited = mine.reduce((s, w) => s + w.pointsAmount, 0n)
    const stillEarnable = tasks
      .filter((t) => !paid.has(t.key))
      .reduce((s, t) => s + t.rewardPoints, 0n)
    // Never below the snapshot: the ledger read can lag the primary (read replica).
    const earned = earnings.get(r.inviteeUserId) ?? 0n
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
      pointsPending: r.status === 'ACTIVE' ? stillEarnable.toString() : '0',
      earnings: (earned > r.receivedPoints ? earned : r.receivedPoints).toString(),
      tasks: buildTaskViews(
        {
          faceVerified: r.faceVerified,
          liveSecondsCapped: r.liveSecondsCapped,
          receivedPoints: r.receivedPoints,
        },
        paid,
        tasks,
      ),
    }
  })
  const last = page[page.length - 1]
  return {
    items,
    nextCursor: rows.length > query.limit && last ? encodeCursor(sort, last) : null,
    config,
  }
}

function taskReference(tasks: readonly HostInvitationTask[]) {
  return tasks.map((t) => ({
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
    /** App install id (`deviceId` in the auth body / session); resets on reinstall. */
    deviceId: string | null
    /** Stable phone id (`X-Stable-Device-Id`: Android ANDROID_ID / iOS Keychain UUID). */
    stableDeviceId?: string | null
  }): Promise<InviteBindOutcome> {
    const inviter = await resolveInviter(params.inviteCode, params.inviteeUserId)
    const deviceId = params.deviceId?.trim() || null
    const stableDeviceId = parseStableDeviceId(params.stableDeviceId)
    if (stableDeviceId) {
      // Recorded now (not only by the auth hook) so later signups on this phone see it.
      await stableDeviceService.record(params.inviteeUserId, stableDeviceId).catch((err) => {
        log.warn({ err, inviteeUserId: params.inviteeUserId }, 'stable device record failed')
      })
    }
    const ids = [deviceId, stableDeviceId].filter((v): v is string => !!v)

    let reason: string | null = null
    if (ids.length === 0) {
      reason = 'NO_DEVICE_ID'
    } else if (
      await hostInvitationRepository.findSharedDevice(inviter.id, params.inviteeUserId, ids)
    ) {
      reason = 'SHARED_DEVICE'
    } else if (
      await hostInvitationRepository.findOtherInviteeOnDevice(
        { deviceId, stableDeviceId },
        params.inviteeUserId,
      )
    ) {
      reason = 'DEVICE_ALREADY_INVITED'
    } else if (await hostInvitationRepository.findOtherAccountOnDevice(params.inviteeUserId, ids)) {
      // Only the first account on a phone can be an invited host (a second signup with a new
      // number / email on the same phone is not a new host).
      reason = 'DEVICE_HAS_OTHER_ACCOUNT'
    }
    const status: HostInvitationStatus = reason ? 'INELIGIBLE' : 'ACTIVE'

    await hostInvitationRepository.upsertForSignup({
      inviteeUserId: params.inviteeUserId,
      inviterUserId: inviter.id,
      inviteCode: parseCode(params.inviteCode).toString(),
      status,
      statusReason: reason,
      inviteeDeviceId: deviceId,
      inviteeStableDeviceId: stableDeviceId,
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
      maxRewardPointsPerInvite: config.maxRewardPointsPerInvite,
      liveDailyCapMinutes: config.liveDailyCapMinutes,
      totals: {
        invited: summary.total,
        active: summary.counts.ACTIVE,
        completed: summary.counts.COMPLETED,
        ineligible: summary.counts.INELIGIBLE + summary.counts.VOID,
        rewardsPaid: summary.rewardsPaid,
        pointsEarned: summary.pointsEarned.toString(),
      },
      tasks: taskReference(tasksForConfig(config)),
    }
  },

  /** GET /invitation/tasks: the task table with the current rewards (for a dynamic page). */
  async getTasks() {
    const config = await hostInvitationConfigService.getConfig()
    return {
      enabled: config.enabled,
      maxRewardPointsPerInvite: config.maxRewardPointsPerInvite,
      liveDailyCapMinutes: config.liveDailyCapMinutes,
      tasks: taskReference(tasksForConfig(config)),
    }
  },

  /** GET /invitation/invitees: the inviter's list (device / admin fields left out). */
  async listMyInvitees(userId: string, query: ListQuery) {
    const page = await listInvitees(userId, query)
    // The app shows `earnings` as its "Earning" column. The admin switch can make that column
    // the inviter's reward from this invitee instead (same field and type, no app change).
    // Admin views keep the invitee's own receiving; `pointsCredited` is unchanged here.
    const inviterReward = page.config.appEarningsColumn === 'INVITER_REWARD'
    return {
      items: page.items.map(({ statusReason: _r, ...rest }) =>
        inviterReward ? { ...rest, earnings: rest.pointsCredited } : rest,
      ),
      nextCursor: page.nextCursor,
    }
  },

  /** Admin user-detail "Invitations" tab: who invited this user + everyone they invited. */
  async getAdminUserInvitations(userId: string, query: ListQuery) {
    const [user, invitedByRow, summary, page, config] = await Promise.all([
      prismaRead.user.findUnique({ where: { id: userId }, select: { id: true } }),
      prismaRead.hostInvitation.findUnique({ where: { inviteeUserId: userId } }),
      hostInvitationRepository.summaryForInviter(userId),
      listInvitees(userId, query),
      hostInvitationConfigService.getConfig(),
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
            inviteeStableDeviceId: invitedByRow.inviteeStableDeviceId,
            rewardsPaidCount: invitedByRow.rewardsPaidCount,
            pointsPaid: invitedByRow.pointsPaid.toString(),
          }
        : null,
      summary: {
        invited: summary.total,
        byStatus: summary.counts,
        rewardsPaid: summary.rewardsPaid,
        pointsEarned: summary.pointsEarned.toString(),
        maxRewardPointsPerInvite: config.maxRewardPointsPerInvite,
      },
      invitees: page.items,
      nextCursor: page.nextCursor,
    }
  },

  /** Admin Host Invitations page: platform totals (optionally for a bound/paid date range). */
  async adminOverview(range: HostInvitationRangeQuery) {
    const [o, config] = await Promise.all([
      hostInvitationRepository.overviewForAdmin(range),
      hostInvitationConfigService.getConfig(),
    ])
    return {
      range: { from: range.from?.toISOString() ?? null, to: range.to?.toISOString() ?? null },
      invitations: { total: o.total, byStatus: o.counts, inviters: o.inviters },
      /** INELIGIBLE / VOID invitations by reason (SHARED_DEVICE, DEVICE_ALREADY_INVITED…). */
      flaggedByReason: o.reasons.sort((a, b) => b.count - a.count),
      paid: {
        allTime: { rewards: o.paidAll.rewards, points: o.paidAll.points.toString() },
        inRange: { rewards: o.paidInRange.rewards, points: o.paidInRange.points.toString() },
      },
      config,
    }
  },

  /** Admin Host Invitations page: every invitation (filters + keyset paging, newest first). */
  async adminListAll(query: HostInvitationAdminListQuery) {
    const [inviterUserId, inviteeUserId] = await Promise.all([
      query.inviter ? resolveUserRef(query.inviter) : undefined,
      query.invitee ? resolveUserRef(query.invitee) : undefined,
    ])
    // A filter naming nobody matches nothing (instead of being ignored).
    if (inviterUserId === null || inviteeUserId === null) return { items: [], nextCursor: null }
    const cursor = decodeCursor('recent', query.cursor)
    const rows = await hostInvitationRepository.listAllForAdmin({
      limit: query.limit,
      cursor: cursor?.sort === 'recent' ? cursor : undefined,
      status: query.status,
      reason: query.reason,
      inviterUserId,
      inviteeUserId,
      from: query.from,
      to: query.to,
    })
    const page = rows.slice(0, query.limit)
    const earnings = await hostInvitationRepository.receivedPointsForInvitees(
      page.map((r) => ({ userId: r.inviteeUserId, since: r.boundAt })),
    )
    const card = (u: (typeof page)[number]['invitee']) => ({
      userId: u.id,
      publicId: u.defaultPublicId.toString(),
      currentPublicId: u.publicId.toString(),
      displayName: buildUserDisplayName(u),
      avatarUrl: u.avatarUrl,
      accountStatus: u.status,
    })
    const last = page[page.length - 1]
    return {
      items: page.map((r) => {
        const earned = earnings.get(r.inviteeUserId) ?? 0n
        return {
          invitee: card(r.invitee),
          inviter: card(r.inviter),
          inviteCode: r.inviteCode,
          status: r.status,
          statusReason: r.statusReason,
          statusChangedAt: r.statusChangedAt?.toISOString() ?? null,
          boundAt: r.boundAt.toISOString(),
          inviteeDeviceId: r.inviteeDeviceId,
          progress: {
            faceVerified: r.faceVerified,
            liveSecondsCapped: r.liveSecondsCapped.toString(),
            receivedPoints: r.receivedPoints.toString(),
          },
          earnings: (earned > r.receivedPoints ? earned : r.receivedPoints).toString(),
          rewardsPaidCount: r.rewardsPaidCount,
          pointsPaid: r.pointsPaid.toString(),
        }
      }),
      nextCursor: rows.length > query.limit && last ? encodeCursor('recent', last) : null,
    }
  },

  /** Admin Host Invitations page: inviters ranked by points / invitees / ineligible invitees. */
  async adminTopInviters(query: HostInvitationTopInvitersQuery) {
    const rows = await hostInvitationRepository.topInvitersForAdmin(query)
    const users = await prismaRead.user.findMany({
      where: { id: { in: rows.map((r) => r.inviter_user_id) } },
      select: {
        id: true,
        username: true,
        firstName: true,
        lastName: true,
        avatarUrl: true,
        defaultPublicId: true,
        status: true,
      },
    })
    const byId = new Map(users.map((u) => [u.id, u]))
    return {
      sort: query.sort,
      range: { from: query.from?.toISOString() ?? null, to: query.to?.toISOString() ?? null },
      items: rows.map((r, i) => {
        const u = byId.get(r.inviter_user_id)
        return {
          rank: i + 1,
          inviter: {
            userId: r.inviter_user_id,
            publicId: u?.defaultPublicId.toString() ?? '',
            displayName: u ? buildUserDisplayName(u) : '',
            avatarUrl: u?.avatarUrl ?? null,
            accountStatus: u?.status ?? null,
          },
          invited: r.invited,
          active: r.active,
          completed: r.completed,
          ineligible: r.ineligible,
          voided: r.voided,
          /** Share of this inviter's invitees flagged ineligible (0..100), a fraud signal. */
          ineligiblePercent: r.invited > 0 ? Math.round((r.ineligible * 100) / r.invited) : 0,
          rewardsPaid: r.rewards_paid,
          pointsPaid: r.points_paid.toString(),
        }
      }),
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
