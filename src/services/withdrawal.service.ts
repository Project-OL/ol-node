import { randomUUID } from 'crypto'
import {
  Prisma,
  WithdrawalStatus,
  PointTxType,
  WalletCurrencyType,
  LedgerDirection,
} from '@prisma/client'
import { prisma, prismaRead } from '../config/database'
import { redisClient, RedisKeys, PAYROLL_CONFIG_TTL, PAYROLL_SUMMARY_TTL } from '../config/redis'
import { cacheRedisService } from './cacheRedis.service'
import { bustAgencyDashboardCaches } from './agencyDashboard.service'
import {
  resolveCommissionPeriod,
  commissionPeriodToLedgerBounds,
  utcDateString,
} from '../utils/datetime'
import { AppError } from '../middlewares/errorHandler'
import { countriesMatch } from '../utils/agency-country'
import { withSerializationRetry } from '../utils/txRetry'
import { faceVerificationRepository } from '../repositories/faceVerification.repository'
import { assertPointsDebitAllowed } from './wallet-freeze.service'
import { walletRepository } from '../repositories/wallet.repository'
import { withdrawalRepository } from '../repositories/withdrawal.repository'
import { payrollAssignmentRepository } from '../repositories/payrollAssignment.repository'
import { userPaymentMethodRepository } from '../repositories/userPaymentMethod.repository'
import { companyCashRepository } from '../repositories/companyCash.repository'
import { pointLedgerRepository } from '../repositories/point-ledger.repository'
import { pointWalletService } from './point-wallet.service'
import { walletService } from './wallet.service'
import { auditService } from './audit.service'
import { supportService } from './support.service'
import { storageService } from './storage.service'
import { withdrawalPayoutRailConfigService } from './withdrawalPayoutRailConfig.service'
import { enqueuePlatformWithdrawalMessage } from '../queues/platform-message.queue'
import { payrollAssignmentNotifier } from './payrollAssignmentNotifier.service'
import {
  enqueuePayrollSla,
  enqueuePayrollWaiting,
  enqueuePlatformWaiting,
  removePayrollSla,
  removePayrollWaiting,
  removePlatformWaiting,
} from '../queues/payroll.queue'
import { mapPaymentMethodMaskedForAgent } from '../utils/payment-method-mask'
import { s3Bucket } from '../config/s3'
import {
  mapPaymentMethodForAgent,
  mapPaymentMethodMaskedForHost,
} from '../utils/payment-method-mask'
import { formatDuration } from '../utils/withdrawal-formatters'
import { companyAgencyService } from './companyAgency.service'
import { CompanyCashDirection, CompanyCashReason, companyCashService } from './companyCash.service'
import {
  defaultPayrollFeeTierDtos,
  formatPayrollFeeTierDto,
  resolvePayrollFeeRates,
  serviceFeeUsdToPoints,
  withdrawalHostPayoutPoints,
  type PayrollFeeTierDto,
} from '../utils/payroll-fee'
import {
  defaultCountryRates,
  formatCountryFxDto,
  formatLocalAmount,
  resolveLocalFx,
  type PayrollCountryFxDto,
} from '../utils/local-currency'
import { payrollFeeTierRepository } from '../repositories/payrollFeeTier.repository'
import { payrollCountryFxRepository } from '../repositories/payrollCountryFx.repository'
import {
  ADMIN_WITHDRAWAL_REVERT_MAX_AGE_MS,
  isAdminWithdrawalRevertable,
} from '../utils/admin-withdrawal-revert'
import type { DisputeWithdrawalInput } from '../models/withdrawal.schemas'
import type { InboxAssignmentRow } from '../repositories/payrollAssignment.repository'
import type { AssignmentListCursor } from '../repositories/payrollAssignment.repository'

const INTERACTIVE_TX_MS = 25_000
const DISPUTE_EVIDENCE_PRESIGN_TTL = 600

type AssignmentCursorPayload = { updatedAt: string; id: string }

function userDisplayName(user: {
  username: string
  firstName: string | null
  lastName: string | null
}): string {
  const full = [user.firstName, user.lastName].filter(Boolean).join(' ').trim()
  return full.length > 0 ? full : user.username
}

function encodeAssignmentCursor(updatedAt: Date, id: string): string {
  return Buffer.from(
    JSON.stringify({
      updatedAt: updatedAt.toISOString(),
      id,
    } satisfies AssignmentCursorPayload),
  ).toString('base64url')
}

function decodeAssignmentCursor(cursor: string): AssignmentListCursor {
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    ) as Partial<AssignmentCursorPayload>
    if (!parsed.updatedAt || !parsed.id) throw new Error('missing')
    return { updatedAt: new Date(parsed.updatedAt), id: parsed.id }
  } catch {
    throw new AppError(400, 'Invalid cursor', 'INVALID_CURSOR')
  }
}

async function closeDisputeTicketByPublicId(
  ticketPublicId: string | null,
  closedByUserId: string,
): Promise<void> {
  if (!ticketPublicId) return
  try {
    const ticket = await prisma.supportTicket.findUnique({
      where: { publicId: ticketPublicId },
      select: { id: true, status: true },
    })
    if (ticket && ticket.status !== 'CLOSED') {
      await supportService.closeTicket(ticket.id, closedByUserId)
    }
  } catch {
    /* non-fatal */
  }
}

async function bustPayrollSummaryCache(agencyUserId: string) {
  await Promise.all([
    cacheRedisService.delByKeyPrefix(RedisKeys.payrollSummary(agencyUserId)),
    bustAgencyDashboardCaches(agencyUserId),
  ])
}

export type PayrollConfigSnapshot = {
  id: number
  platformFeeRateBp: number
  agentRewardRateBp: number
  /** Amount-range bands. Runtime fees use the matching row, not the singleton bp fields. */
  feeTiers?: PayrollFeeTierDto[]
  serviceFeeUsd: number
  minWithdrawalUsd: number
  maxWithdrawalUsd: number
  slaHours: number
  waitingHours: number
  maxAssignmentAttempts: number
  inrPerUsd: number
  nprPerUsd?: number
  countryRates?: PayrollCountryFxDto[]
}

function decNum(d: Prisma.Decimal): number {
  return new Prisma.Decimal(d.toString()).toNumber()
}

/** Agency PAYROLL_HOST_PAYOUT amount (= gross − service fee − platform fee). */
function agencyCreditPoints(
  amountPoints: bigint,
  platformFeePoints: bigint | null | undefined,
  serviceFeePoints?: bigint | null,
): string {
  return withdrawalHostPayoutPoints({
    amountPoints,
    platformFeePoints,
    serviceFeePoints,
  }).toString()
}

function secondsUntil(target: Date | null | undefined, now = Date.now()): number {
  if (!target) return 0
  return Math.max(0, Math.round((target.getTime() - now) / 1000))
}

export type WithdrawalMethodType = 'EPAY' | 'BANK'
export type WithdrawalPayoutHandler = 'PLATFORM' | 'AGENCY'

export function payoutHandlerForMethod(methodType: WithdrawalMethodType): WithdrawalPayoutHandler {
  return methodType === 'EPAY' ? 'PLATFORM' : 'AGENCY'
}

export function isPlatformHandledWithdrawal(w: {
  payoutHandler?: string | null
  methodType?: string | null
}): boolean {
  if (w.payoutHandler === 'PLATFORM' || w.methodType === 'EPAY') return true
  return false
}

/** Epay payout states where money may be moving: the withdrawal must not be refunded or re-paid. */
export const EPAY_PAYOUT_LIVE_STATUSES = ['SUBMITTING', 'SUBMITTED', 'UNKNOWN'] as const

/**
 * Lock the withdrawal row (FOR UPDATE) and refuse if an Epay payout for it is in flight.
 * `epayPayoutService` takes the same lock before recording a payout, so a refund/manual
 * complete and an Epay payout can never both go through for one withdrawal.
 */
