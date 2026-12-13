import { prismaRead } from '../config/database'
import { RedisKeys, redisClient } from '../config/redis'
import { rootLogger } from '../utils/rootLogger'
import { accountDeletionAdminService } from './accountDeletionAdmin.service'
import { agencyAdminService } from './agencyAdmin.service'
import { faceVerificationAdminService } from './face-verification-admin.service'
import { gcpBillingCostService } from './gcp-billing-cost.service'
import { hostInvitationService } from './host-invitation.service'
import { ledgerAccountRoleService } from './ledgerAccountRole.service'
import { masterLedgerService } from './masterLedger.service'
import { otpDeliveryAuditService } from './otp-delivery-audit.service'
import { paymentAttentionService } from './payment-attention.service'
import { pushNotificationAdminService } from './pushNotificationAdmin.service'
import { istDayRange, istToday, trafficAdminService } from './traffic-admin.service'
import { userRestrictionService } from './userRestriction.service'

const log = rootLogger.child({ module: 'admin-overview' })

/** Short cache: the Home page polls, and several sources are aggregate queries. */
export const ADMIN_OVERVIEW_TTL_SEC = 60

/** Withdrawals that still need someone to act (not PAID / FAILED / REJECTED). */
const OPEN_WITHDRAWAL_STATUSES = [
  'PENDING',
  'KYC_CHECK',
  'APPROVED',
  'PROCESSING',
  'PENDING_PLATFORM',
  'DISPUTED',
  'WAITING',
] as const

type Section<T> = T | { error: string }