export async function lockWithdrawalAndAssertNoLiveEpayPayout(
  tx: Prisma.TransactionClient,
  withdrawalId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM withdrawals WHERE id = ${withdrawalId}::uuid FOR UPDATE`
  const live = await tx.epayPayoutOrder.count({
    where: { withdrawalId, status: { in: [...EPAY_PAYOUT_LIVE_STATUSES] } },
  })
  if (live > 0) {
    throw new AppError(
      409,
      'An Epay payout for this withdrawal is in progress; wait for it to finish',
      'EPAY_PAYOUT_IN_FLIGHT',
    )
  }
  // Epay already paid it, but the withdrawal step has not caught up yet (DB blip / crash):
  // refunding or hand-completing now would pay the host twice. The reconcile job moves it
  // to WAITING within minutes; after that the normal admin actions apply again.
  const w = await tx.withdrawal.findUnique({
    where: { id: withdrawalId },
    select: { status: true },
  })
  if (w?.status === 'PENDING_PLATFORM') {
    const sent = await tx.epayPayoutOrder.count({ where: { withdrawalId, status: 'SUCCESS' } })
    if (sent > 0) {
      throw new AppError(
        409,
        'Epay already paid this withdrawal; it is being finalized',
        'EPAY_PAYOUT_ALREADY_SENT',
      )
    }
  }
}

/**
 * Pure fee math for Vitest + runtime. Uses BigInt for point splits; USD outputs use Decimal→number at boundaries only.
 *
 * EPAY: flat `serviceFeeUsd` only — no fee tiers, no agency share.
 * BANK: no service fee; platform/agent % on full gross via `payroll_fee_tiers`.
 */
export function calculateWithdrawalAmounts(
  grossPoints: bigint,
  config: PayrollConfigSnapshot,
  methodType: WithdrawalMethodType = 'BANK',
): {
  platformFeeRateBp: number
  platformFeePoints: bigint
  agentRewardPoints: bigint
  hostPayoutPoints: bigint
  hostPayoutUsd: Prisma.Decimal
  serviceFeeUsd: number
  serviceFeePoints: bigint
  hostNetUsd: number
} {
  if (grossPoints <= 0n) {
    throw new AppError(400, 'Amount must be positive', 'INVALID_AMOUNT')
  }

  // Withdrawal gross may be any integer ≥ min / ≤ max (not required to be a step multiple).
  const grossUsd = Number(grossPoints) / 10000
  if (grossUsd < config.minWithdrawalUsd - 1e-9) {
    throw new AppError(400, 'Below minimum withdrawal amount', 'BELOW_MIN_WITHDRAWAL')
  }
  if (grossUsd > config.maxWithdrawalUsd + 1e-9) {
    throw new AppError(400, 'Above maximum withdrawal amount', 'ABOVE_MAX_WITHDRAWAL')
  }

  if (methodType === 'EPAY') {
    const serviceFeeUsd = config.serviceFeeUsd
    const serviceFeePoints = serviceFeeUsdToPoints(serviceFeeUsd)
    if (serviceFeePoints >= grossPoints) {
      throw new AppError(
        400,
        'Service fee exceeds or equals the requested withdrawal amount',
        'SERVICE_FEE_EXCEEDS_AMOUNT',
      )
    }
    const hostPayoutPoints = grossPoints - serviceFeePoints
    const hostPayoutUsd = new Prisma.Decimal(hostPayoutPoints.toString()).div(
      new Prisma.Decimal(10000),
    )
    return {
      platformFeeRateBp: 0,
      platformFeePoints: 0n,
      agentRewardPoints: 0n,
      hostPayoutPoints,
      hostPayoutUsd,
      serviceFeeUsd,
      serviceFeePoints,
      hostNetUsd: hostPayoutUsd.toNumber(),
    }
  }

  const { platformFeeRateBp, agentRewardRateBp } = resolvePayrollFeeRates(grossPoints, {
    feeTiers: config.feeTiers,
    fallbackAgentRewardRateBp: config.agentRewardRateBp,
  })
  const platformFeePoints = (grossPoints * BigInt(platformFeeRateBp)) / 10000n
  const agentRewardPoints = (platformFeePoints * BigInt(agentRewardRateBp)) / 10000n
  const hostPayoutPoints = grossPoints - platformFeePoints
  const hostPayoutUsd = new Prisma.Decimal(hostPayoutPoints.toString()).div(
    new Prisma.Decimal(10000),
  )

  return {
    platformFeeRateBp,
    platformFeePoints,
    agentRewardPoints,
    hostPayoutPoints,
    hostPayoutUsd,
    serviceFeeUsd: 0,
    serviceFeePoints: 0n,
    hostNetUsd: hostPayoutUsd.toNumber(),
  }
}

/** Alias for tests / PR checklist naming. */
export const calculateAmounts = calculateWithdrawalAmounts

export { resolvePlatformFeeRateBp, calculateTieredPlatformFee } from '../utils/payroll-fee'

async function loadFeeTiers(): Promise<PayrollFeeTierDto[]> {
  const rows = await payrollFeeTierRepository.findActive()
  if (!rows.length) return defaultPayrollFeeTierDtos()
  return rows.map((row) => formatPayrollFeeTierDto(row))
}

function deriveLegacyFx(
  countryRates: PayrollCountryFxDto[],
  fallbackInr: number,
  fallbackNpr: number,
): { inrPerUsd: number; nprPerUsd: number } {
  const inr = countryRates.find(
    (r) =>
      r.currencyCode.toUpperCase() === 'INR' ||
      r.country.trim().toLowerCase() === 'india' ||
      r.countryCode?.toUpperCase() === 'IN',
  )
  const npr = countryRates.find(
    (r) =>
      r.currencyCode.toUpperCase() === 'NPR' ||
      r.country.trim().toLowerCase() === 'nepal' ||
      r.countryCode?.toUpperCase() === 'NP',
  )
  return {
    inrPerUsd: inr && inr.ratePerUsd > 0 ? inr.ratePerUsd : fallbackInr,
    nprPerUsd: npr && npr.ratePerUsd > 0 ? npr.ratePerUsd : fallbackNpr,
  }
}

async function loadCountryRates(
  fallbackInr: number,
  fallbackNpr: number,
): Promise<PayrollCountryFxDto[]> {
  const rows = await payrollCountryFxRepository.findActive()
  if (!rows.length) {
    return defaultCountryRates({ inrPerUsd: fallbackInr, nprPerUsd: fallbackNpr })
  }
  return rows.map((row) => formatCountryFxDto(row))
}

/**
 * EPAY has its own minimum (`withdrawal_payout_rail_config.epay_min_withdrawal_usd`, default
 * $1,000, USD and USDT alike) in place of the payroll minimum; BANK keeps the payroll one.
 * Throws a clear 400 BELOW_MIN_WITHDRAWAL with the EPAY minimum in `details`.
 */
async function configForMethod(
  config: PayrollConfigSnapshot,
  methodType: WithdrawalMethodType,
  grossPoints: bigint,
): Promise<PayrollConfigSnapshot> {
  if (methodType !== 'EPAY') return config
  const rails = await withdrawalPayoutRailConfigService.getPublicConfig()
  const min = rails.epay.minWithdrawalUsd
  if (Number(grossPoints) / 10000 < min - 1e-9) {
    throw new AppError(
      400,
      `Minimum Epay withdrawal is $${min.toLocaleString('en-US')}`,
      'BELOW_MIN_WITHDRAWAL',
      { methodType: 'EPAY', minWithdrawalUsd: min },
    )
  }
  return { ...config, minWithdrawalUsd: min }
}

async function loadPayrollConfigRow(): Promise<PayrollConfigSnapshot> {
  const row = await prismaRead.payrollConfig.findUnique({ where: { id: 1 } })
  if (!row) {
    throw new AppError(500, 'Payroll config missing', 'CONFIG_ERROR')
  }
  const fallbackInr = decNum(row.inrPerUsd)
  const fallbackNpr = decNum(row.nprPerUsd)
  const [feeTiers, countryRates] = await Promise.all([
    loadFeeTiers(),
    loadCountryRates(fallbackInr, fallbackNpr),
  ])
  const first = feeTiers[0]
  const legacyFx = deriveLegacyFx(countryRates, fallbackInr, fallbackNpr)
  return {
    id: row.id,
    platformFeeRateBp: first?.platformFeeRateBp ?? row.platformFeeRateBp,
    agentRewardRateBp: first?.agentRewardRateBp ?? row.agentRewardRateBp,
    feeTiers,
    serviceFeeUsd: decNum(row.serviceFeeUsd),
    minWithdrawalUsd: decNum(row.minWithdrawalUsd),
    maxWithdrawalUsd: decNum(row.maxWithdrawalUsd),
    slaHours: row.slaHours,
    waitingHours: row.waitingHours,
    maxAssignmentAttempts: row.maxAssignmentAttempts,
    inrPerUsd: legacyFx.inrPerUsd,
    nprPerUsd: legacyFx.nprPerUsd,
    countryRates,
  }
}

export const withdrawalService = {
  async getPayrollConfig(): Promise<PayrollConfigSnapshot> {
    const key = RedisKeys.payrollConfig()
    const hit = await redisClient.get(key)
    if (hit) {
      const parsed = JSON.parse(hit) as PayrollConfigSnapshot
      if (Array.isArray(parsed.feeTiers) && parsed.feeTiers.length > 0) {
        if (parsed.nprPerUsd == null || !Number.isFinite(parsed.nprPerUsd)) {
          parsed.nprPerUsd = 150
        }
        if (!Array.isArray(parsed.countryRates) || parsed.countryRates.length === 0) {
          parsed.countryRates = defaultCountryRates({
            inrPerUsd: parsed.inrPerUsd,
            nprPerUsd: parsed.nprPerUsd,
          })
        }
        return parsed
      }
    }
    const snap = await loadPayrollConfigRow()
    await redisClient.setex(key, PAYROLL_CONFIG_TTL, JSON.stringify(snap))
    return snap
  },

  async bustPayrollConfigCache() {
    await redisClient.del(RedisKeys.payrollConfig())
  },

  calculateAmounts(
    grossPoints: bigint,
    config: PayrollConfigSnapshot,
    methodType: WithdrawalMethodType = 'BANK',
  ) {
    return calculateWithdrawalAmounts(grossPoints, config, methodType)
  },

  /**
   * Agent payroll dashboard summary with period earnings.
   *
   * Keeps existing all-time/toggle fields and adds, for the resolved period:
   *   - paymentAmountProcessed: { usd, count } — COMPLETED, non-reversed payouts
   *   - pointsEarnings: { hostPayoutPoints, rewardPoints, totalPoints }
   *
   * Reversed (withdrawal status FAILED) payrolls are excluded from both.
   */
  async getAgentPayrollSummary(
    agencyUserId: string,
    periodParams: { periodDays?: number; from?: string; to?: string },
  ) {
    const { start, end } = resolveCommissionPeriod(periodParams)
    const periodKey =
      periodParams.from && periodParams.to
        ? `${periodParams.from}_${periodParams.to}`
        : String(periodParams.periodDays ?? 30)

    const cacheKey = RedisKeys.payrollSummaryPeriod(agencyUserId, periodKey)
    const cached = await redisClient.get(cacheKey)
    if (cached) return JSON.parse(cached) as Record<string, unknown>

    const { from, toExclusive } = commissionPeriodToLedgerBounds(start, end)

    const wallet = await walletRepository.getOrCreate(agencyUserId, WalletCurrencyType.POINT)

    const [agency, rewardSummary, tabCounts, periodEntries, completedAssignments] =
      await Promise.all([
        prismaRead.agency.findUnique({
          where: { userId: agencyUserId },
          select: { payrollEnabled: true, payrollPrivilegeGranted: true, pausedAt: true },
        }),
        prismaRead.pointLedgerEntry.aggregate({
          where: {
            walletId: wallet.id,
            txType: PointTxType.PAYROLL_PROCESSING_REWARD,
            direction: LedgerDirection.CREDIT,
          },
          _sum: { amount: true },
        }),
        payrollAssignmentRepository.countInboxByStatus(agencyUserId),
        prismaRead.pointLedgerEntry.findMany({
          where: {
            walletId: wallet.id,
            direction: LedgerDirection.CREDIT,
            txType: {
              in: [PointTxType.PAYROLL_HOST_PAYOUT, PointTxType.PAYROLL_PROCESSING_REWARD],
            },
            createdAt: { gte: from, lt: toExclusive },
          },
          select: { txType: true, amount: true, refId: true },
        }),
        prismaRead.withdrawalPayrollAssignment.findMany({
          where: {
            agencyUserId,
            status: 'COMPLETED',
            completedAt: { gte: from, lt: toExclusive },
            withdrawal: { status: { not: WithdrawalStatus.FAILED } },
          },
          select: { withdrawal: { select: { hostPayoutUsd: true } } },
        }),
      ])

    if (!agency) throw new AppError(404, 'Agency not found', 'NOT_FOUND')

    // Exclude ledger credits whose withdrawal was reversed (FAILED).
    const refIds = [...new Set(periodEntries.map((e) => e.refId).filter((r): r is string => !!r))]
    const reversed = refIds.length
      ? await prismaRead.withdrawal.findMany({
          where: { id: { in: refIds }, status: WithdrawalStatus.FAILED },
          select: { id: true },
        })
      : []
    const reversedSet = new Set(reversed.map((r) => r.id))

    let hostPayoutPoints = 0n
    let rewardPoints = 0n
    for (const e of periodEntries) {
      if (e.refId && reversedSet.has(e.refId)) continue
      if (e.txType === PointTxType.PAYROLL_HOST_PAYOUT) {
        hostPayoutPoints += e.amount
      } else if (e.txType === PointTxType.PAYROLL_PROCESSING_REWARD) {
        rewardPoints += e.amount
      }
    }

    let usd = new Prisma.Decimal(0)
    for (const a of completedAssignments) {
      if (a.withdrawal.hostPayoutUsd) usd = usd.add(a.withdrawal.hostPayoutUsd)
    }

    const result = {
      takeOrderEnabled:
        !!agency?.payrollPrivilegeGranted && !!agency.payrollEnabled && !agency.pausedAt,
      payrollEnabled: agency?.payrollEnabled ?? false,
      payrollPrivilegeGranted: agency?.payrollPrivilegeGranted ?? false,
      isPaused: !!agency?.pausedAt,
      totalRewardPoints: (rewardSummary._sum.amount ?? 0n).toString(),
      tabCounts,
      pendingCount: tabCounts.pending,
      waitingCount: tabCounts.waiting,
      settledCount: tabCounts.settled,
      completedCount: tabCounts.completed,
      period: {
        from: utcDateString(start),
        to: utcDateString(end),
      },
      paymentAmountProcessed: {
        usd: usd.toFixed(2),
        count: completedAssignments.length,
      },
      pointsEarnings: {
        hostPayoutPoints: hostPayoutPoints.toString(),
        rewardPoints: rewardPoints.toString(),
        totalPoints: (hostPayoutPoints + rewardPoints).toString(),
      },
    }

    await redisClient.setex(cacheKey, PAYROLL_SUMMARY_TTL, JSON.stringify(result))
    return result
  },

  async createWithdrawal(
    userId: string,
    params: {
      grossPoints: bigint
      paymentMethodId: string
      idempotencyKey: string
      notes?: string
    },
  ) {
    const idem = `withdrawal-create:${userId}:${params.idempotencyKey}`
    const cached = await walletService.getCachedIdemResponse(idem)
    if (cached) return cached

    const acquired = await walletService.acquireIdemKey(idem)
    if (!acquired) {
      throw new AppError(409, 'Already processing', 'IDEM_CONFLICT')
    }

    try {
      return await withdrawalService.executeCreateWithdrawal(userId, params, idem)
    } catch (err) {
      // Definitive failure: release the in-flight marker so a corrected retry
      // with the same key is not locked out for the idem TTL.
      try {
        await redisClient.del(RedisKeys.walletIdem(idem))
      } catch {
        // best-effort
      }
      throw err
    }
  },

  async executeCreateWithdrawal(
    userId: string,
    params: {
      grossPoints: bigint
      paymentMethodId: string
      idempotencyKey: string
      notes?: string
    },
    idem: string,
  ) {
    // F04: the client key is stored on the withdrawal row (unique idempotency_key) in the debit
    // transaction, so a retry finds it even after the Redis marker is gone (it is deleted on any
    // error, including one after the commit, and expires). Redis stays only as a fast path.
    const prior = await prisma.withdrawal.findUnique({
      where: { idempotencyKey: idem },
      select: { id: true },
    })
    if (prior) return withdrawalService.createWithdrawalResponse(userId, prior.id, idem)

    const faceIndexed = await faceVerificationRepository.isIndexedForUser(userId)
    if (!faceIndexed) {
      throw new AppError(
        403,
        'Face verification must be completed and indexed before withdrawing points',
        'FACE_NOT_INDEXED',
      )
    }

    await assertPointsDebitAllowed(userId)

    const method = await userPaymentMethodRepository.findById(params.paymentMethodId, userId)
    if (!method) {
      throw new AppError(404, 'Payment method not found', 'NOT_FOUND')
    }

    const methodType = method.methodType === 'BANK' ? 'BANK' : 'EPAY'
    await withdrawalPayoutRailConfigService.assertRailEnabled(methodType, userId)
    // A USDT wallet bound while USDT was on must not be usable after USDT is switched off.
    if (method.methodType === 'USDT') {
      const { isUsdtEnabled } = await import('../lib/epay/epay-usdt')
      if (!isUsdtEnabled()) {
        throw new AppError(403, 'USDT withdrawals are not available right now', 'USDT_DISABLED')
      }
    }

    // Multiple open withdrawals are allowed (v2). Spending is capped by the
    // host's AVAILABLE points (totalPoints − unconfirmedPoints), enforced under
    // the wallet lock inside the transaction below.

    const [config, host] = await Promise.all([
      withdrawalService.getPayrollConfig(),
      prismaRead.user.findUnique({ where: { id: userId }, select: { country: true } }),
    ])
    const amounts = calculateWithdrawalAmounts(
      params.grossPoints,
      await configForMethod(config, methodType, params.grossPoints),
      methodType,
    )
    const payoutHandler = payoutHandlerForMethod(methodType)

    const withdrawalId = randomUUID()
    const wallet = await walletRepository.getOrCreate(userId, WalletCurrencyType.POINT)
    let replayOf: string | null = null

    // Read Committed: the POINT wallet FOR UPDATE lock serializes the
    // availability check + escrow increment; the ledger/withdrawal keys are
    // derived from the (stable across retries) withdrawalId. Serializable
    // previously aborted every lock waiter with 40001 500s under parallel
    // withdrawal creation.
    try {
      await withSerializationRetry(() =>
        prisma.$transaction(
          async (tx) => {
            // Lock the POINT wallet row first so the availability check and hard debit
            // are serialized against concurrent withdrawal creation.
            await walletRepository.lockForUpdate(tx, wallet.id)
            // F04: a concurrent create with the same key that committed while we waited on the lock.
            const sameKey = await tx.withdrawal.findUnique({
              where: { idempotencyKey: idem },
              select: { id: true },
            })
            if (sameKey) {
              replayOf = sameKey.id
              return
            }
            const walletRow = await tx.wallet.findUniqueOrThrow({
              where: { id: wallet.id },
              select: { unconfirmedPoints: true },
            })
            const last = await tx.pointLedgerEntry.findFirst({
              where: { walletId: wallet.id },
              orderBy: { createdAt: 'desc' },
              select: { balanceAfter: true },
            })
            const totalPoints = last?.balanceAfter ?? 0n
            const unconfirmed = walletRow.unconfirmedPoints ?? 0n
            const available = totalPoints - unconfirmed
            if (available < params.grossPoints) {
              throw new AppError(400, 'Insufficient available points', 'INSUFFICIENT_POINTS', {
                balance: available.toString(),
                required: params.grossPoints.toString(),
                unconfirmed: unconfirmed.toString(),
              })
            }

            // Hard debit at request time — points leave the host wallet immediately.
            await pointWalletService.debit(userId, params.grossPoints, PointTxType.WITHDRAWAL, tx, {
              idempotencyKey: `withdrawal-debit:${withdrawalId}`,
              refId: withdrawalId,
              description: 'Withdrawal',
              availabilityCheck: true,
            })

            await withdrawalRepository.create(
              {
                id: withdrawalId,
                walletId: wallet.id,
                userId,
                amountPoints: params.grossPoints,
                status: methodType === 'EPAY' ? 'PENDING_PLATFORM' : 'PENDING',
                paymentMethodId: method.id,
                hostPayoutUsd: amounts.hostPayoutUsd,
                platformFeePoints: amounts.platformFeePoints,
                agentRewardPoints: amounts.agentRewardPoints,
                serviceFeePoints: amounts.serviceFeePoints,
                methodType,
                payoutHandler,
                // F04: `withdrawal-create:<userId>:<client key>` (rows before 2026-10-22 hold
                // `withdrawal:<userId>:<withdrawalId>`); unique, written with the debit.
                idempotencyKey: idem,
                notes: params.notes ?? null,
                withdrawalVersion: 2,
              },
              tx,
            )

            await userPaymentMethodRepository.touchLastUsed(method.id, userId, tx)
          },
          { timeout: INTERACTIVE_TX_MS },
        ),
      )
    } catch (err) {
      // Lost a race on the unique key outside the lock window: the whole transaction (debit
      // included) rolled back; answer with the winner.
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err
      const winner = await prisma.withdrawal.findUnique({
        where: { idempotencyKey: idem },
        select: { id: true },
      })
      if (!winner) throw err
      replayOf = winner.id
    }
    if (replayOf) return withdrawalService.createWithdrawalResponse(userId, replayOf, idem)

    await redisClient.del(RedisKeys.userPaymentMethods(userId))
    await walletService.adjustPointBalanceCache(userId, -params.grossPoints)
    await walletService.bustUnconfirmedCache(userId)

    if (methodType === 'BANK') {
      await withdrawalService.assignToAgency(withdrawalId)
    }

    const response = await withdrawalService.createWithdrawalResponse(userId, withdrawalId, idem, {
      config,
      country: host?.country,
      read: prismaRead,
    })

    const pendingAssignment = await prismaRead.withdrawalPayrollAssignment.findFirst({
      where: { withdrawalId, status: 'PENDING' },
      orderBy: { createdAt: 'desc' },
      select: { agencyUserId: true },
    })
    void enqueuePlatformWithdrawalMessage({
      withdrawalId,
      event: 'created',
      hostUserId: userId,
      agentUserId: pendingAssignment?.agencyUserId,
    }).catch(() => {})

    return response
  },

  /**
   * The create response for a withdrawal, cached under the Redis idem key. A replay (F04) reads
   * the primary, so a just-committed row is visible.
   */
  async createWithdrawalResponse(
    userId: string,
    withdrawalId: string,
    idem: string,
    ctx?: {
      config: Parameters<typeof resolveLocalFx>[1]
      country: string | null | undefined
      read: typeof prismaRead
    },
  ) {
    const read = ctx?.read ?? prisma
    const [refreshed, config, country] = await Promise.all([
      read.withdrawal.findUniqueOrThrow({ where: { id: withdrawalId } }),
      ctx ? ctx.config : withdrawalService.getPayrollConfig(),
      ctx
        ? ctx.country
        : prisma.user
            .findUnique({ where: { id: userId }, select: { country: true } })
            .then((u) => u?.country),
    ])
    const methodType = refreshed.methodType === 'BANK' ? 'BANK' : 'EPAY'
    const local = formatLocalAmount(
      Number(refreshed.hostPayoutUsd ?? 0),
      resolveLocalFx(country, config),
    )
    const response = {
      withdrawalId: refreshed.id,
      status: refreshed.status,
      grossPoints: refreshed.amountPoints.toString(),
      hostPayoutUsd: refreshed.hostPayoutUsd?.toString() ?? null,
      hostPayoutPoints: withdrawalHostPayoutPoints({
        amountPoints: refreshed.amountPoints,
        platformFeePoints: refreshed.platformFeePoints,
        serviceFeePoints: refreshed.serviceFeePoints,
      }).toString(),
      platformFeePoints: refreshed.platformFeePoints?.toString() ?? null,
      agentRewardPoints: refreshed.agentRewardPoints?.toString() ?? null,
      serviceFeePoints: refreshed.serviceFeePoints?.toString() ?? null,
      methodType: refreshed.methodType ?? methodType,
      payoutHandler: refreshed.payoutHandler ?? payoutHandlerForMethod(methodType),
      localCurrencyAmount: local.localCurrencyAmount,
      localCurrencyCode: local.localCurrencyCode,
    }
    await walletService.resolveIdemKey(idem, response)
    return response
  },

  async assignToAgency(
    withdrawalId: string,
    opts?: {
      overrideAgencyUserId?: string
      /** Admin manual assign may exceed automatic attempt cap. */
      allowBeyondAssignmentCap?: boolean
      /** When override agency is ineligible (wrong country / payroll off), throw instead of PENDING_PLATFORM. */
      rejectOnIneligibleOverride?: boolean
      /** Admin may assign a specific agency even when host and agent countries differ. */
      ignoreCountryMatch?: boolean
    },
  ) {
    let assignmentIdOut: string | null = null
    let expiresAtOut: Date | null = null
    let countryMismatch = false
    let selfAssignBlocked = false
    let overrideNotFound = false
    let overrideIneligible = false
    let alreadyAssigned = false

    await prisma.$transaction(
      async (tx) => {
        // Row-lock the withdrawal for the duration of the transaction so concurrent
        // assignToAgency calls (double-click, retry, overlapping SLA reassign) serialize
        // instead of all reading the same pre-commit assignmentCount/status.
        const locked = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM withdrawals WHERE id = ${withdrawalId}::uuid FOR UPDATE
        `
        if (!locked.length) return

        const w = await tx.withdrawal.findUnique({ where: { id: withdrawalId } })
        if (!w) return
        if (isPlatformHandledWithdrawal(w)) {
          throw new AppError(
            400,
            'EPAY withdrawals are paid by the platform and cannot be assigned to an agency',
            'EPAY_PLATFORM_PAYOUT',
          )
        }
        if (w.status !== 'PENDING' && w.status !== 'PENDING_PLATFORM') return

        const openAssignment = await tx.withdrawalPayrollAssignment.findFirst({
          where: { withdrawalId, status: { in: ['PENDING', 'WAITING'] } },
          select: { id: true },
        })
        if (openAssignment) {
          alreadyAssigned = true
          // Self-heal: a withdrawal can only be PENDING_PLATFORM here if an earlier race
          // let a "no agency" / "attempts exhausted" branch overwrite the status after
          // this open assignment was already created.
          if (w.status !== 'PENDING') {
            await withdrawalRepository.updateStatus({ id: withdrawalId, status: 'PENDING' }, tx)
          }
          return
        }

        const host = await tx.user.findUnique({
          where: { id: w.userId },
          select: { country: true },
        })
        const hostCountry = host?.country ?? null
        const withdrawerUserId = w.userId

        const cfgCap = await tx.payrollConfig.findUnique({ where: { id: 1 } })
        const maxAttempts = cfgCap?.maxAssignmentAttempts ?? 5
        const attemptCount = w.assignmentCount ?? 0
        if (
          attemptCount >= maxAttempts &&
          !opts?.overrideAgencyUserId &&
          !opts?.allowBeyondAssignmentCap
        ) {
          if (w.status !== WithdrawalStatus.PENDING_PLATFORM) {
            await withdrawalRepository.updateStatus(
              { id: withdrawalId, status: 'PENDING_PLATFORM' },
              tx,
            )
            auditService.log({
              actionType: 'WITHDRAWAL_ASSIGNMENTS_EXHAUSTED',
              actionStatus: 'success',
              actionDetails: { withdrawalId, assignmentCount: attemptCount },
            })
          }
          return
        }

        let agencyUserId: string | null = null
        if (opts?.overrideAgencyUserId) {
          // Only block assigning the withdrawer's own payroll to themselves (agency owner).
          // Hosts may be assigned to the agency they belong to.
          if (opts.overrideAgencyUserId === withdrawerUserId) {
            if (opts.rejectOnIneligibleOverride) {
              selfAssignBlocked = true
              return
            }
            agencyUserId = null
          } else {
            const ag = await tx.agency.findUnique({
              where: { userId: opts.overrideAgencyUserId },
              include: { user: { select: { country: true } } },
            })
            const now = new Date()
            const paused =
              !!ag?.pausedAt &&
              !(ag.pausedUntil != null && ag.pausedUntil.getTime() <= now.getTime())
            const payrollOk = !!ag?.payrollEnabled && !!ag?.payrollPrivilegeGranted && !paused
            const countryOk =
              !!opts.ignoreCountryMatch ||
              (!!hostCountry && countriesMatch(ag?.user.country, hostCountry))

            if (ag && payrollOk && countryOk) {
              agencyUserId = ag.userId
              await withdrawalRepository.touchAgencyPayrollTimestamp(agencyUserId, tx)
            } else if (opts.rejectOnIneligibleOverride) {
              if (!ag) overrideNotFound = true
              else if (!payrollOk) overrideIneligible = true
              else countryMismatch = true
              return
            }
          }
        } else if (!hostCountry) {
          agencyUserId = null
        } else {
          agencyUserId = await withdrawalRepository.getNextEligibleAgency(tx, hostCountry, {
            withdrawerUserId,
          })
        }

        if (!agencyUserId) {
          await withdrawalRepository.updateStatus(
            { id: withdrawalId, status: 'PENDING_PLATFORM' },
            tx,
          )
          auditService.log({
            actionType: 'WITHDRAWAL_NO_AGENCY',
            actionStatus: 'success',
            actionDetails: { withdrawalId, hostCountry },
          })
          return
        }

        const cfg = await tx.payrollConfig.findUnique({ where: { id: 1 } })
        const slaHours = cfg?.slaHours ?? 2
        const expiresAt = new Date(Date.now() + slaHours * 3600 * 1000)

        const assignmentNumber = w.assignmentCount + 1
        const assignmentId = randomUUID()

        await payrollAssignmentRepository.create(
          {
            id: assignmentId,
            withdrawalId,
            agencyUserId,
            expiresAt,
            assignmentNumber,
          },
          tx,
        )

        await withdrawalRepository.updateStatus({ id: withdrawalId, status: 'PENDING' }, tx)

        assignmentIdOut = assignmentId
        expiresAtOut = expiresAt
      },
      { timeout: INTERACTIVE_TX_MS },
    )

    if (alreadyAssigned && opts?.allowBeyondAssignmentCap) {
      // Only the manual admin-assign path (payrollAdmin.service.ts) sets this flag, so
      // only that caller gets a hard error; automatic reassign paths (SLA expiry, agent
      // reject) silently no-op above since hitting this case there is just a benign race.
      throw new AppError(
        409,
        'Withdrawal already has an active agency assignment',
        'ALREADY_ASSIGNED',
      )
    }

    if (selfAssignBlocked) {
      throw new AppError(
        400,
        'Payroll cannot be assigned to the withdrawer (agency owners cannot process their own payroll)',
        'PAYROLL_SELF_ASSIGN_FORBIDDEN',
      )
    }

    if (overrideNotFound) {
      throw new AppError(404, 'Agency not found', 'AGENCY_NOT_FOUND')
    }

    if (overrideIneligible) {
      throw new AppError(
        400,
        'Agency is not eligible for payroll (privilege, accept-toggle, or pause)',
        'PAYROLL_AGENCY_INELIGIBLE',
      )
    }

    if (countryMismatch) {
      throw new AppError(
        400,
        'Agency agent must be in the same country as the withdrawing host',
        'COUNTRY_MISMATCH',
      )
    }

    if (assignmentIdOut && expiresAtOut) {
      await enqueuePayrollSla(assignmentIdOut, expiresAtOut)
      const assignment = await prismaRead.withdrawalPayrollAssignment.findUnique({
        where: { id: assignmentIdOut },
        select: {
          agencyUserId: true,
          withdrawalId: true,
          withdrawal: { select: { amountPoints: true } },
        },
      })
      if (assignment) {
        await bustPayrollSummaryCache(assignment.agencyUserId)
        await payrollAssignmentNotifier.notifyAgencyOfAssignment({
          agencyUserId: assignment.agencyUserId,
          assignmentId: assignmentIdOut,
          withdrawalId: assignment.withdrawalId,
          amountPoints: assignment.withdrawal.amountPoints,
        })
      }
    }
  },

  async processSlaExpiry(job: { assignmentId: string }) {
    const now = new Date()
    const assignment = await prismaRead.withdrawalPayrollAssignment.findUnique({
      where: { id: job.assignmentId },
    })
    if (!assignment) return
    if (assignment.status !== 'PENDING' || assignment.expiresAt > now) return

    let withdrawalId = assignment.withdrawalId
    let shouldReassign = false

    await prisma.$transaction(
      async (tx) => {
        const a = await tx.withdrawalPayrollAssignment.findUnique({
          where: { id: job.assignmentId },
        })
        if (!a || a.status !== 'PENDING' || a.expiresAt > now) return

        await payrollAssignmentRepository.updateStatus({ id: a.id, status: 'EXPIRED' }, tx)

        const wAfter = await withdrawalRepository.incrementAssignmentCount(a.withdrawalId, tx)

        const cfg = await tx.payrollConfig.findUnique({ where: { id: 1 } })
        const max = cfg?.maxAssignmentAttempts ?? 5

        if (wAfter.assignmentCount >= max) {
          await withdrawalRepository.updateStatus(
            { id: a.withdrawalId, status: 'PENDING_PLATFORM' },
            tx,
          )
          auditService.log({
            actionType: 'WITHDRAWAL_ASSIGNMENTS_EXHAUSTED',
            actionStatus: 'success',
            actionDetails: { withdrawalId: a.withdrawalId },
          })
          return
        }

        withdrawalId = a.withdrawalId
        shouldReassign = true
      },
      { timeout: INTERACTIVE_TX_MS },
    )

    await removePayrollSla(job.assignmentId)
    if (shouldReassign) {
      await withdrawalService.assignToAgency(withdrawalId)
    }
  },

  async agentRejectPayroll(agentUserId: string, assignmentId: string, reason?: string) {
    let withdrawalId: string | null = null
    let hostUserId: string | null = null
    let rejectedWithdrawalId: string | null = null
    const now = new Date()

    await prisma.$transaction(
      async (tx) => {
        const a = await tx.withdrawalPayrollAssignment.findFirst({
          where: { id: assignmentId, agencyUserId: agentUserId },
        })
        if (!a) {
          throw new AppError(404, 'Assignment not found', 'NOT_FOUND')
        }
        if (a.status === 'WAITING') {
          throw new AppError(400, 'Assignment is under host review', 'AGENT_LOCKED_OUT')
        }
        if (a.status !== 'PENDING' || a.expiresAt <= now) {
          throw new AppError(400, 'Assignment cannot be rejected', 'INVALID_STATE')
        }

        hostUserId =
          (
            await tx.withdrawal.findUnique({
              where: { id: a.withdrawalId },
              select: { userId: true },
            })
          )?.userId ?? null
        rejectedWithdrawalId = a.withdrawalId

        await payrollAssignmentRepository.updateStatus(
          {
            id: assignmentId,
            status: 'REJECTED',
            rejectedAt: now,
            rejectionReason: reason ?? null,
          },
          tx,
        )

        const wAfter = await withdrawalRepository.incrementAssignmentCount(a.withdrawalId, tx)

        const cfg = await tx.payrollConfig.findUnique({ where: { id: 1 } })
        const max = cfg?.maxAssignmentAttempts ?? 5

        if (wAfter.assignmentCount >= max) {
          await withdrawalRepository.updateStatus(
            { id: a.withdrawalId, status: 'PENDING_PLATFORM' },
            tx,
          )
          auditService.log({
            actionType: 'WITHDRAWAL_ASSIGNMENTS_EXHAUSTED',
            actionStatus: 'success',
            actionDetails: { withdrawalId: a.withdrawalId },
          })
          withdrawalId = null
        } else {
          withdrawalId = a.withdrawalId
        }
      },
      { timeout: INTERACTIVE_TX_MS },
    )

    await removePayrollSla(assignmentId)
    await bustPayrollSummaryCache(agentUserId)
    if (withdrawalId) await withdrawalService.assignToAgency(withdrawalId)

    if (hostUserId && rejectedWithdrawalId) {
      void enqueuePlatformWithdrawalMessage({
        withdrawalId: rejectedWithdrawalId,
        event: 'agent_rejected',
        hostUserId,
        agentUserId,
        reason,
      }).catch(() => {})
    }
  },

  async getPresignedProofUrl(agentUserId: string, assignmentId: string, mimeType: string) {
    const now = new Date()
    const a = await prismaRead.withdrawalPayrollAssignment.findFirst({
      where: { id: assignmentId, agencyUserId: agentUserId },
    })
    if (!a) throw new AppError(404, 'Assignment not found', 'NOT_FOUND')
    if (a.status === 'WAITING') {
      throw new AppError(400, 'Assignment is locked', 'AGENT_LOCKED_OUT')
    }
    if (a.status !== 'PENDING' || a.expiresAt <= now) {
      throw new AppError(400, 'Proof upload not allowed', 'INVALID_STATE')
    }

    const key = `payroll/proofs/${assignmentId}/${agentUserId}`
    const uploadUrl = await storageService.getPresignedPutUrl(key, mimeType, 600)
    return {
      uploadUrl,
      s3Key: key,
      s3Bucket: s3Bucket ?? '',
    }
  },

  async agentCompletePayroll(
    agentUserId: string,
    assignmentId: string,
    params: { proofS3Key: string; proofS3Bucket: string },
  ): Promise<{ agentRewardPoints: string; hostPayoutPoints: string }> {
    const now = new Date()
    const prefix = `payroll/proofs/${assignmentId}/`
    if (!params.proofS3Key.startsWith(prefix)) {
      throw new AppError(400, 'Invalid proof key', 'INVALID_PROOF_KEY')
    }

    const config = await withdrawalService.getPayrollConfig()
    const waitingExpiresAt = new Date(Date.now() + config.waitingHours * 60 * 60 * 1000)

    let rewardOut = '0'
    let hostPayoutOut = '0'
    let notifyWithdrawalId: string | null = null
    let notifyHostUserId: string | null = null

    await prisma.$transaction(
      async (tx) => {
        const a = await tx.withdrawalPayrollAssignment.findFirst({
          where: { id: assignmentId, agencyUserId: agentUserId },
          include: { withdrawal: true },
        })
        if (!a) throw new AppError(404, 'Assignment not found', 'NOT_FOUND')
        if (a.status === 'WAITING') {
          throw new AppError(400, 'Assignment is under host review', 'AGENT_LOCKED_OUT')
        }
        if (a.status !== 'PENDING') {
          throw new AppError(400, 'Assignment not active', 'INVALID_STATE')
        }
        if (a.expiresAt <= now) {
          throw new AppError(400, 'SLA expired', 'SLA_EXPIRED')
        }

        const hostPayoutPoints = withdrawalHostPayoutPoints({
          amountPoints: a.withdrawal.amountPoints,
          platformFeePoints: a.withdrawal.platformFeePoints,
          serviceFeePoints: a.withdrawal.serviceFeePoints,
        })
        const reward = a.withdrawal.agentRewardPoints ?? 0n
        const hostUserId = a.withdrawal.userId
        notifyWithdrawalId = a.withdrawalId
        notifyHostUserId = hostUserId

        rewardOut = reward.toString()
        hostPayoutOut = hostPayoutPoints.toString()

        await payrollAssignmentRepository.updateStatus(
          {
            id: assignmentId,
            status: 'WAITING',
            proofS3Key: params.proofS3Key,
            proofS3Bucket: params.proofS3Bucket,
            waitingExpiresAt,
          },
          tx,
        )

        await withdrawalRepository.updateStatus(
          {
            id: a.withdrawalId,
            status: 'WAITING',
          },
          tx,
        )

        // Agency credits (host payout + processing reward) happen only after the
        // waitingHours dispute window elapses without a dispute (autoCompleteWaiting).
      },
      { timeout: INTERACTIVE_TX_MS },
    )

    await removePayrollSla(assignmentId)
    await enqueuePayrollWaiting(assignmentId, waitingExpiresAt)
    await bustPayrollSummaryCache(agentUserId)

    console.info(
      `[withdrawal] Payroll proof → WAITING withdrawal=${notifyWithdrawalId} assignment=${assignmentId} agent=${agentUserId}`,
    )

    if (notifyWithdrawalId && notifyHostUserId) {
      void enqueuePlatformWithdrawalMessage({
        withdrawalId: notifyWithdrawalId,
        event: 'waiting',
        hostUserId: notifyHostUserId,
        agentUserId,
      }).catch(() => {})
    }

    return { agentRewardPoints: rewardOut, hostPayoutPoints: hostPayoutOut }
  },

  async getAdminPresignedProofUrl(withdrawalId: string, mimeType: string) {
    const w = await prismaRead.withdrawal.findUnique({ where: { id: withdrawalId } })
    if (!w) throw new AppError(404, 'Withdrawal not found', 'NOT_FOUND')
    if (w.status !== 'PENDING_PLATFORM') {
      throw new AppError(400, 'Proof upload not allowed', 'INVALID_STATE')
    }

    const isTakeover = !isPlatformHandledWithdrawal(w)
    const key = isTakeover
      ? `payroll/proofs/takeover/${withdrawalId}/${randomUUID()}`
      : `payroll/proofs/platform/${withdrawalId}/${randomUUID()}`
    const uploadUrl = await storageService.getPresignedPutUrl(key, mimeType, 600)
    return {
      uploadUrl,
      s3Key: key,
      s3Bucket: s3Bucket ?? '',
    }
  },

  async adminCompletePlatformPayout(
    adminUserId: string,
    withdrawalId: string,
    params: { proofS3Key: string; proofS3Bucket: string },
  ): Promise<{ hostPayoutPoints: string; waitingExpiresAt: string }> {
    const prefix = `payroll/proofs/platform/${withdrawalId}/`
    if (!params.proofS3Key.startsWith(prefix)) {
      throw new AppError(400, 'Invalid proof key', 'INVALID_PROOF_KEY')
    }

    const config = await withdrawalService.getPayrollConfig()
    const waitingExpiresAt = new Date(Date.now() + config.waitingHours * 60 * 60 * 1000)

    let hostPayoutOut = '0'
    let hostUserId: string | null = null

    await prisma.$transaction(
      async (tx) => {
        await lockWithdrawalAndAssertNoLiveEpayPayout(tx, withdrawalId)
        const w = await tx.withdrawal.findUnique({ where: { id: withdrawalId } })
        if (!w) throw new AppError(404, 'Withdrawal not found', 'NOT_FOUND')
        if (!isPlatformHandledWithdrawal(w)) {
          throw new AppError(
            400,
            'Complete is only for platform-handled EPAY withdrawals',
            'EPAY_PLATFORM_PAYOUT',
          )
        }
        if (w.status !== 'PENDING_PLATFORM') {
          throw new AppError(400, 'Withdrawal is not awaiting platform payout', 'INVALID_STATE')
        }

        const hostPayoutPoints = withdrawalHostPayoutPoints({
          amountPoints: w.amountPoints,
          platformFeePoints: w.platformFeePoints,
          serviceFeePoints: w.serviceFeePoints,
        })
        hostPayoutOut = hostPayoutPoints.toString()
        hostUserId = w.userId

        await withdrawalRepository.updateStatus(
          {
            id: withdrawalId,
            status: 'WAITING',
            proofS3Key: params.proofS3Key,
            proofS3Bucket: params.proofS3Bucket,
            waitingExpiresAt,
            payoutRef: params.proofS3Key,
          },
          tx,
        )
      },
      { timeout: INTERACTIVE_TX_MS },
    )

    await enqueuePlatformWaiting(withdrawalId, waitingExpiresAt)

    auditService.logAdmin({
      adminUserId,
      targetUserId: hostUserId,
      actionType: 'WITHDRAWAL_PLATFORM_PAID_PROOF',
      actionStatus: 'success',
      actionDetails: { withdrawalId, proofS3Key: params.proofS3Key },
    })

    if (hostUserId) {
      void enqueuePlatformWithdrawalMessage({
        withdrawalId,
        event: 'waiting',
        hostUserId,
      }).catch(() => {})
    }

    return { hostPayoutPoints: hostPayoutOut, waitingExpiresAt: waitingExpiresAt.toISOString() }
  },

  /**
   * BANK payroll the agency could not complete (`PENDING_PLATFORM`, AGENCY handler).
   * Company pays the host; host-payout units + 60% fee reward go to the company agency user.
   */
  async adminCompletePayrollTakeover(
    adminUserId: string,
    withdrawalId: string,
    params: { proofS3Key: string; proofS3Bucket: string },
  ): Promise<{ hostPayoutPoints: string; waitingExpiresAt: string; companyAgencyUserId: string }> {
    const prefix = `payroll/proofs/takeover/${withdrawalId}/`
    if (!params.proofS3Key.startsWith(prefix)) {
      throw new AppError(400, 'Invalid proof key', 'INVALID_PROOF_KEY')
    }

    const companyAgencyUserId = await companyAgencyService.requireCompanyAgencyUserId()
    const config = await withdrawalService.getPayrollConfig()
    const waitingExpiresAt = new Date(Date.now() + config.waitingHours * 60 * 60 * 1000)

    let hostPayoutOut = '0'
    let hostUserId: string | null = null

    await prisma.$transaction(
      async (tx) => {
        const w = await tx.withdrawal.findUnique({ where: { id: withdrawalId } })
        if (!w) throw new AppError(404, 'Withdrawal not found', 'NOT_FOUND')
        if (isPlatformHandledWithdrawal(w)) {
          throw new AppError(
            400,
            'Use platform complete for EPAY withdrawals',
            'EPAY_PLATFORM_PAYOUT',
          )
        }
        if (w.status !== 'PENDING_PLATFORM') {
          throw new AppError(400, 'Withdrawal is not awaiting platform takeover', 'INVALID_STATE')
        }

        const hostPayoutPoints = withdrawalHostPayoutPoints({
          amountPoints: w.amountPoints,
          platformFeePoints: w.platformFeePoints,
          serviceFeePoints: w.serviceFeePoints,
        })
        hostPayoutOut = hostPayoutPoints.toString()
        hostUserId = w.userId

        await withdrawalRepository.updateStatus(
          {
            id: withdrawalId,
            status: 'WAITING',
            proofS3Key: params.proofS3Key,
            proofS3Bucket: params.proofS3Bucket,
            waitingExpiresAt,
            payoutRef: params.proofS3Key,
          },
          tx,
        )
      },
      { timeout: INTERACTIVE_TX_MS },
    )

    await enqueuePlatformWaiting(withdrawalId, waitingExpiresAt)

    auditService.logAdmin({
      adminUserId,
      targetUserId: hostUserId,
      actionType: 'WITHDRAWAL_PAYROLL_TAKEOVER_PROOF',
      actionStatus: 'success',
      actionDetails: { withdrawalId, proofS3Key: params.proofS3Key, companyAgencyUserId },
    })

    if (hostUserId) {
      void enqueuePlatformWithdrawalMessage({
        withdrawalId,
        event: 'waiting',
        hostUserId,
      }).catch(() => {})
    }

    return {
      hostPayoutPoints: hostPayoutOut,
      waitingExpiresAt: waitingExpiresAt.toISOString(),
      companyAgencyUserId,
    }
  },

  async getAdminManualPayrollCompleteUploadUrl(withdrawalId: string, mimeType: string) {
    const w = await prismaRead.withdrawal.findUnique({ where: { id: withdrawalId } })
    if (!w) throw new AppError(404, 'Withdrawal not found', 'NOT_FOUND')
    if (isPlatformHandledWithdrawal(w)) {
      throw new AppError(
        400,
        'EPAY withdrawals are paid by the platform - use the platform complete flow',
        'EPAY_PLATFORM_PAYOUT',
      )
    }
    if (w.status !== 'PENDING' && w.status !== 'PENDING_PLATFORM') {
      throw new AppError(400, 'Withdrawal is not awaiting an agency payout', 'INVALID_STATE')
    }
    const key = `payroll/proofs/admin-manual/${withdrawalId}/${randomUUID()}`
    const uploadUrl = await storageService.getPresignedPutUrl(key, mimeType, 600)
    return {
      uploadUrl,
      s3Key: key,
      s3Bucket: s3Bucket ?? '',
    }
  },

  /**
   * Admin attaches proof and marks a BANK payroll withdrawal complete on behalf of a chosen
   * agency, then puts it into the normal WAITING (host dispute-window) state - same terminus as
   * agentCompletePayroll, just admin-triggered for any eligible agency instead of whoever
   * currently holds the (possibly stale) open assignment.
   *
   * Exists for the case where agency A actually paid the host, but the SLA expired before they
   * attached proof and the withdrawal auto-reassigned to agency B (or exhausted attempts into
   * PENDING_PLATFORM) before admin could intervene. Superseding B's now-stale open assignment
   * (if any) keeps the "at most one open assignment per withdrawal" invariant that assignToAgency
   * depends on.
   */
  async adminCompletePayrollForAgency(
    adminUserId: string,
    withdrawalId: string,
    params: { agencyUserId: string; proofS3Key: string; proofS3Bucket: string; reason?: string },
  ): Promise<{
    assignmentId: string
    agentRewardPoints: string
    hostPayoutPoints: string
    waitingExpiresAt: string
  }> {
    const prefix = `payroll/proofs/admin-manual/${withdrawalId}/`
    if (!params.proofS3Key.startsWith(prefix)) {
      throw new AppError(400, 'Invalid proof key', 'INVALID_PROOF_KEY')
    }

    const config = await withdrawalService.getPayrollConfig()
    const waitingExpiresAt = new Date(Date.now() + config.waitingHours * 60 * 60 * 1000)
    const now = new Date()

    let assignmentIdOut = ''
    let rewardOut = '0'
    let hostPayoutOut = '0'
    let supersededAssignmentId: string | null = null
    /** The open assignment's SLA job (if it was PENDING) needs clearing either way - whether
     * it was superseded or reused in place, it's no longer PENDING after this. */
    let openAssignmentSlaToClear: string | null = null
    let hostUserIdOut = ''

    await prisma.$transaction(
      async (tx) => {
        const w = await tx.withdrawal.findUnique({ where: { id: withdrawalId } })
        if (!w) throw new AppError(404, 'Withdrawal not found', 'NOT_FOUND')
        if (isPlatformHandledWithdrawal(w)) {
          throw new AppError(
            400,
            'EPAY withdrawals are paid by the platform - use the platform complete flow',
            'EPAY_PLATFORM_PAYOUT',
          )
        }
        if (w.status !== 'PENDING' && w.status !== 'PENDING_PLATFORM') {
          throw new AppError(400, 'Withdrawal is not awaiting an agency payout', 'INVALID_STATE')
        }
        if (params.agencyUserId === w.userId) {
          throw new AppError(
            400,
            'Payroll cannot be assigned to the withdrawer (agency owners cannot process their own payroll)',
            'PAYROLL_SELF_ASSIGN_FORBIDDEN',
          )
        }

        const agency = await tx.agency.findUnique({ where: { userId: params.agencyUserId } })
        const paused =
          !!agency?.pausedAt &&
          !(agency.pausedUntil != null && agency.pausedUntil.getTime() <= now.getTime())
        if (!agency || !agency.payrollEnabled || !agency.payrollPrivilegeGranted || paused) {
          throw new AppError(
            400,
            'Agency is not eligible for payroll (privilege, accept-toggle, or pause)',
            'PAYROLL_AGENCY_INELIGIBLE',
          )
        }

        // Whatever open assignment currently holds this withdrawal - most likely a different
        // agency's PENDING one, exactly the reassignment race this exists to fix.
        const openAssignment = await tx.withdrawalPayrollAssignment.findFirst({
          where: { withdrawalId, status: { in: ['PENDING', 'WAITING'] } },
        })

        if (openAssignment?.status === 'PENDING') {
          openAssignmentSlaToClear = openAssignment.id
        }

        let assignmentId: string
        if (openAssignment && openAssignment.agencyUserId === params.agencyUserId) {
          // Same agency already holds it (e.g. admin is uploading proof on their behalf) -
          // complete that row in place rather than superseding it with a lookalike new one.
          await payrollAssignmentRepository.updateStatus(
            {
              id: openAssignment.id,
              status: 'WAITING',
              proofS3Key: params.proofS3Key,
              proofS3Bucket: params.proofS3Bucket,
              waitingExpiresAt,
            },
            tx,
          )
          assignmentId = openAssignment.id
        } else {
          let assignmentCount = w.assignmentCount
          if (openAssignment) {
            await payrollAssignmentRepository.updateStatus(
              {
                id: openAssignment.id,
                status: 'REJECTED',
                rejectedAt: now,
                rejectionReason: `Superseded by admin manual completion for a different agency${
                  params.reason ? `: ${params.reason}` : ''
                }`,
              },
              tx,
            )
            const wAfter = await withdrawalRepository.incrementAssignmentCount(withdrawalId, tx)
            assignmentCount = wAfter.assignmentCount
            supersededAssignmentId = openAssignment.id
          }

          assignmentId = randomUUID()
          await payrollAssignmentRepository.create(
            {
              id: assignmentId,
              withdrawalId,
              agencyUserId: params.agencyUserId,
              expiresAt: waitingExpiresAt,
              assignmentNumber: assignmentCount + 1,
              status: 'WAITING',
              proofS3Key: params.proofS3Key,
              proofS3Bucket: params.proofS3Bucket,
              waitingExpiresAt,
            },
            tx,
          )
        }
        await withdrawalRepository.touchAgencyPayrollTimestamp(params.agencyUserId, tx)
        await withdrawalRepository.updateStatus({ id: withdrawalId, status: 'WAITING' }, tx)

        const hostPayoutPoints = withdrawalHostPayoutPoints({
          amountPoints: w.amountPoints,
          platformFeePoints: w.platformFeePoints,
          serviceFeePoints: w.serviceFeePoints,
        })
        rewardOut = (w.agentRewardPoints ?? 0n).toString()
        hostPayoutOut = hostPayoutPoints.toString()
        assignmentIdOut = assignmentId
        hostUserIdOut = w.userId
      },
      { timeout: INTERACTIVE_TX_MS },
    )

    if (openAssignmentSlaToClear) await removePayrollSla(openAssignmentSlaToClear)
    await enqueuePayrollWaiting(assignmentIdOut, waitingExpiresAt)
    await bustPayrollSummaryCache(params.agencyUserId)

    auditService.logAdmin({
      adminUserId,
      targetUserId: params.agencyUserId,
      actionType: 'WITHDRAWAL_PAYROLL_ADMIN_MANUAL_COMPLETE',
      actionStatus: 'success',
      actionDetails: {
        withdrawalId,
        agencyUserId: params.agencyUserId,
        assignmentId: assignmentIdOut,
        supersededAssignmentId,
        reason: params.reason ?? null,
      },
    })

    void enqueuePlatformWithdrawalMessage({
      withdrawalId,
      event: 'waiting',
      hostUserId: hostUserIdOut,
      agentUserId: params.agencyUserId,
    }).catch(() => {})

    return {
      assignmentId: assignmentIdOut,
      agentRewardPoints: rewardOut,
      hostPayoutPoints: hostPayoutOut,
      waitingExpiresAt: waitingExpiresAt.toISOString(),
    }
  },

  /** Presign for correcting a proof screenshot - any withdrawal status, no restriction. */
  async getAdminPayrollProofUploadUrl(withdrawalId: string, mimeType: string) {
    const w = await prismaRead.withdrawal.findUnique({ where: { id: withdrawalId } })
    if (!w) throw new AppError(404, 'Withdrawal not found', 'NOT_FOUND')
    const key = `payroll/proofs/admin-edit/${withdrawalId}/${randomUUID()}`
    const uploadUrl = await storageService.getPresignedPutUrl(key, mimeType, 600)
    return {
      uploadUrl,
      s3Key: key,
      s3Bucket: s3Bucket ?? '',
    }
  },

  /**
   * Corrects a wrong/missing proof screenshot after the fact - deliberately works on a payroll
   * in ANY status (including already COMPLETED/PAID), since this only edits the evidence field
   * and never touches status or ledger credits.
   *
   * - `assignmentId` given: edits that specific assignment's proof directly (the normal case -
   *   admin is looking at one assignment and its agency is already implicit).
   * - No `assignmentId` but `agencyUserId` given: finds that agency's most recent assignment on
   *   this withdrawal and edits its proof instead.
   * - Neither given: edits the withdrawal's own proof fields (EPAY/platform-handled proof, or a
   *   BANK withdrawal with no assignment at all) - agency is optional, not required.
   */
  async adminUpdatePayrollProof(
    adminUserId: string,
    withdrawalId: string,
    params: {
      assignmentId?: string
      agencyUserId?: string
      proofS3Key: string
      proofS3Bucket: string
      reason?: string
    },
  ): Promise<{
    target: 'assignment' | 'withdrawal'
    assignmentId: string | null
    proofImageUrl: string
  }> {
    const prefix = `payroll/proofs/admin-edit/${withdrawalId}/`
    if (!params.proofS3Key.startsWith(prefix)) {
      throw new AppError(400, 'Invalid proof key', 'INVALID_PROOF_KEY')
    }

    let targetAssignmentId: string | null = null
    let target: 'assignment' | 'withdrawal' = 'withdrawal'

    await prisma.$transaction(
      async (tx) => {
        const w = await tx.withdrawal.findUnique({ where: { id: withdrawalId } })
        if (!w) throw new AppError(404, 'Withdrawal not found', 'NOT_FOUND')

        if (params.assignmentId) {
          const a = await tx.withdrawalPayrollAssignment.findFirst({
            where: { id: params.assignmentId, withdrawalId },
          })
          if (!a) throw new AppError(404, 'Assignment not found', 'NOT_FOUND')
          await payrollAssignmentRepository.updateStatus(
            {
              id: a.id,
              status: a.status,
              proofS3Key: params.proofS3Key,
              proofS3Bucket: params.proofS3Bucket,
            },
            tx,
          )
          targetAssignmentId = a.id
          target = 'assignment'
          return
        }

        if (params.agencyUserId) {
          const a = await tx.withdrawalPayrollAssignment.findFirst({
            where: { withdrawalId, agencyUserId: params.agencyUserId },
            orderBy: { assignedAt: 'desc' },
          })
          if (!a) {
            throw new AppError(
              404,
              'No assignment found for that agency on this withdrawal',
              'NOT_FOUND',
            )
          }
          await payrollAssignmentRepository.updateStatus(
            {
              id: a.id,
              status: a.status,
              proofS3Key: params.proofS3Key,
              proofS3Bucket: params.proofS3Bucket,
            },
            tx,
          )
          targetAssignmentId = a.id
          target = 'assignment'
          return
        }

        await withdrawalRepository.updateStatus(
          {
            id: withdrawalId,
            status: w.status,
            proofS3Key: params.proofS3Key,
            proofS3Bucket: params.proofS3Bucket,
          },
          tx,
        )
      },
      { timeout: INTERACTIVE_TX_MS },
    )

    auditService.logAdmin({
      adminUserId,
      targetUserId: params.agencyUserId ?? null,
      actionType: 'WITHDRAWAL_PAYROLL_PROOF_EDITED',
      actionStatus: 'success',
      actionDetails: {
        withdrawalId,
        target,
        assignmentId: targetAssignmentId,
        agencyUserId: params.agencyUserId ?? null,
        reason: params.reason ?? null,
      },
    })

    return {
      target,
      assignmentId: targetAssignmentId,
      proofImageUrl: storageService.getCdnOrS3PublicUrl(params.proofS3Key),
    }
  },

  /** WAITING → COMPLETED + withdrawal PAID; credits agency host-payout + reward. */
  async autoCompleteWaiting(assignmentId: string): Promise<void> {
    const pre = await prismaRead.withdrawalPayrollAssignment.findUnique({
      where: { id: assignmentId },
      include: { withdrawal: true },
    })
    if (!pre) return

    const hostUserId = pre.withdrawal.userId
    const agentUserId = pre.agencyUserId
    const withdrawalId = pre.withdrawalId
    const grossPoints = pre.withdrawal.amountPoints
    const hostPayoutPoints = withdrawalHostPayoutPoints({
      amountPoints: pre.withdrawal.amountPoints,
      platformFeePoints: pre.withdrawal.platformFeePoints,
      serviceFeePoints: pre.withdrawal.serviceFeePoints,
    })
    const reward = pre.withdrawal.agentRewardPoints ?? 0n
    const proofKey = pre.proofS3Key
    const now = new Date()

    await prisma.$transaction(
      async (tx) => {
        const a = await tx.withdrawalPayrollAssignment.findUnique({
          where: { id: assignmentId },
          include: { withdrawal: true },
        })
        if (!a || a.status !== 'WAITING') return
        if (a.waitingExpiresAt && a.waitingExpiresAt > now) return

        await payrollAssignmentRepository.updateStatus(
          {
            id: assignmentId,
            status: 'COMPLETED',
            completedAt: now,
          },
          tx,
        )

        await withdrawalRepository.updateStatus(
          {
            id: a.withdrawalId,
            status: 'PAID',
            payoutRef: proofKey ?? undefined,
            processedAt: now,
          },
          tx,
        )

        // Credit agency after dispute window (idempotent — safe if proof path already credited in legacy).
        if (hostPayoutPoints > 0n) {
          await pointWalletService.creditInTransaction(
            agentUserId,
            hostPayoutPoints,
            PointTxType.PAYROLL_HOST_PAYOUT,
            tx,
            {
              idempotencyKey: `payroll-host-payout:${assignmentId}`,
              refId: withdrawalId,
              counterpartyId: hostUserId,
              description: 'Payroll host payout',
              applyLivestreamLevel: false,
            },
          )
        }

        if (reward > 0n) {
          await pointWalletService.creditInTransaction(
            agentUserId,
            reward,
            PointTxType.PAYROLL_PROCESSING_REWARD,
            tx,
            {
              idempotencyKey: `payroll-reward:${assignmentId}`,
              refId: withdrawalId,
              counterpartyId: hostUserId,
              description: 'Payroll processing reward',
              applyLivestreamLevel: false,
            },
          )
        }

        // Legacy soft-escrow creates: settle host ledger now (new model already hard-debited at create).
        const hardDebitAtCreate = await pointLedgerRepository.findByIdempotencyKey(
          tx,
          `withdrawal-debit:${withdrawalId}`,
        )
        const softEscrowAtCreate = await pointLedgerRepository.findByIdempotencyKey(
          tx,
          `withdrawal-escrow:${withdrawalId}`,
        )
        if (softEscrowAtCreate && !hardDebitAtCreate) {
          await pointWalletService.debit(
            hostUserId,
            grossPoints,
            PointTxType.WITHDRAWAL_ESCROW_SETTLED,
            tx,
            {
              idempotencyKey: `withdrawal-settled:${assignmentId}`,
              refId: withdrawalId,
              counterpartyId: agentUserId,
              description: 'Withdrawal escrow settled',
              availabilityCheck: false,
              freezeCheck: false,
            },
          )
          await tx.wallet.update({
            where: {
              userId_currencyType: {
                userId: hostUserId,
                currencyType: WalletCurrencyType.POINT,
              },
            },
            data: { unconfirmedPoints: { decrement: grossPoints } },
          })
        }
      },
      { timeout: INTERACTIVE_TX_MS },
    )

    await removePayrollWaiting(assignmentId)
    await bustPayrollSummaryCache(agentUserId)
    await walletService.adjustPointBalanceCache(agentUserId, 0n)
    await walletService.adjustPointBalanceCache(hostUserId, 0n)
    await walletService.bustUnconfirmedCache(hostUserId)

    void enqueuePlatformWithdrawalMessage({
      withdrawalId,
      event: 'paid',
      hostUserId,
      agentUserId,
    }).catch(() => {})
  },

  /** Platform (EPAY) WAITING → PAID. Host already hard-debited; no agency credits. */
  async autoCompletePlatformWaiting(withdrawalId: string): Promise<void> {
    const pre = await prismaRead.withdrawal.findUnique({ where: { id: withdrawalId } })
    if (!pre) return
    if (pre.status !== 'WAITING') return
    if (!isPlatformHandledWithdrawal(pre)) return
    if (pre.waitingExpiresAt && pre.waitingExpiresAt > new Date()) return

    const now = new Date()
    await prisma.$transaction(
      async (tx) => {
        const w = await tx.withdrawal.findUnique({ where: { id: withdrawalId } })
        if (!w || w.status !== 'WAITING') return
        if (!isPlatformHandledWithdrawal(w)) return
        if (w.waitingExpiresAt && w.waitingExpiresAt > now) return

        await withdrawalRepository.updateStatus(
          {
            id: withdrawalId,
            status: 'PAID',
            payoutRef: w.proofS3Key ?? w.payoutRef ?? undefined,
            processedAt: now,
          },
          tx,
        )
      },
      { timeout: INTERACTIVE_TX_MS },
    )

    await removePlatformWaiting(withdrawalId)

    const existingCash = await companyCashRepository.findByWithdrawalReason(
      withdrawalId,
      CompanyCashReason.EPAY_PAYOUT,
    )
    if (!existingCash && pre.hostPayoutUsd && Number(pre.hostPayoutUsd) > 0) {
      await companyCashService.record({
        direction: CompanyCashDirection.OUT,
        reason: CompanyCashReason.EPAY_PAYOUT,
        amountUsd: pre.hostPayoutUsd,
        unitsAmount: withdrawalHostPayoutPoints({
          amountPoints: pre.amountPoints,
          platformFeePoints: pre.platformFeePoints,
          serviceFeePoints: pre.serviceFeePoints,
        }),
        counterpartyUserId: pre.userId,
        withdrawalId,
        description: 'EPAY host payout',
        adminUserId: 'system',
      })
    }

    void enqueuePlatformWithdrawalMessage({
      withdrawalId,
      event: 'paid',
      hostUserId: pre.userId,
    }).catch(() => {})
  },

  /** BANK takeover WAITING → PAID; credits company agency inventory + 60% fee reward. */
  async autoCompleteTakeoverWaiting(withdrawalId: string): Promise<void> {
    const pre = await prismaRead.withdrawal.findUnique({ where: { id: withdrawalId } })
    if (!pre) return
    if (pre.status !== 'WAITING') return
    if (isPlatformHandledWithdrawal(pre)) return
    if (pre.waitingExpiresAt && pre.waitingExpiresAt > new Date()) return

    const companyAgencyUserId = await companyAgencyService.requireCompanyAgencyUserId()
    const hostPayoutPoints = withdrawalHostPayoutPoints({
      amountPoints: pre.amountPoints,
      platformFeePoints: pre.platformFeePoints,
      serviceFeePoints: pre.serviceFeePoints,
    })
    const reward = pre.agentRewardPoints ?? 0n
    const hostUserId = pre.userId
    const now = new Date()

    await prisma.$transaction(
      async (tx) => {
        const w = await tx.withdrawal.findUnique({ where: { id: withdrawalId } })
        if (!w || w.status !== 'WAITING') return
        if (isPlatformHandledWithdrawal(w)) return
        if (w.waitingExpiresAt && w.waitingExpiresAt > now) return

        await withdrawalRepository.updateStatus(
          {
            id: withdrawalId,
            status: 'PAID',
            payoutRef: w.proofS3Key ?? w.payoutRef ?? undefined,
            processedAt: now,
          },
          tx,
        )

        if (hostPayoutPoints > 0n) {
          await pointWalletService.creditInTransaction(
            companyAgencyUserId,
            hostPayoutPoints,
            PointTxType.PAYROLL_TAKEOVER_INVENTORY,
            tx,
            {
              idempotencyKey: `payroll-takeover:${withdrawalId}`,
              refId: withdrawalId,
              counterpartyId: hostUserId,
              description: 'Payroll takeover inventory',
              applyLivestreamLevel: false,
            },
          )
        }

        if (reward > 0n) {
          await pointWalletService.creditInTransaction(
            companyAgencyUserId,
            reward,
            PointTxType.PAYROLL_PROCESSING_REWARD,
            tx,
            {
              idempotencyKey: `payroll-takeover-reward:${withdrawalId}`,
              refId: withdrawalId,
              counterpartyId: hostUserId,
              description: 'Payroll takeover processing reward',
              applyLivestreamLevel: false,
            },
          )
        }
      },
      { timeout: INTERACTIVE_TX_MS },
    )

    await removePlatformWaiting(withdrawalId)
    await walletService.adjustPointBalanceCache(companyAgencyUserId, 0n)

    const existingCash = await companyCashRepository.findByWithdrawalReason(
      withdrawalId,
      CompanyCashReason.PAYROLL_TAKEOVER_PAYOUT,
    )
    if (!existingCash && pre.hostPayoutUsd && Number(pre.hostPayoutUsd) > 0) {
      await companyCashService.record({
        direction: CompanyCashDirection.OUT,
        reason: CompanyCashReason.PAYROLL_TAKEOVER_PAYOUT,
        amountUsd: pre.hostPayoutUsd,
        unitsAmount: hostPayoutPoints,
        counterpartyUserId: hostUserId,
        withdrawalId,
        description: 'Company takeover host payout',
        adminUserId: 'system',
      })
    }

    void enqueuePlatformWithdrawalMessage({
      withdrawalId,
      event: 'paid',
      hostUserId,
    }).catch(() => {})
  },

  async createDisputeEvidenceUploadUrl(
    withdrawalId: string,
    userId: string,
    mimeType: string,
  ): Promise<{ uploadUrl: string; s3Key: string; expiresInSec: number }> {
    const row = await prismaRead.withdrawal.findFirst({
      where: { id: withdrawalId, userId },
      select: { status: true, payoutHandler: true, methodType: true },
    })
    if (!row) throw new AppError(404, 'Withdrawal not found', 'NOT_FOUND')
    const waitingAssignment =
      await payrollAssignmentRepository.findWaitingByWithdrawalId(withdrawalId)
    const allowWaitingEvidence =
      (row.status === 'PENDING' || row.status === 'WAITING') &&
      (!!waitingAssignment || isPlatformHandledWithdrawal(row))
    if (row.status !== 'PAID' && row.status !== 'DISPUTED' && !allowWaitingEvidence) {
      throw new AppError(
        400,
        'Evidence upload only allowed for PAID, DISPUTED, or WAITING withdrawals',
        'INVALID_STATE',
      )
    }

    const ext = mimeType.split('/')[1]?.replace('jpeg', 'jpg') ?? 'jpg'
    const s3Key = `withdrawal/disputes/${userId}/${withdrawalId}/${Date.now()}.${ext}`
    const uploadUrl = await storageService.getPresignedPutUrl(
      s3Key,
      mimeType,
      DISPUTE_EVIDENCE_PRESIGN_TTL,
    )
    return {
      uploadUrl,
      s3Key,
      expiresInSec: DISPUTE_EVIDENCE_PRESIGN_TTL,
    }
  },

  async disputeWithdrawal(hostUserId: string, withdrawalId: string, input: DisputeWithdrawalInput) {
    const w = await prismaRead.withdrawal.findFirst({
      where: { id: withdrawalId, userId: hostUserId },
      include: {
        payrollAssignments: {
          where: { status: 'WAITING' },
          take: 1,
        },
      },
    })
    if (!w) throw new AppError(404, 'Withdrawal not found', 'NOT_FOUND')
    if (w.disputeTicketId) {
      throw new AppError(409, 'Dispute already raised', 'DISPUTE_ALREADY_RAISED')
    }

    const waitingAssignment = w.payrollAssignments[0] ?? null
    const isPlatformWaiting = w.status === 'WAITING' && isPlatformHandledWithdrawal(w)
    const isWaitingPeriod =
      ((w.status === 'PENDING' || w.status === 'WAITING') && waitingAssignment != null) ||
      isPlatformWaiting

    if (w.status !== 'PAID' && !isWaitingPeriod) {
      throw new AppError(400, 'Withdrawal cannot be disputed in its current state', 'INVALID_STATE')
    }

    if (w.status === 'PAID') {
      if (!w.processedAt) {
        throw new AppError(400, 'Missing processed timestamp', 'INVALID_STATE')
      }
      const windowEnd = new Date(w.processedAt)
      windowEnd.setDate(windowEnd.getDate() + 30)
      if (new Date() > windowEnd) {
        throw new AppError(400, 'Dispute window expired', 'DISPUTE_WINDOW_EXPIRED')
      }
    }

    const completed = await payrollAssignmentRepository.findCompletedForWithdrawal(withdrawalId)

    const evidenceUrl = input.evidenceS3Key
      ? storageService.getPublicUrl(input.evidenceS3Key)
      : undefined

    const ticket = await supportService.createTicket(hostUserId, {
      type: 'REPORT_COMPLAINTS',
      subType: 'WITHDRAWAL_DISPUTE',
      description: `Withdrawal dispute for ID: ${withdrawalId}. ${input.description}`,
      imageUrl: evidenceUrl,
      transactionRef: { refType: 'WITHDRAWAL', refId: withdrawalId },
    })

    await prisma.withdrawal.update({
      where: { id: withdrawalId },
      data: {
        status: WithdrawalStatus.DISPUTED,
        disputeTicketId: ticket.publicId,
      },
    })

    if (waitingAssignment) {
      try {
        await removePayrollWaiting(waitingAssignment.id)
      } catch {
        /* non-fatal */
      }
      await bustPayrollSummaryCache(waitingAssignment.agencyUserId)
    }
    if (isPlatformWaiting) {
      try {
        await removePlatformWaiting(withdrawalId)
      } catch {
        /* non-fatal */
      }
    }

    auditService.log({
      userId: hostUserId,
      actionType: 'WITHDRAWAL_DISPUTE_RAISED',
      actionStatus: 'success',
      actionDetails: {
        withdrawalId,
        ticketPublicId: ticket.publicId,
        agencyUserId: waitingAssignment?.agencyUserId ?? completed?.agencyUserId,
        proofS3Key: waitingAssignment?.proofS3Key ?? completed?.proofS3Key,
        evidenceS3Key: input.evidenceS3Key,
        waitingPeriod: isWaitingPeriod,
      },
    })

    return { ticketId: ticket.publicId }
  },

  /** EPAY / platform: mark paid, no agency credits. */
  async adminResolvePlatformDisputePaid(
    adminUserId: string,
    withdrawalId: string,
    reason: string,
  ): Promise<void> {
    const pre = await prismaRead.withdrawal.findUnique({ where: { id: withdrawalId } })
    if (!pre) throw new AppError(404, 'Withdrawal not found', 'NOT_FOUND')
    if (pre.status !== 'DISPUTED' || !isPlatformHandledWithdrawal(pre)) {
      throw new AppError(400, 'Withdrawal is not a platform dispute', 'INVALID_STATE')
    }
    const now = new Date()
    await prisma.$transaction(
      async (tx) => {
        const w = await tx.withdrawal.findUnique({ where: { id: withdrawalId } })
        if (!w || w.status !== 'DISPUTED') return
        await withdrawalRepository.updateStatus(
          {
            id: withdrawalId,
            status: 'PAID',
            payoutRef: w.proofS3Key ?? w.payoutRef ?? undefined,
            processedAt: now,
            disputeTicketId: null,
            failReason: null,
          },
          tx,
        )
      },
      { timeout: INTERACTIVE_TX_MS },
    )
    await removePlatformWaiting(withdrawalId)
    await closeDisputeTicketByPublicId(pre.disputeTicketId, adminUserId)
    auditService.logAdmin({
      adminUserId,
      targetUserId: pre.userId,
      actionType: 'WITHDRAWAL_DISPUTE_RESOLVED_AGENT',
      actionStatus: 'success',
      actionDetails: { withdrawalId, reason, payoutHandler: 'PLATFORM' },
    })
    void enqueuePlatformWithdrawalMessage({
      withdrawalId,
      event: 'paid',
      hostUserId: pre.userId,
    }).catch(() => {})
  },

  /** EPAY / platform: refund full gross; do not assign to an agency. */
  async adminResolvePlatformDisputeRefund(
    adminUserId: string,
    withdrawalId: string,
    reason: string,
  ): Promise<void> {
    const pre = await prismaRead.withdrawal.findUnique({ where: { id: withdrawalId } })
    if (!pre) throw new AppError(404, 'Withdrawal not found', 'NOT_FOUND')
    if (pre.status !== 'DISPUTED' || !isPlatformHandledWithdrawal(pre)) {
      throw new AppError(400, 'Withdrawal is not a platform dispute', 'INVALID_STATE')
    }
    await prisma.$transaction(
      async (tx) => {
        const w = await tx.withdrawal.findUnique({ where: { id: withdrawalId } })
        if (!w || w.status !== 'DISPUTED') return
        const hardDebitAtCreate = await pointLedgerRepository.findByIdempotencyKey(
          tx,
          `withdrawal-debit:${withdrawalId}`,
        )
        if (hardDebitAtCreate) {
          await pointWalletService.creditInTransaction(
            w.userId,
            w.amountPoints,
            PointTxType.WITHDRAWAL_REFUND,
            tx,
            {
              idempotencyKey: `withdrawal-refund:${withdrawalId}`,
              refId: withdrawalId,
              description: `Withdrawal dispute refund: ${reason}`,
              applyLivestreamLevel: false,
            },
          )
        }
        await withdrawalRepository.updateStatus(
          {
            id: withdrawalId,
            status: 'FAILED',
            failReason: reason,
            disputeTicketId: null,
          },
          tx,
        )
      },
      { timeout: INTERACTIVE_TX_MS },
    )
    await removePlatformWaiting(withdrawalId)
    await walletService.adjustPointBalanceCache(pre.userId, 0n)
    await closeDisputeTicketByPublicId(pre.disputeTicketId, adminUserId)
    auditService.logAdmin({
      adminUserId,
      targetUserId: pre.userId,
      actionType: 'WITHDRAWAL_DISPUTE_RESOLVED_HOST',
      actionStatus: 'success',
      actionDetails: { withdrawalId, reason, payoutHandler: 'PLATFORM', refunded: true },
    })
    void enqueuePlatformWithdrawalMessage({
      withdrawalId,
      event: 'failed',
      hostUserId: pre.userId,
      reason,
    }).catch(() => {})
  },

  async adminResolveDisputeFavourAgent(
    adminUserId: string,
    withdrawalId: string,
    reason: string,
  ): Promise<void> {
    const pre = await prismaRead.withdrawal.findUnique({
      where: { id: withdrawalId },
      include: {
        payrollAssignments: {
          where: { status: 'WAITING' },
          take: 1,
        },
      },
    })
    if (!pre) throw new AppError(404, 'Withdrawal not found', 'NOT_FOUND')
    if (pre.status !== 'DISPUTED') {
      throw new AppError(400, 'Withdrawal is not disputed', 'INVALID_STATE')
    }
    if (isPlatformHandledWithdrawal(pre)) {
      await withdrawalService.adminResolvePlatformDisputePaid(adminUserId, withdrawalId, reason)
      return
    }
    const assignment = pre.payrollAssignments[0]
    if (!assignment) {
      throw new AppError(404, 'Waiting assignment not found', 'NOT_FOUND')
    }

    const hostUserId = pre.userId
    const agentUserId = assignment.agencyUserId
    const grossPoints = pre.amountPoints
    const hostPayoutPoints = withdrawalHostPayoutPoints({
      amountPoints: pre.amountPoints,
      platformFeePoints: pre.platformFeePoints,
      serviceFeePoints: pre.serviceFeePoints,
    })
    const reward = pre.agentRewardPoints ?? 0n
    const proofKey = assignment.proofS3Key
    const ticketPublicId = pre.disputeTicketId
    const now = new Date()

    await prisma.$transaction(
      async (tx) => {
        const w = await tx.withdrawal.findUnique({
          where: { id: withdrawalId },
          include: {
            payrollAssignments: {
              where: { id: assignment.id, status: 'WAITING' },
              take: 1,
            },
          },
        })
        if (!w || w.status !== 'DISPUTED') return
        const a = w.payrollAssignments[0]
        if (!a) return

        await payrollAssignmentRepository.updateStatus(
          { id: a.id, status: 'COMPLETED', completedAt: now },
          tx,
        )

        await withdrawalRepository.updateStatus(
          {
            id: withdrawalId,
            status: 'PAID',
            payoutRef: proofKey ?? undefined,
            processedAt: now,
          },
          tx,
        )

        await tx.withdrawal.update({
          where: { id: withdrawalId },
          data: { disputeTicketId: null, failReason: null },
        })

        // Host was hard-debited at create (new); settle by crediting the agency.
        if (hostPayoutPoints > 0n) {
          await pointWalletService.creditInTransaction(
            agentUserId,
            hostPayoutPoints,
            PointTxType.PAYROLL_HOST_PAYOUT,
            tx,
            {
              idempotencyKey: `payroll-host-payout:${a.id}`,
              refId: withdrawalId,
              counterpartyId: hostUserId,
              description: `Payroll host payout (admin: ${reason})`,
              applyLivestreamLevel: false,
            },
          )
        }

        if (reward > 0n) {
          await pointWalletService.creditInTransaction(
            agentUserId,
            reward,
            PointTxType.PAYROLL_PROCESSING_REWARD,
            tx,
            {
              idempotencyKey: `payroll-reward:${a.id}`,
              refId: withdrawalId,
              counterpartyId: hostUserId,
              description: `Payroll processing reward (admin: ${reason})`,
              applyLivestreamLevel: false,
            },
          )
        }

        const hardDebitAtCreate = await pointLedgerRepository.findByIdempotencyKey(
          tx,
          `withdrawal-debit:${withdrawalId}`,
        )
        const softEscrowAtCreate = await pointLedgerRepository.findByIdempotencyKey(
          tx,
          `withdrawal-escrow:${withdrawalId}`,
        )
        if (softEscrowAtCreate && !hardDebitAtCreate) {
          await pointWalletService.debit(
            hostUserId,
            grossPoints,
            PointTxType.WITHDRAWAL_ESCROW_SETTLED,
            tx,
            {
              idempotencyKey: `withdrawal-settled:${a.id}`,
              refId: withdrawalId,
              counterpartyId: agentUserId,
              description: `Withdrawal escrow settled (admin: ${reason})`,
              availabilityCheck: false,
              freezeCheck: false,
            },
          )
          await tx.wallet.update({
            where: {
              userId_currencyType: {
                userId: hostUserId,
                currencyType: WalletCurrencyType.POINT,
              },
            },
            data: { unconfirmedPoints: { decrement: grossPoints } },
          })
        }
      },
      { timeout: INTERACTIVE_TX_MS },
    )

    await removePayrollWaiting(assignment.id)
    await walletService.adjustPointBalanceCache(agentUserId, 0n)
    await walletService.adjustPointBalanceCache(hostUserId, 0n)
    await walletService.bustUnconfirmedCache(hostUserId)
    await bustPayrollSummaryCache(agentUserId)
    await closeDisputeTicketByPublicId(ticketPublicId, adminUserId)

    auditService.logAdmin({
      adminUserId,
      targetUserId: hostUserId,
      actionType: 'WITHDRAWAL_DISPUTE_RESOLVED_AGENT',
      actionStatus: 'success',
      actionDetails: { withdrawalId, reason, agencyUserId: agentUserId },
    })

    void enqueuePlatformWithdrawalMessage({
      withdrawalId,
      event: 'paid',
      hostUserId,
      agentUserId,
    }).catch(() => {})
  },

  async adminResolveDisputeFavourHost(
    adminUserId: string,
    withdrawalId: string,
    reason: string,
    overrideAgencyUserId?: string,
  ): Promise<void> {
    const pre = await prismaRead.withdrawal.findUnique({
      where: { id: withdrawalId },
      include: {
        payrollAssignments: {
          where: { status: 'WAITING' },
          take: 1,
        },
      },
    })
    if (!pre) throw new AppError(404, 'Withdrawal not found', 'NOT_FOUND')
    if (pre.status !== 'DISPUTED') {
      throw new AppError(400, 'Withdrawal is not disputed', 'INVALID_STATE')
    }
    if (isPlatformHandledWithdrawal(pre)) {
      await withdrawalService.adminResolvePlatformDisputeRefund(adminUserId, withdrawalId, reason)
      return
    }
    const assignment = pre.payrollAssignments[0]
    if (!assignment) {
      throw new AppError(404, 'Waiting assignment not found', 'NOT_FOUND')
    }

    const agentUserId = assignment.agencyUserId
    const hostPayoutPoints = withdrawalHostPayoutPoints({
      amountPoints: pre.amountPoints,
      platformFeePoints: pre.platformFeePoints,
      serviceFeePoints: pre.serviceFeePoints,
    })
    const agentReward = pre.agentRewardPoints ?? 0n
    const ticketPublicId = pre.disputeTicketId
    const now = new Date()

    await prisma.$transaction(
      async (tx) => {
        const w = await tx.withdrawal.findUnique({
          where: { id: withdrawalId },
          include: {
            payrollAssignments: {
              where: { id: assignment.id, status: 'WAITING' },
              take: 1,
            },
          },
        })
        if (!w || w.status !== 'DISPUTED') return
        const a = w.payrollAssignments[0]
        if (!a) return

        if (hostPayoutPoints > 0n) {
          const payoutKey = `payroll-host-payout:${a.id}`
          const existingPayout = await pointLedgerRepository.findByIdempotencyKey(tx, payoutKey)
          if (existingPayout) {
            await pointWalletService.debit(
              agentUserId,
              hostPayoutPoints,
              PointTxType.ADJUSTMENT,
              tx,
              {
                idempotencyKey: `payroll-host-payout-reversal:${a.id}`,
                refId: withdrawalId,
                description: `Payroll host payout reversal: ${reason}`,
                availabilityCheck: false,
              },
            )
          }
        }

        if (agentReward > 0n) {
          const rewardKey = `payroll-reward:${a.id}`
          const existingReward = await pointLedgerRepository.findByIdempotencyKey(tx, rewardKey)
          if (existingReward) {
            await pointWalletService.debit(agentUserId, agentReward, PointTxType.ADJUSTMENT, tx, {
              idempotencyKey: `payroll-reward-reversal:${a.id}`,
              refId: withdrawalId,
              description: `Payroll reward reversal: ${reason}`,
              availabilityCheck: false,
            })
          }
        }

        await payrollAssignmentRepository.updateStatus(
          {
            id: a.id,
            status: 'REJECTED',
            rejectedAt: now,
            rejectionReason: reason,
          },
          tx,
        )

        await tx.withdrawal.update({
          where: { id: withdrawalId },
          data: {
            status: 'PENDING',
            disputeTicketId: null,
            assignmentCount: { increment: 1 },
          },
        })
      },
      { timeout: INTERACTIVE_TX_MS },
    )

    await removePayrollWaiting(assignment.id)
    await walletService.adjustPointBalanceCache(agentUserId, 0n)
    await bustPayrollSummaryCache(agentUserId)
    await closeDisputeTicketByPublicId(ticketPublicId, adminUserId)

    await withdrawalService.assignToAgency(withdrawalId, {
      overrideAgencyUserId: overrideAgencyUserId ?? agentUserId,
      allowBeyondAssignmentCap: true,
    })

    auditService.logAdmin({
      adminUserId,
      targetUserId: pre.userId,
      actionType: 'WITHDRAWAL_DISPUTE_RESOLVED_HOST',
      actionStatus: 'success',
      actionDetails: {
        withdrawalId,
        reason,
        reassignedTo: overrideAgencyUserId ?? agentUserId,
      },
    })
  },

  /** @deprecated use disputeWithdrawal */
  async raiseDispute(hostUserId: string, withdrawalId: string, description?: string) {
    return withdrawalService.disputeWithdrawal(hostUserId, withdrawalId, {
      description: description ?? 'Withdrawal dispute',
    })
  },

  async adminReverseWithdrawal(
    adminUserId: string,
    withdrawalId: string,
    reason: string,
    opts?: { bypassAgeLimit?: boolean },
  ) {
    const w = await prismaRead.withdrawal.findUnique({
      where: { id: withdrawalId },
    })
    if (!w) throw new AppError(404, 'Withdrawal not found', 'NOT_FOUND')
    if (w.status === 'FAILED') {
      return w
    }
    // v2 allows cancelling open (escrowed) withdrawals in addition to reversing
    // settled (PAID/DISPUTED) ones.
    const REVERSIBLE: WithdrawalStatus[] = [
      'PAID',
      'DISPUTED',
      'PENDING',
      'PENDING_PLATFORM',
      'WAITING',
    ]
    if (!REVERSIBLE.includes(w.status)) {
      throw new AppError(400, 'Withdrawal cannot be reversed', 'INVALID_STATE')
    }

    if (!opts?.bypassAgeLimit) {
      if (!isAdminWithdrawalRevertable({ status: w.status, processedAt: w.processedAt })) {
        const ageMs = w.processedAt ? Date.now() - w.processedAt.getTime() : 0
        throw new AppError(
          400,
          `Withdrawal can only be reversed within ${ADMIN_WITHDRAWAL_REVERT_MAX_AGE_MS / (24 * 60 * 60 * 1000)} days of payment`,
          'WITHDRAWAL_REVERT_WINDOW_EXPIRED',
          {
            processedAt: w.processedAt?.toISOString() ?? null,
            maxAgeMs: ADMIN_WITHDRAWAL_REVERT_MAX_AGE_MS,
            ageMs,
          },
        )
      }
    }

    const isV2 = w.withdrawalVersion === 2
    // PAID means agency was credited and withdrawal finished. DISPUTED may still be
    // unsettled (during waiting window) or post-PAID dispute.
    const wasSettled = w.status === 'PAID'

    const completed = await payrollAssignmentRepository.findCompletedForWithdrawal(withdrawalId)
    const waitingAssignment =
      await payrollAssignmentRepository.findWaitingByWithdrawalId(withdrawalId)
    const creditAssignment = waitingAssignment ?? completed
    const agencyUserId = creditAssignment?.agencyUserId ?? null
    const hostPayoutPoints = withdrawalHostPayoutPoints({
      amountPoints: w.amountPoints,
      platformFeePoints: w.platformFeePoints,
      serviceFeePoints: w.serviceFeePoints,
    })
    const agentReward = w.agentRewardPoints ?? 0n

    const openAssignment = await prismaRead.withdrawalPayrollAssignment.findFirst({
      where: {
        withdrawalId,
        status: { in: ['PENDING', 'WAITING'] },
      },
    })

    await prisma.$transaction(
      async (tx) => {
        // Never refund while an Epay transfer for this withdrawal may still land.
        await lockWithdrawalAndAssertNoLiveEpayPayout(tx, withdrawalId)
        const hardDebitAtCreate = await pointLedgerRepository.findByIdempotencyKey(
          tx,
          `withdrawal-debit:${withdrawalId}`,
        )
        const softEscrowAtCreate = await pointLedgerRepository.findByIdempotencyKey(
          tx,
          `withdrawal-escrow:${withdrawalId}`,
        )

        // New model hard-debits at create; legacy soft-escrow only reduced ledger on settle.
        const needsHostRefund = Boolean(hardDebitAtCreate) || wasSettled || !isV2
        const needsUnconfirmedRelease = Boolean(softEscrowAtCreate) && !wasSettled

        if (needsHostRefund) {
          await pointWalletService.creditInTransaction(
            w.userId,
            w.amountPoints,
            PointTxType.WITHDRAWAL_REFUND,
            tx,
            {
              idempotencyKey: `withdrawal-refund:${withdrawalId}`,
              refId: withdrawalId,
              description: `Withdrawal reversal: ${reason}`,
              applyLivestreamLevel: false,
            },
          )
        }

        if (needsUnconfirmedRelease) {
          await tx.wallet.update({
            where: {
              userId_currencyType: {
                userId: w.userId,
                currencyType: WalletCurrencyType.POINT,
              },
            },
            data: { unconfirmedPoints: { decrement: w.amountPoints } },
          })
        }

        if (agencyUserId && creditAssignment && hostPayoutPoints > 0n) {
          const payoutKey = `payroll-host-payout:${creditAssignment.id}`
          const existingPayout = await pointLedgerRepository.findByIdempotencyKey(tx, payoutKey)
          if (existingPayout) {
            await pointWalletService.debit(
              agencyUserId,
              hostPayoutPoints,
              PointTxType.ADJUSTMENT,
              tx,
              {
                idempotencyKey: `payroll-host-payout-reversal:${creditAssignment.id}`,
                refId: withdrawalId,
                description: `Payroll host payout reversal for withdrawal ${withdrawalId}`,
                availabilityCheck: false,
              },
            )
          }
        }

        if (agencyUserId && creditAssignment && agentReward > 0n) {
          const rewardKey = `payroll-reward:${creditAssignment.id}`
          const existing = await pointLedgerRepository.findByIdempotencyKey(tx, rewardKey)
          if (existing) {
            await pointWalletService.debit(agencyUserId, agentReward, PointTxType.ADJUSTMENT, tx, {
              idempotencyKey: `payroll-reward-reversal:${creditAssignment.id}`,
              refId: withdrawalId,
              description: `Payroll reward reversal for withdrawal ${withdrawalId}`,
              availabilityCheck: false,
            })
          }
        }

        if (openAssignment) {
          await payrollAssignmentRepository.updateStatus(
            {
              id: openAssignment.id,
              status: 'EXPIRED',
              rejectionReason: `Withdrawal reversed: ${reason}`,
            },
            tx,
          )
        }

        await withdrawalRepository.updateStatus(
          {
            id: withdrawalId,
            status: 'FAILED',
            failReason: reason,
          },
          tx,
        )
      },
      { timeout: INTERACTIVE_TX_MS },
    )

    if (openAssignment) {
      await removePayrollSla(openAssignment.id)
      if (openAssignment.status === 'WAITING') {
        await removePayrollWaiting(openAssignment.id)
      }
      await bustPayrollSummaryCache(openAssignment.agencyUserId)
    }
    if (isPlatformHandledWithdrawal(w)) {
      await removePlatformWaiting(withdrawalId)
    }

    await walletService.adjustPointBalanceCache(w.userId, 0n)
    await walletService.bustUnconfirmedCache(w.userId)
    if (agencyUserId) {
      await walletService.adjustPointBalanceCache(agencyUserId, 0n)
      await bustPayrollSummaryCache(agencyUserId)
    }

    auditService.logAdmin({
      adminUserId,
      targetUserId: w.userId,
      actionType: 'WITHDRAWAL_REVERSED',
      actionStatus: 'success',
      actionDetails: { withdrawalId, reason },
    })

    void enqueuePlatformWithdrawalMessage({
      withdrawalId,
      event: 'failed',
      hostUserId: w.userId,
      agentUserId: agencyUserId ?? undefined,
      reason,
    }).catch(() => {})

    return prismaRead.withdrawal.findUniqueOrThrow({ where: { id: withdrawalId } })
  },

  /**
   * When admin freezes points: close all unsettled withdrawals and release soft escrow
   * (or reverse real debits for legacy v1). Settled PAID/DISPUTED rows are left alone.
   */
  async cancelUnsettledWithdrawalsForPointsFreeze(
    userId: string,
    adminUserId: string,
  ): Promise<{ cancelledIds: string[]; skippedEpayInFlightIds: string[] }> {
    const open = await prisma.withdrawal.findMany({
      where: {
        userId,
        status: {
          in: ['PENDING', 'PENDING_PLATFORM', 'KYC_CHECK', 'APPROVED', 'PROCESSING', 'WAITING'],
        },
      },
      select: { id: true },
      orderBy: { requestedAt: 'asc' },
    })

    const cancelledIds: string[] = []
    const skippedEpayInFlightIds: string[] = []
    for (const row of open) {
      try {
        await withdrawalService.adminReverseWithdrawal(
          adminUserId,
          row.id,
          'Points frozen by admin — withdrawal cancelled and escrow released',
          { bypassAgeLimit: true },
        )
        cancelledIds.push(row.id)
      } catch (err) {
        // The money is already on its way through Epay; it cannot be stopped from here.
        if (err instanceof AppError && err.code === 'EPAY_PAYOUT_IN_FLIGHT') {
          skippedEpayInFlightIds.push(row.id)
          continue
        }
        throw err
      }
    }
    return { cancelledIds, skippedEpayInFlightIds }
  },

  /**
   * Epay confirmed the transfer for a platform (EPAY) withdrawal: PENDING_PLATFORM → WAITING,
   * exactly like the admin's manual "paid + proof" step but with the Epay order as the payout
   * reference. The existing WAITING → PAID job then books the company payout. Idempotent:
   * a withdrawal that already left PENDING_PLATFORM is left alone (returns false).
   */
  async markPlatformPayoutSentViaEpay(
    withdrawalId: string,
    info: { payoutRef: string; adminUserId: string | null; merchantOrderNo: string },
  ): Promise<boolean> {
    const config = await withdrawalService.getPayrollConfig()
    const waitingExpiresAt = new Date(Date.now() + config.waitingHours * 60 * 60 * 1000)
    let hostUserId: string | null = null

    const moved = await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM withdrawals WHERE id = ${withdrawalId}::uuid FOR UPDATE`
        const w = await tx.withdrawal.findUnique({ where: { id: withdrawalId } })
        if (!w || !isPlatformHandledWithdrawal(w) || w.status !== 'PENDING_PLATFORM') return false
        hostUserId = w.userId
        await withdrawalRepository.updateStatus(
          {
            id: withdrawalId,
            status: 'WAITING',
            waitingExpiresAt,
            payoutRef: info.payoutRef,
          },
          tx,
        )
        return true
      },
      { timeout: INTERACTIVE_TX_MS },
    )
    if (!moved) return false

    await enqueuePlatformWaiting(withdrawalId, waitingExpiresAt)
    auditService.logAdmin({
      adminUserId: info.adminUserId ?? 'system',
      targetUserId: hostUserId,
      actionType: 'WITHDRAWAL_PLATFORM_PAID_EPAY',
      actionStatus: 'success',
      actionDetails: {
        withdrawalId,
        payoutRef: info.payoutRef,
        merchantOrderNo: info.merchantOrderNo,
      },
    })
    if (hostUserId) {
      void enqueuePlatformWithdrawalMessage({
        withdrawalId,
        event: 'waiting',
        hostUserId,
      }).catch(() => {})
    }
    return true
  },

  async getWithdrawalHistory(userId: string, opts: { limit: number; cursor?: string }) {
    const rows = await withdrawalRepository.listForUser(userId, opts)
    const hasMore = rows.length > opts.limit
    const page = hasMore ? rows.slice(0, opts.limit) : rows
    const nextCursor = hasMore ? page[page.length - 1]?.id : undefined
    const [config, host] = await Promise.all([
      withdrawalService.getPayrollConfig(),
      prismaRead.user.findUnique({ where: { id: userId }, select: { country: true } }),
    ])
    const fx = resolveLocalFx(host?.country, config)
    return {
      items: page.map((row) => {
        const serialized = withdrawalService.serializeWithdrawal({
          ...row,
          latestAssignmentStatus: row.payrollAssignments[0]?.status ?? null,
        })
        const usd = Number(row.hostPayoutUsd ?? 0)
        return {
          ...serialized,
          ...formatLocalAmount(usd, fx),
        }
      }),
      nextCursor,
      hasMore,
    }
  },

  async getWithdrawalById(userId: string, id: string) {
    return withdrawalService.getWithdrawalDetail(id, userId)
  },

  async getWithdrawalDetail(withdrawalId: string, userId: string) {
    const row = await withdrawalRepository.findWithdrawalDetailForHost(withdrawalId, userId)
    if (!row) throw new AppError(404, 'Withdrawal not found', 'NOT_FOUND')

    const config = await withdrawalService.getPayrollConfig()

    const hostStatus = withdrawalService.resolveHostFacingStatus(
      row.status,
      row.payrollAssignments[0]?.status ?? null,
    )

    const timeTakenSeconds =
      hostStatus === 'PAID' && row.processedAt
        ? Math.round((row.processedAt.getTime() - row.requestedAt.getTime()) / 1000)
        : null

    const hostCountry = await prismaRead.user.findUnique({
      where: { id: userId },
      select: { country: true },
    })
    const local =
      row.hostPayoutUsd !== null
        ? formatLocalAmount(Number(row.hostPayoutUsd), resolveLocalFx(hostCountry?.country, config))
        : null

    const maskedMethod = row.paymentMethod ? mapPaymentMethodMaskedForHost(row.paymentMethod) : null

    /** Same shape as `GET /wallet/points/history/by-ref/:refId` (ledger parity). */
    let pointTransaction: Awaited<
      ReturnType<typeof pointWalletService.getTransactionsByRefId>
    > | null = null
    try {
      pointTransaction = await pointWalletService.getTransactionsByRefId(userId, withdrawalId)
    } catch (err) {
      if (!(err instanceof AppError && err.statusCode === 404)) throw err
    }

    const primaryLedgerEntry =
      pointTransaction?.entries.find((e) => e.txType === 'WITHDRAWAL') ??
      pointTransaction?.entries[0] ??
      null

    return {
      id: row.id,
      status: hostStatus,
      grossPoints: row.amountPoints.toString(),
      grossUsd: (Number(row.amountPoints) / 10_000).toFixed(2),
      hostPayoutPoints: withdrawalHostPayoutPoints({
        amountPoints: row.amountPoints,
        platformFeePoints: row.platformFeePoints,
        serviceFeePoints: row.serviceFeePoints,
      }).toString(),
      hostPayoutUsd: row.hostPayoutUsd?.toString() ?? null,
      platformFeePoints: row.platformFeePoints?.toString() ?? null,
      agentRewardPoints: row.agentRewardPoints?.toString() ?? null,
      serviceFeePoints: row.serviceFeePoints?.toString() ?? null,
      methodType: row.methodType ?? null,
      payoutHandler: row.payoutHandler ?? null,
      waitingExpiresAt: row.waitingExpiresAt?.toISOString() ?? null,
      notes: row.notes ?? null,
      timeTakenSeconds,
      timeTakenFormatted: timeTakenSeconds != null ? formatDuration(timeTakenSeconds) : null,
      localCurrencyAmount: local?.localCurrencyAmount ?? null,
      localCurrencyCode:
        local?.localCurrencyCode ?? resolveLocalFx(hostCountry?.country, config).code,
      paymentMethod: maskedMethod,
      requestedAt: row.requestedAt.toISOString(),
      processedAt: row.processedAt?.toISOString() ?? null,
      disputeTicketId: row.disputeTicketId ?? null,
      assignmentCount: row.assignmentCount,
      payoutRef: row.payoutRef ?? null,
      /** Same values as primary WITHDRAWAL ledger entry in point history detail. */
      orderNumber: primaryLedgerEntry?.orderNumber ?? null,
      platformId: primaryLedgerEntry?.platformId ?? null,
      pointTransaction,
    }
  },

  /**
   * Host-facing status. After proof upload, withdrawal is persisted as WAITING.
   * Legacy rows may still be PENDING with assignment WAITING — map those without backfill.
   */
  resolveHostFacingStatus(
    status: WithdrawalStatus,
    latestAssignmentStatus?: string | null,
  ): WithdrawalStatus {
    if (status === 'WAITING') return 'WAITING'
    if (status === 'PENDING' && latestAssignmentStatus === 'WAITING') return 'WAITING'
    return status
  },

  serializeWithdrawal(w: {
    id: string
    amountPoints: bigint
    status: WithdrawalStatus
    requestedAt: Date
    processedAt: Date | null
    hostPayoutUsd: Prisma.Decimal | null
    platformFeePoints: bigint | null
    agentRewardPoints: bigint | null
    serviceFeePoints?: bigint | null
    methodType?: string | null
    payoutHandler?: string | null
    proofS3Key?: string | null
    waitingExpiresAt?: Date | null
    assignmentCount: number
    disputeTicketId: string | null
    paymentMethodId: string | null
    failReason?: string | null
    /** When set (host history), map PENDING + assignment WAITING → WAITING. */
    latestAssignmentStatus?: string | null
  }) {
    const status =
      w.latestAssignmentStatus !== undefined
        ? withdrawalService.resolveHostFacingStatus(w.status, w.latestAssignmentStatus)
        : w.status
    const proofKey = w.proofS3Key?.trim() || null
    return {
      id: w.id,
      grossPoints: w.amountPoints.toString(),
      status,
      requestedAt: w.requestedAt.toISOString(),
      processedAt: w.processedAt?.toISOString() ?? null,
      hostPayoutUsd: w.hostPayoutUsd?.toString() ?? null,
      platformFeePoints: w.platformFeePoints?.toString() ?? null,
      agentRewardPoints: w.agentRewardPoints?.toString() ?? null,
      serviceFeePoints: w.serviceFeePoints?.toString() ?? null,
      methodType: w.methodType ?? null,
      payoutHandler: w.payoutHandler ?? null,
      waitingExpiresAt: w.waitingExpiresAt?.toISOString() ?? null,
      proofS3Key: proofKey,
      proofImageUrl: proofKey ? storageService.getCdnOrS3PublicUrl(proofKey) : null,
      assignmentCount: w.assignmentCount,
      disputeTicketId: w.disputeTicketId,
      paymentMethodId: w.paymentMethodId,
      failReason: w.failReason ?? null,
      /** Admin reverse eligibility (≤4 days from processedAt + reversible status). */
      canRevert: isAdminWithdrawalRevertable({ status: w.status, processedAt: w.processedAt }),
    }
  },

  async getAgentPayrollInbox(
    agencyUserId: string,
    status: 'PENDING' | 'WAITING' | 'COMPLETED',
    cursor: string | undefined,
    limit: number,
  ) {
    if (status === 'PENDING') {
      return withdrawalService.getAgentPayrollInboxPending(agencyUserId, cursor, limit)
    }
    if (status === 'WAITING') {
      return withdrawalService.getAgentPayrollInboxWaiting(agencyUserId, cursor, limit)
    }

    const rows = await payrollAssignmentRepository.findInboxByStatus(
      agencyUserId,
      'COMPLETED',
      cursor,
      limit,
    )
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const nextCursor = hasMore ? page[page.length - 1]?.id : undefined
    const config = await withdrawalService.getPayrollConfig()
    const tabCounts = await payrollAssignmentRepository.countInboxByStatus(agencyUserId)

    return {
      items: page.map((a) => {
        const settled = withdrawalService.mapSettledInboxItem(a, config)
        return {
          id: settled.id,
          status: settled.status,
          expiresAt: a.expiresAt.toISOString(),
          slaRemainingSeconds: 0,
          grossPoints: settled.grossPoints,
          hostPayoutUsd: settled.hostPayoutUsd,
          localCurrencyAmount: settled.localCurrencyAmount,
          localCurrencyCode: settled.localCurrencyCode,
          agentRewardPoints: settled.agentRewardPoints,
          paymentMethod: settled.paymentMethod,
        }
      }),
      nextCursor: nextCursor ?? null,
      total: tabCounts.completed,
    }
  },

  async getPayrollInbox(
    agencyUserId: string,
    opts: { status?: string; limit: number; cursor?: string },
  ) {
    const raw = (opts.status ?? 'PENDING').toUpperCase()
    const status =
      raw === 'WAITING' || raw === 'COMPLETED' ? (raw as 'WAITING' | 'COMPLETED') : 'PENDING'
    return withdrawalService.getAgentPayrollInbox(agencyUserId, status, opts.cursor, opts.limit)
  },

  async getPayrollAssignmentDetailForAgent(agencyUserId: string, assignmentId: string) {
    const row = await payrollAssignmentRepository.getByIdWithWithdrawalAndMethod(
      assignmentId,
      agencyUserId,
      new Date(),
    )
    if (!row) throw new AppError(404, 'Assignment not found', 'NOT_FOUND')
    return row
  },

  mapPendingInboxItem(a: InboxAssignmentRow, config: PayrollConfigSnapshot) {
    const hostPayoutUsd = Number(a.withdrawal.hostPayoutUsd ?? 0)
    return {
      id: a.id,
      status: a.status,
      withdrawalId: a.withdrawalId,
      expiresAt: a.expiresAt.toISOString(),
      slaRemainingSeconds: secondsUntil(a.expiresAt),
      grossPoints: agencyCreditPoints(
        a.withdrawal.amountPoints,
        a.withdrawal.platformFeePoints,
        a.withdrawal.serviceFeePoints,
      ),
      hostPayoutUsd: a.withdrawal.hostPayoutUsd?.toString() ?? null,
      ...formatLocalAmount(hostPayoutUsd, resolveLocalFx(a.withdrawal.user.country, config)),
      agentRewardPoints: a.withdrawal.agentRewardPoints?.toString() ?? '0',
      serviceFeePoints: a.withdrawal.serviceFeePoints?.toString() ?? null,
      paymentMethod: mapPaymentMethodForAgent(a.withdrawal.paymentMethod, a.status, a.expiresAt),
    }
  },

  mapWaitingInboxItem(a: InboxAssignmentRow, config: PayrollConfigSnapshot) {
    const hostPayoutUsd = Number(a.withdrawal.hostPayoutUsd ?? 0)
    const isDisputed = a.withdrawal.status === 'DISPUTED'
    const waitingExpiresAt = a.waitingExpiresAt
    const waitingSecondsRemaining =
      isDisputed || !waitingExpiresAt ? null : secondsUntil(waitingExpiresAt)
    return {
      id: a.id,
      status: a.status,
      withdrawalId: a.withdrawalId,
      waitingExpiresAt: waitingExpiresAt?.toISOString() ?? null,
      /** Countdown to end of waiting window (auto-PAID). Alias of waitingSecondsRemaining. */
      slaRemainingSeconds: waitingSecondsRemaining ?? 0,
      waitingSecondsRemaining,
      isDisputed,
      grossPoints: agencyCreditPoints(
        a.withdrawal.amountPoints,
        a.withdrawal.platformFeePoints,
        a.withdrawal.serviceFeePoints,
      ),
      hostPayoutUsd: a.withdrawal.hostPayoutUsd?.toString() ?? null,
      ...formatLocalAmount(hostPayoutUsd, resolveLocalFx(a.withdrawal.user.country, config)),
      agentRewardPoints: a.withdrawal.agentRewardPoints?.toString() ?? '0',
      serviceFeePoints: a.withdrawal.serviceFeePoints?.toString() ?? null,
      paymentMethod: a.withdrawal.paymentMethod
        ? mapPaymentMethodMaskedForAgent(a.withdrawal.paymentMethod)
        : null,
    }
  },

  mapSettledInboxItem(a: InboxAssignmentRow, config: PayrollConfigSnapshot) {
    const hostPayoutUsd = Number(a.withdrawal.hostPayoutUsd ?? 0)
    return {
      id: a.id,
      status: a.status as 'COMPLETED' | 'REJECTED',
      withdrawalId: a.withdrawalId,
      slaRemainingSeconds: 0,
      grossPoints: agencyCreditPoints(
        a.withdrawal.amountPoints,
        a.withdrawal.platformFeePoints,
        a.withdrawal.serviceFeePoints,
      ),
      hostPayoutUsd: a.withdrawal.hostPayoutUsd?.toString() ?? null,
      ...formatLocalAmount(hostPayoutUsd, resolveLocalFx(a.withdrawal.user.country, config)),
      agentRewardPoints: a.withdrawal.agentRewardPoints?.toString() ?? '0',
      serviceFeePoints: a.withdrawal.serviceFeePoints?.toString() ?? null,
      rejectionReason: a.rejectionReason ?? null,
      proofS3Key: a.proofS3Key ?? null,
      completedAt: a.completedAt?.toISOString() ?? null,
      rejectedAt: a.rejectedAt?.toISOString() ?? null,
      assignmentNumber: a.assignmentNumber,
      paymentMethod: a.withdrawal.paymentMethod
        ? mapPaymentMethodMaskedForAgent(a.withdrawal.paymentMethod)
        : null,
    }
  },

  async getAgentPayrollInboxPending(
    agencyUserId: string,
    cursor: string | undefined,
    limit: number,
  ) {
    const rows = await payrollAssignmentRepository.findByAgentAndStatus(
      agencyUserId,
      ['PENDING'],
      limit,
      cursor,
    )
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const config = await withdrawalService.getPayrollConfig()
    const tabCounts = await payrollAssignmentRepository.countInboxByStatus(agencyUserId)
    return {
      items: page.map((a) => withdrawalService.mapPendingInboxItem(a, config)),
      nextCursor: hasMore ? (page[page.length - 1]?.id ?? null) : null,
      total: tabCounts.pending,
    }
  },

  async getAgentPayrollInboxWaiting(
    agencyUserId: string,
    cursor: string | undefined,
    limit: number,
  ) {
    const rows = await payrollAssignmentRepository.findByAgentAndStatus(
      agencyUserId,
      ['WAITING'],
      limit,
      cursor,
    )
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const config = await withdrawalService.getPayrollConfig()
    const tabCounts = await payrollAssignmentRepository.countInboxByStatus(agencyUserId)
    return {
      items: page.map((a) => withdrawalService.mapWaitingInboxItem(a, config)),
      nextCursor: hasMore ? (page[page.length - 1]?.id ?? null) : null,
      total: tabCounts.waiting,
    }
  },

  async getAgentPayrollInboxSettled(
    agencyUserId: string,
    cursor: string | undefined,
    limit: number,
  ) {
    const listCursor = cursor ? decodeAssignmentCursor(cursor) : undefined
    const rows = await payrollAssignmentRepository.findSettledByAgent(
      agencyUserId,
      limit,
      listCursor,
    )
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const config = await withdrawalService.getPayrollConfig()
    const tabCounts = await payrollAssignmentRepository.countInboxByStatus(agencyUserId)
    const last = page[page.length - 1]
    return {
      items: page.map((a) => withdrawalService.mapSettledInboxItem(a, config)),
      nextCursor: hasMore && last ? encodeAssignmentCursor(last.updatedAt, last.id) : null,
      total: tabCounts.settled,
    }
  },

  async getAdminDisputedPayrolls(opts: { limit: number; cursor?: string; countries?: string[] }) {
    const take = opts.limit + 1
    const rows = await prismaRead.withdrawal.findMany({
      where: {
        status: 'DISPUTED',
        // BE-24: a country-restricted admin sees only hosts of their countries.
        ...(opts.countries ? { user: { country: { in: opts.countries } } } : {}),
        OR: [
          { payrollAssignments: { some: { status: 'WAITING' } } },
          { payoutHandler: 'PLATFORM' },
          { methodType: 'EPAY' },
        ],
        ...(opts.cursor ? { id: { lt: opts.cursor } } : {}),
      },
      orderBy: { requestedAt: 'desc' },
      take,
      include: {
        paymentMethod: true,
        payrollAssignments: {
          where: { status: 'WAITING' },
          take: 1,
          include: {
            agencyUser: {
              select: {
                id: true,
                username: true,
                firstName: true,
                lastName: true,
                publicId: true,
              },
            },
          },
        },
      },
    })
    const hasMore = rows.length > opts.limit
    const page = hasMore ? rows.slice(0, opts.limit) : rows
    const hostUsers = await prismaRead.user.findMany({
      where: { id: { in: page.map((w) => w.userId) } },
      select: {
        id: true,
        username: true,
        firstName: true,
        lastName: true,
        publicId: true,
        country: true,
      },
    })
    const hostById = new Map(hostUsers.map((u) => [u.id, u]))
    const config = await withdrawalService.getPayrollConfig()
    return {
      items: page.map((w) => {
        const a = w.payrollAssignments[0]
        const host = hostById.get(w.userId)
        const hostPayoutUsd = Number(w.hostPayoutUsd ?? 0)
        const platformProof = w.proofS3Key?.trim() || null
        return {
          withdrawalId: w.id,
          hostUserId: w.userId,
          hostDisplayName: host ? userDisplayName(host) : w.userId,
          hostPublicId: host?.publicId.toString() ?? '',
          grossPoints: w.amountPoints.toString(),
          hostPayoutUsd: w.hostPayoutUsd?.toString() ?? null,
          serviceFeePoints: w.serviceFeePoints?.toString() ?? null,
          methodType: w.methodType ?? null,
          payoutHandler: w.payoutHandler ?? null,
          ...formatLocalAmount(hostPayoutUsd, resolveLocalFx(host?.country, config)),
          disputeTicketId: w.disputeTicketId,
          requestedAt: w.requestedAt.toISOString(),
          assignment: a
            ? {
                id: a.id,
                agentUserId: a.agencyUserId,
                agentDisplayName: userDisplayName(a.agencyUser),
                agentPublicId: a.agencyUser.publicId.toString(),
                proofS3Key: a.proofS3Key,
                waitingExpiresAt: a.waitingExpiresAt?.toISOString() ?? null,
              }
            : null,
          proofS3Key: a?.proofS3Key ?? platformProof,
          proofImageUrl:
            (a?.proofS3Key ?? platformProof)
              ? storageService.getCdnOrS3PublicUrl((a?.proofS3Key ?? platformProof) as string)
              : null,
          paymentMethod: w.paymentMethod ? mapPaymentMethodMaskedForAgent(w.paymentMethod) : null,
        }
      }),
      nextCursor: hasMore ? (page[page.length - 1]?.id ?? null) : null,
      hasMore,
    }
  },
}