/** Run one source; a failure becomes `{ error }` so one broken source never blanks the page. */
async function section<T>(name: string, fn: () => Promise<T>): Promise<Section<T>> {
  try {
    return await fn()
  } catch (err) {
    log.warn({ err, section: name }, 'admin overview section failed')
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
}

async function build() {
  const now = new Date()
  const today = istToday(now.getTime())
  const { from: istStart } = istDayRange(today)
  const istYesterday = new Date(istStart.getTime() - 86_400_000)
  const ist7d = new Date(istStart.getTime() - 6 * 86_400_000)
  const utcStart = startOfUtcDay(now)
  const utcMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))

  const [
    live,
    users,
    face,
    agency,
    payroll,
    gifts,
    finance,
    payments,
    support,
    moderation,
    deletions,
    otp,
    push,
    hostInvitations,
    infra,
  ] = await Promise.all([
    // Traffic tab (Redis presence + Live-server's traffic:live:now) + live_streams.is_live.
    section('live', async () => {
      const t = await trafficAdminService.now()
      const liveNow = await prismaRead.liveStream.count({ where: { isLive: true } })
      return {
        onlineUsers: t.onlineUsers,
        hostsLive: t.live?.hostsLive ?? null,
        viewers: t.live?.viewers ?? null,
        callsActive: t.live?.callsActive ?? null,
        liveStreams: liveNow,
      }
    }),
    // Users tab: users table, IST calendar days.
    section('users', async () => {
      const [total, today, yesterday, last7d, deactivating] = await Promise.all([
        prismaRead.user.count({ where: { status: { not: 'deleted' } } }),
        prismaRead.user.count({ where: { createdAt: { gte: istStart } } }),
        prismaRead.user.count({ where: { createdAt: { gte: istYesterday, lt: istStart } } }),
        prismaRead.user.count({ where: { createdAt: { gte: ist7d } } }),
        prismaRead.user.count({ where: { status: 'deactivating' } }),
      ])
      return {
        total,
        registeredToday: today,
        registeredYesterday: yesterday,
        registered7d: last7d,
        scheduledDeletion: deactivating,
      }
    }),
    // Face verification tab: same service calls as the stuck + duplicates screens.
    section('face', async () => {
      const [stuck, duplicates, verified, failed] = await Promise.all([
        faceVerificationAdminService.listStuckRegistrationSessions({ page: 1, limit: 1 }),
        faceVerificationAdminService.listPendingDuplicates({ page: 1, limit: 1 }),
        prismaRead.userFaceProfile.count({ where: { status: 'INDEXED' } }),
        prismaRead.userFaceProfile.count({ where: { status: 'FAILED' } }),
      ])
      return {
        stuckSessions: stuck.total,
        pendingDuplicates: duplicates.total,
        verifiedUsers: verified,
        failedProfiles: failed,
      }
    }),
    // Agency tab: getOverviewStats (UTC day, as on that tab) + pending applications.
    section('agency', async () => {
      const [stats, pending] = await Promise.all([
        agencyAdminService.getOverviewStats(),
        agencyAdminService.listPendingApplications({ skip: 0, take: 1 }),
      ])
      return {
        agencies: stats.totalAgencies,
        paused: stats.totalSuspendedAgencies,
        hosts: stats.totalHosts,
        todayEarningsPoints: String(stats.todayAgencyEarningsPoints),
        pendingApplications: pending.total,
      }
    }),
    // Payroll tab: withdrawals still open.
    section('payroll', async () => {
      const rows = await prismaRead.withdrawal.groupBy({
        by: ['status'],
        where: { status: { in: [...OPEN_WITHDRAWAL_STATUSES] } },
        _count: { _all: true },
        _sum: { amountPoints: true },
      })
      const byStatus = Object.fromEntries(rows.map((r) => [r.status, r._count._all]))
      return {
        openWithdrawals: rows.reduce((s, r) => s + r._count._all, 0),
        openPoints: String(rows.reduce((s, r) => s + (r._sum.amountPoints ?? 0n), 0n)),
        disputed: byStatus.DISPUTED ?? 0,
        byStatus,
      }
    }),
    // Gifts tab source (gift_transactions), IST day; lucky = LUCKY_* contexts.
    section('gifts', async () => {
      const rows = await prismaRead.giftTransaction.groupBy({
        by: ['context'],
        where: { createdAt: { gte: istStart } },
        _sum: { quantity: true, coinCost: true },
      })
      let sent = 0
      let coins = 0
      let luckyCoins = 0
      for (const r of rows) {
        sent += r._sum.quantity ?? 0
        coins += r._sum.coinCost ?? 0
        if (r.context.startsWith('LUCKY')) luckyCoins += r._sum.coinCost ?? 0
      }
      return { sentToday: sent, coinsSpentToday: coins, luckyCoinsToday: luckyCoins }
    }),
    // Currency tab: master-ledger operating P&L (UTC days, same as /admin/ledger/pnl).
    section('finance', async () => {
      const house = await ledgerAccountRoleService.getHouseAccounts()
      const [today, month, ledgerFlags] = await Promise.all([
        masterLedgerService.operatingPnl(utcStart, now, house),
        masterLedgerService.operatingPnl(utcMonthStart, now, house),
        prismaRead.ledgerAuditFlag.count({ where: { status: 'OPEN' } }),
      ])
      return {
        operatingProfitTodayUsd: today.operatingProfitUsd,
        operatingProfitMonthUsd: month.operatingProfitUsd,
        openLedgerFlags: ledgerFlags,
      }
    }),
    // Payments tab attention list.
    section('payments', async () => {
      const a = await paymentAttentionService.list()
      return { reviewPayins: a.counts.reviewPayins, payoutsNeedingAction: a.counts.payouts }
    }),
    // Support tab: ticket table.
    section('support', async () => {
      const [open, unassigned] = await Promise.all([
        prismaRead.supportTicket.count({ where: { status: { not: 'CLOSED' } } }),
        prismaRead.supportTicket.count({
          where: { status: { not: 'CLOSED' }, assignedAdminId: null },
        }),
      ])
      return { openTickets: open, unassigned }
    }),
    // Live moderation: active restrictions (same service as the tab).
    section('moderation', async () => {
      const r = await userRestrictionService.listGlobalForAdmin({ active: true, page: 1, limit: 1 })
      return { activeRestrictions: r.pagination.total }
    }),
    section('deletions', async () => {
      const r = await accountDeletionAdminService.list({
        status: 'open',
        page: 1,
        limit: 1,
        qType: 'auto',
      })
      return { open: r.total }
    }),
    // OTP Audit tab (current UTC month, public per-country rate card).
    section('otp', async () => {
      const m = await otpDeliveryAuditService.monthlyCosts({})
      return {
        monthCount: m.totalCount,
        monthCostMinor: m.totalChargeMinor,
        currency: m.currency,
        byMeans: m.byMeans,
      }
    }),
    // Push tab (UTC day, as labelled there).
    section('push', async () => {
      const p = await pushNotificationAdminService.getTodayStats()
      return { sent: p.sent, failed: p.failed, skipped: p.skipped, total: p.total }
    }),
    section('hostInvitations', async () => {
      const o = await hostInvitationService.adminOverview({})
      return {
        enabled: o.config.enabled,
        invitations: o.invitations.total,
        active: o.invitations.byStatus.ACTIVE ?? 0,
        rewardsPaid: o.paid.allTime.rewards,
        pointsPaid: String(o.paid.allTime.points),
      }
    }),
    // GCP Infra tab: billing export (net, invoice month) + open flags.
    section('infra', async () => {
      const [cost, flags] = await Promise.all([
        gcpBillingCostService.getCostByService({}),
        prismaRead.gcpInfraFlag.count({ where: { status: 'OPEN' } }),
      ])
      return {
        gcpMonthNet: 'error' in cost ? null : cost.total,
        currency: 'error' in cost ? null : cost.currency,
        openInfraFlags: flags,
      }
    }),
  ])

  return {
    generatedAt: now.toISOString(),
    istDate: today,
    live,
    users,
    face,
    agency,
    payroll,
    gifts,
    finance,
    payments,
    support,
    moderation,
    deletions,
    otp,
    push,
    hostInvitations,
    infra,
  }
}

export type AdminOverview = Awaited<ReturnType<typeof build>>

export const adminOverviewService = {
  /** One-screen summary of every admin tab (Home). Cached `ADMIN_OVERVIEW_TTL_SEC`. */
  async get(params: { forceRefresh?: boolean } = {}): Promise<AdminOverview> {
    const key = RedisKeys.adminOverview()
    if (!params.forceRefresh) {
      try {
        const hit = await redisClient.get(key)
        if (hit) return JSON.parse(hit) as AdminOverview
      } catch {
        /* miss */
      }
    }
    const result = await build()
    try {
      await redisClient.setex(key, ADMIN_OVERVIEW_TTL_SEC, JSON.stringify(result))
    } catch {
      /* ignore */
    }
    return result
  },
}
