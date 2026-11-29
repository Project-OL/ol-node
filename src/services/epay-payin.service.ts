import { Prisma } from '@prisma/client'
import { prisma } from '../config/database'
import { redisClient, RedisKeys } from '../config/redis'
import { mapPool } from '../utils/map-pool'
import {
  classifyEpayStatus,
  EPAY_STATUS_EXCEPTION,
  epayTxidOf,
  EPAY_CODE,
  epayCodeOf,
  EpayRejectedError,
  epayGateway,
  isEpayConfigured,
  type EpayOrderData,
} from '../lib/epay/epay-gateway.client'
import { epayOrderKindOf } from '../lib/epay/epay-order-no'
import { rootLogger } from '../utils/rootLogger'
import { coinWalletService, type EpayPaidFields } from './coin-wallet.service'
import { coinTradingService } from './coinTrading.service'
import { paymentRefundService } from './payment-refund.service'
import { paymentAttentionService } from './payment-attention.service'

const log = rootLogger.child({ module: 'epay-payin' })

/** An unpaid order is closed as EXPIRED after this long (Epay closes its own side sooner). */
export const PAYIN_EXPIRE_AFTER_MS = 24 * 60 * 60 * 1000
/** If Epay still says "no such order" this long after we created it, it never got created. */
export const PAYIN_NOT_FOUND_GRACE_MS = 30 * 60 * 1000
/** Reconcile backoff: orders younger than this are re-queried every PAYIN_REQUERY_YOUNG_MS… */
export const PAYIN_YOUNG_ORDER_MS = 60 * 60 * 1000
export const PAYIN_REQUERY_YOUNG_MS = 2 * 60 * 1000
/** …older ones every PAYIN_REQUERY_OLD_MS (until EXPIRED at 24 h). */
export const PAYIN_REQUERY_OLD_MS = 15 * 60 * 1000
/** The buyer's status poll triggers a fresh Epay query at most this often per order. */
export const PAYIN_POLL_QUERY_MIN_INTERVAL_MS = 5_000

export type PayinSettleSource = 'callback' | 'reconcile' | 'poll'

export type PayinSettleResult =
  | 'CREDITED'
  | 'ALREADY_FINAL'
  | 'FAILED'
  | 'EXPIRED'
  | 'PENDING'
  | 'REVIEW'
  | 'REFUNDED'
  | 'UNKNOWN_ORDER'

type Kind = 'PERSONAL_TOPUP' | 'TRADING_TOPUP'

interface LoadedOrder {
  kind: Kind
  id: string
  userId: string
  status: string
  createdAt: Date
  expectedAmount: Prisma.Decimal
  expectedCurrency: string
  /** USD (Epay balance) or USDT (crypto deposit; settles to USD). Trading orders only. */
  payCurrency: string
  /** USDT orders close on their own clock (Epay ~2 h), not the 24 h USD one. */
  expiresAt: Date | null
  /** Admin decision on a REVIEW order (trading only). */
  reviewDecision: string | null
  reviewCreditUnits: bigint | null
  reviewPaidUsd: Prisma.Decimal | null
}

/** Admin decisions that credit once Epay reports the payment as received (status 7). */
export const REVIEW_CREDIT_DECISIONS = ['CREDIT_PAID', 'CREDIT_ORDER'] as const

async function loadOrder(kind: Kind, merchantOrderNo: string): Promise<LoadedOrder | null> {
  if (kind === 'PERSONAL_TOPUP') {
    const o = await prisma.coinTopupOrder.findUnique({ where: { merchantOrderNo } })
    if (!o) return null
    return {
      kind,
      id: o.id,
      userId: o.userId,
      status: o.status,
      createdAt: o.createdAt,
      // priceCents is an integer; dividing by 100 is exact in Decimal.
      expectedAmount: new Prisma.Decimal(o.priceCents).div(100),
      expectedCurrency: o.currency,
      payCurrency: 'USD',
      expiresAt: null,
      reviewDecision: null,
      reviewCreditUnits: null,
      reviewPaidUsd: null,
    }
  }
  const o = await prisma.coinTradingTopupOrder.findUnique({ where: { merchantOrderNo } })
  if (!o) return null
  return {
    kind,
    id: o.id,
    userId: o.agentUserId,
    status: o.status,
    createdAt: o.createdAt,
    expectedAmount: o.amountUsd,
    expectedCurrency: o.currency,
    payCurrency: o.payCurrency,
    expiresAt: o.expiresAt,
    reviewDecision: o.reviewDecision,
    reviewCreditUnits: o.reviewCreditUnits,
    reviewPaidUsd: o.reviewPaidUsd,
  }
}

/** Conditional PENDING → final update; never touches an order another runner already settled. */
async function closeOrder(
  order: LoadedOrder,
  status: 'FAILED' | 'EXPIRED' | 'REVIEW',
  data: { epayStatus?: string | null; failureReason: string },
  fromStatuses: string[] = ['PENDING'],
): Promise<boolean> {
  const update = {
    status,
    epayStatus: data.epayStatus ?? undefined,
    failureReason: data.failureReason.slice(0, 255),
    lastQueriedAt: new Date(),
    queryAttempts: { increment: 1 },
  }
  const where = { id: order.id, status: { in: fromStatuses } }
  const res =
    order.kind === 'PERSONAL_TOPUP'
      ? await prisma.coinTopupOrder.updateMany({ where, data: update })
      : await prisma.coinTradingTopupOrder.updateMany({ where, data: update })
  return res.count > 0
}

async function touchOrder(order: LoadedOrder, epayStatus: string | null): Promise<void> {
  const data = {
    lastQueriedAt: new Date(),
    queryAttempts: { increment: 1 },
    ...(epayStatus != null ? { epayStatus } : {}),
  }
  if (order.kind === 'PERSONAL_TOPUP') {
    await prisma.coinTopupOrder.updateMany({ where: { id: order.id, status: 'PENDING' }, data })
  } else {
    await prisma.coinTradingTopupOrder.updateMany({
      where: { id: order.id, status: 'PENDING' },
      data,
    })
  }
}

function parseDecimal(v: unknown): Prisma.Decimal | null {
  if (v == null || v === '') return null
  try {
    const d = new Prisma.Decimal(String(v))
    return d.isFinite() ? d : null
  } catch {
    return null
  }
}

/**
 * Pay-in "paid" must match what we asked for, exactly: same order number, same amount
 * (Decimal compare, never float), same currency. Anything else goes to REVIEW for a human.
 */
export function checkPaidMatchesOrder(
  order: Pick<LoadedOrder, 'expectedAmount' | 'expectedCurrency'> & { payCurrency?: string },
  merchantOrderNo: string,
  data: EpayOrderData,
): { ok: true; paid: EpayPaidFields } | { ok: false; reason: string } {
  if (data.merchantOrderNo != null && data.merchantOrderNo !== merchantOrderNo) {
    return { ok: false, reason: `ORDER_NO_MISMATCH:${String(data.merchantOrderNo)}` }
  }
  const amount = parseDecimal(data.amount)
  // A USDT pay-in settles to USD: the order side is `amount` in the receive currency
  // (`currency` holds USDT on some crypto responses).
  const rawCurrency =
    order.payCurrency === 'USDT'
      ? (data.receiveCurrency ?? data.settlementCurrency ?? data.currency)
      : data.currency
  const currency = typeof rawCurrency === 'string' ? rawCurrency.trim().toUpperCase() : ''
  if (!amount || !currency) return { ok: false, reason: 'PAID_AMOUNT_OR_CURRENCY_MISSING' }
  if (currency !== order.expectedCurrency.toUpperCase()) {
    return { ok: false, reason: `CURRENCY_MISMATCH:${currency}` }
  }
  if (!amount.eq(order.expectedAmount)) {
    return { ok: false, reason: `AMOUNT_MISMATCH:${amount.toFixed(2)}` }
  }
  return {
    ok: true,
    paid: {
      epayOrderNo: typeof data.epayOrderNo === 'string' ? data.epayOrderNo : null,
      epayStatus: String(data.status),
      paidAmount: amount,
      paidCurrency: currency,
      fee: parseDecimal(data.fee),
    },
  }
}

/** Bell alert for super admins, once: only the runner whose REVIEW claim won calls this. */
function alertReview(order: LoadedOrder, merchantOrderNo: string, reason: string): void {
  paymentAttentionService.alert(
    'PAYMENT_REVIEW_NEEDED',
    order.userId,
    `Epay ${order.kind === 'TRADING_TOPUP' ? 'trading' : 'personal'} top-up ${merchantOrderNo} paid but held for review: ${reason}`,
  )
}

async function creditVerified(
  order: LoadedOrder,
  paid: EpayPaidFields,
  data?: EpayOrderData,
): Promise<boolean> {
  return order.kind === 'PERSONAL_TOPUP'
    ? (await coinWalletService.creditPaidTopup(order.id, paid)) != null
    : coinTradingService.creditPaidTopup(order.id, paid, { txid: epayTxidOf(data) })
}

/**
 * Epay status 11 "Exception": the payer sent more or less than the order (USDT). Epay holds
 * the money until someone confirms it in the Epay client, then sends status 7. We hold the
 * order as REVIEW with what was actually paid, and alert admins: they decide in our admin
 * (credit what was paid / the order amount / reject) BEFORE confirming at Epay.
 */
async function holdException(
  order: LoadedOrder,
  merchantOrderNo: string,
  data: EpayOrderData,
): Promise<PayinSettleResult> {
  const paidUsd = parseDecimal(data.receiveAmount) ?? parseDecimal(data.amount)
  const paidUsdt = parseDecimal(data.paymentAmount)
  const reason = `EPAY_EXCEPTION:paid ${paidUsdt?.toString() ?? '?'} ${String(data.paymentCurrency ?? '')}`
  const held = await closeOrder(order, 'REVIEW', { epayStatus: '11', failureReason: reason })
  if (!held) return 'ALREADY_FINAL'
  if (order.kind === 'TRADING_TOPUP') {
    await prisma.coinTradingTopupOrder.update({
      where: { id: order.id },
      data: {
        paidAmount: paidUsd ? paidUsd.toDecimalPlaces(2) : undefined,
        paidCurrency: order.expectedCurrency,
        txid: epayTxidOf(data) ?? undefined,
      },
    })
  }
  alertReview(
    order,
    merchantOrderNo,
    `${reason}: decide in Payments → Needs attention, then confirm it in the Epay client`,
  )
  log.warn({ merchantOrderNo, reason }, 'epay pay-in exception (wrong amount): held for review')
  return 'REVIEW'
}

/**
 * A REVIEW trading order an admin decided to credit: credit the decided units once Epay
 * reports the money as received (status 7, after the admin confirmed it in the Epay client).
 */
async function settleReviewDecision(
  order: LoadedOrder,
  merchantOrderNo: string,
): Promise<PayinSettleResult> {
  let data: EpayOrderData
  try {
    data = await epayGateway.queryPayin(merchantOrderNo)
  } catch (err) {
    if (err instanceof EpayRejectedError) return 'ALREADY_FINAL'
    throw err
  }
  const epayStatus = data?.status == null ? null : String(data.status)
  if (classifyEpayStatus(epayStatus) !== 'SUCCESS') {
    await prisma.coinTradingTopupOrder.updateMany({
      where: { id: order.id, status: 'REVIEW' },
      data: { lastQueriedAt: new Date(), queryAttempts: { increment: 1 }, epayStatus },
    })
    return 'REVIEW'
  }
  const units = order.reviewCreditUnits
  const paidUsd = order.reviewPaidUsd ?? parseDecimal(data.receiveAmount) ?? order.expectedAmount
  if (!units || units <= 0n) return 'REVIEW'
  const credited = await coinTradingService.creditPaidTopup(
    order.id,
    {
      epayOrderNo: typeof data.epayOrderNo === 'string' ? data.epayOrderNo : null,
      epayStatus: '7',
      paidAmount: paidUsd,
      paidCurrency: order.expectedCurrency,
      fee: parseDecimal(data.fee),
    },
    { units, fromStatuses: ['REVIEW'], txid: epayTxidOf(data) },
  )
  if (credited)
    log.warn({ merchantOrderNo, units: units.toString() }, 'epay reviewed pay-in credited')
  return credited ? 'CREDITED' : 'ALREADY_FINAL'
}

/**
 * A callback arrived for an order we had already closed as FAILED / EXPIRED. Nothing changes
 * unless Epay's own query says status 7: then an exact match credits (money received must
 * never strand the user), a mismatch goes to REVIEW. Any other answer leaves the order as is.
 */
async function settleLatePayment(
  order: LoadedOrder,
  merchantOrderNo: string,
): Promise<PayinSettleResult> {
  let data: EpayOrderData
  try {
    data = await epayGateway.queryPayin(merchantOrderNo)
  } catch (err) {
    if (err instanceof EpayRejectedError) return 'ALREADY_FINAL'
    throw err
  }
  const epayStatus = data?.status == null ? null : String(data.status)
  if (classifyEpayStatus(epayStatus) !== 'SUCCESS') return 'ALREADY_FINAL'

  const check = checkPaidMatchesOrder(order, merchantOrderNo, data)
  if (!check.ok) {
    const held = await closeOrder(
      order,
      'REVIEW',
      { epayStatus, failureReason: `LATE_${check.reason}` },
      [order.status],
    )
    if (held) alertReview(order, merchantOrderNo, `LATE_${check.reason}`)
    log.error(
      { merchantOrderNo, previousStatus: order.status, reason: check.reason },
      'epay LATE payment does not match the order: held for review, NOT credited',
    )
    return 'REVIEW'
  }
  const credited = await creditVerified(order, check.paid)
  if (credited) {
    log.warn(
      { merchantOrderNo, previousStatus: order.status },
      'epay LATE payment credited (order had been closed before Epay confirmed it)',
    )
    return 'CREDITED'
  }
  return 'ALREADY_FINAL'
}

/** Order statuses meaning "coins were credited" (personal = PAID, trading = COMPLETED). */
const PAYIN_CREDITED_STATUSES: readonly string[] = ['PAID', 'COMPLETED']

/** Epay's `refundOrder` (an object, or a JSON string in form-encoded payloads). */
export function parseEpayRefundOrder(v: unknown): Record<string, unknown> | null {
  if (v == null || v === '') return null
  if (typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
  if (typeof v === 'string') {
    try {
      const parsed: unknown = JSON.parse(v)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null
    } catch {
      return null
    }
  }
  return null
}

/**
 * Epay refunds a payment only when we ask, or for risk / compliance. It then shows a
 * `refundOrder` in the query and sends another callback. A completed refund (status 7) takes
 * the coins back and suspends + freezes the account (see payment-refund.service).
 */
async function settleRefundIfAny(
  order: LoadedOrder,
  merchantOrderNo: string,
): Promise<PayinSettleResult> {
  let data: EpayOrderData
  try {
    data = await epayGateway.queryPayin(merchantOrderNo)
  } catch (err) {
    if (err instanceof EpayRejectedError) return 'ALREADY_FINAL'
    throw err
  }
  const refund = parseEpayRefundOrder(data?.refundOrder)
  if (!refund || String(refund.status ?? '') !== '7') return 'ALREADY_FINAL'

  const refundNo =
    [refund.refundOrderNo, refund.merchantRefundNo, refund.epayRefundNo, refund.orderNo].find(
      (x): x is string => typeof x === 'string' && x.length > 0,
    ) ?? null
  const result = await paymentRefundService.applyRefund({
    channel: 'EPAY',
    purchaseExternalId: merchantOrderNo,
    refundExternalId: refundNo ? `${merchantOrderNo}:${refundNo}` : null,
    providerRef: refundNo,
    refundAmount: parseDecimal(refund.amount),
    reason: 'Epay refundOrder status 7',
    metadata: { refundOrder: refund as Prisma.InputJsonValue },
  })
  if (result.outcome === 'PURCHASE_NOT_FOUND') return 'ALREADY_FINAL'

  const where = { id: order.id, status: { in: [...PAYIN_CREDITED_STATUSES] } }
  const data2 = { status: 'REFUNDED', failureReason: 'EPAY_REFUNDED' }
  if (order.kind === 'PERSONAL_TOPUP') {
    await prisma.coinTopupOrder.updateMany({ where, data: data2 })
  } else {
    await prisma.coinTradingTopupOrder.updateMany({ where, data: data2 })
  }
  log.warn({ merchantOrderNo, outcome: result.outcome }, 'epay pay-in refunded')
  return 'REFUNDED'
}

export const epayPayinService = {
  /**
   * Bring one pay-in order to its true state. Never trusts the caller's payload: the outcome
   * always comes from Epay's own status query (`/payinApi/queryTransaction`).
   *  - 7 + amount/currency/order match → credit exactly once (status PAID / COMPLETED)
   *  - 7 but mismatch                   → REVIEW (no credit, logged at error level)
   *  - 5 / 6 / 8 / 20                   → FAILED
   *  - anything else                    → stays PENDING (EXPIRED after 24 h)
   * Safe to run concurrently and repeatedly. Throws on transport errors so a callback gets a
   * non-2xx and Epay retries it.
   */
  async settlePayin(
    merchantOrderNo: string,
    source: PayinSettleSource,
  ): Promise<PayinSettleResult> {
    const kind = epayOrderKindOf(merchantOrderNo)
    if (kind !== 'PERSONAL_TOPUP' && kind !== 'TRADING_TOPUP') return 'UNKNOWN_ORDER'
    const order = await loadOrder(kind, merchantOrderNo)
    if (!order) return 'UNKNOWN_ORDER'

    // A held order an admin decided to credit: credit once Epay says the money arrived.
    if (
      order.status === 'REVIEW' &&
      order.kind === 'TRADING_TOPUP' &&
      (REVIEW_CREDIT_DECISIONS as readonly string[]).includes(order.reviewDecision ?? '')
    ) {
      return settleReviewDecision(order, merchantOrderNo)
    }

    // A callback on an order we already credited: Epay sends another callback when it refunds
    // a payment, so re-check for a completed refund and apply the refund policy.
    if (PAYIN_CREDITED_STATUSES.includes(order.status) && source === 'callback') {
      return settleRefundIfAny(order, merchantOrderNo)
    }

    // Late payment: we closed the order (FAILED / EXPIRED = "no payment seen yet") but Epay
    // is now calling back about it. Re-check with Epay; if it really was paid, credit it.
    // Only a callback triggers this (reconcile/poll never re-open closed orders).
    const isLate = order.status === 'FAILED' || order.status === 'EXPIRED'
    if (order.status !== 'PENDING' && !(isLate && source === 'callback')) return 'ALREADY_FINAL'
    if (isLate) return settleLatePayment(order, merchantOrderNo)

    const ageMs = Date.now() - order.createdAt.getTime()
    let data: EpayOrderData
    try {
      data = await epayGateway.queryPayin(merchantOrderNo)
    } catch (err) {
      if (err instanceof EpayRejectedError) {
        // Only "order doesn't exist" (1013) may close an order, after a grace period (the
        // create call failed in transit). Any other refusal (e.g. 5000 System Error) is
        // Epay having a bad moment: leave it PENDING and ask again next run.
        if (epayCodeOf(err) === EPAY_CODE.ORDER_NOT_FOUND && ageMs > PAYIN_NOT_FOUND_GRACE_MS) {
          const reason = `EPAY_QUERY_REJECTED:${String(err.epayCode)}`
          await closeOrder(order, 'FAILED', { failureReason: reason })
          log.warn({ merchantOrderNo, source, reason }, 'epay pay-in closed: unknown at Epay')
          return 'FAILED'
        }
        await touchOrder(order, null)
        return 'PENDING'
      }
      throw err
    }

    const epayStatus = data?.status == null ? null : String(data.status)
    const outcome = classifyEpayStatus(epayStatus)

    if (epayStatus === EPAY_STATUS_EXCEPTION) return holdException(order, merchantOrderNo, data)

    if (outcome === 'PENDING') {
      const expired = order.expiresAt
        ? Date.now() > order.expiresAt.getTime()
        : ageMs > PAYIN_EXPIRE_AFTER_MS
      if (expired) {
        await closeOrder(order, 'EXPIRED', {
          epayStatus,
          failureReason: order.expiresAt ? 'UNPAID_USDT_WINDOW' : 'UNPAID_24H',
        })
        return 'EXPIRED'
      }
      await touchOrder(order, epayStatus)
      return 'PENDING'
    }

    if (outcome === 'FAILED') {
      await closeOrder(order, 'FAILED', { epayStatus, failureReason: `EPAY_STATUS_${epayStatus}` })
      log.info({ merchantOrderNo, source, epayStatus }, 'epay pay-in failed')
      return 'FAILED'
    }

    const check = checkPaidMatchesOrder(order, merchantOrderNo, data)
    if (!check.ok) {
      const held = await closeOrder(order, 'REVIEW', { epayStatus, failureReason: check.reason })
      if (held) alertReview(order, merchantOrderNo, check.reason)
      log.error(
        {
          merchantOrderNo,
          source,
          reason: check.reason,
          expected: order.expectedAmount.toFixed(2),
          expectedCurrency: order.expectedCurrency,
        },
        'epay pay-in PAID but does not match the order: held for review, NOT credited',
      )
      return 'REVIEW'
    }

    const credited = await creditVerified(order, check.paid, data)
    if (credited) {
      log.info({ merchantOrderNo, source, kind }, 'epay pay-in credited')
      return 'CREDITED'
    }
    return 'ALREADY_FINAL'
  },

  /**
   * Re-check PENDING pay-ins that the callback has not settled. Run by the epay-reconcile
   * repeat job. Sequential and capped: Epay is a third party, not a bulk API.
   */
  async reconcilePending(
    opts: { minAgeMs?: number; requeryAfterMs?: number; limit?: number } = {},
  ) {
    if (!isEpayConfigured()) return { checked: 0, results: {} as Record<string, number> }
    const minAgeMs = opts.minAgeMs ?? 60_000
    const requeryAfterMs = opts.requeryAfterMs ?? PAYIN_REQUERY_YOUNG_MS
    // Per table per run (every 2 min), 8 in parallel: 200 keeps every young order on its 2-min
    // cadence up to ~200 concurrent unpaid orders, far under Epay's 2,000 requests/min.
    const limit = opts.limit ?? 200
    const now = Date.now()
    const youngSince = new Date(now - PAYIN_YOUNG_ORDER_MS)
    // Backoff: an unpaid order is re-queried every 2 min during its first hour (most payments
    // land in seconds), then every 15 min until it expires (24 h). One staging order that was
    // never paid had been queried 139 times in 9 h with a flat 2-min interval.
    const where = {
      status: 'PENDING',
      merchantOrderNo: { not: null },
      createdAt: { lt: new Date(now - minAgeMs) },
      OR: [
        { lastQueriedAt: null },
        {
          createdAt: { gte: youngSince },
          lastQueriedAt: { lt: new Date(now - requeryAfterMs) },
        },
        {
          createdAt: { lt: youngSince },
          lastQueriedAt: { lt: new Date(now - PAYIN_REQUERY_OLD_MS) },
        },
      ],
    }
    const [personal, trading, decided] = await Promise.all([
      prisma.coinTopupOrder.findMany({
        where,
        select: { merchantOrderNo: true },
        orderBy: { createdAt: 'asc' },
        take: limit,
      }),
      prisma.coinTradingTopupOrder.findMany({
        where,
        select: { merchantOrderNo: true },
        orderBy: { createdAt: 'asc' },
        take: limit,
      }),
      // Held orders an admin decided to credit: waiting for Epay to report the money (status 7)
      // after the admin confirms it in the Epay client.
      prisma.coinTradingTopupOrder.findMany({
        where: {
          status: 'REVIEW',
          reviewDecision: { in: [...REVIEW_CREDIT_DECISIONS] },
          merchantOrderNo: { not: null },
          OR: [
            { lastQueriedAt: null },
            { lastQueriedAt: { lt: new Date(now - PAYIN_REQUERY_YOUNG_MS) } },
          ],
        },
        select: { merchantOrderNo: true },
        orderBy: { reviewedAt: 'asc' },
        take: limit,
      }),
    ])
    const rows = [...personal, ...trading, ...decided].filter(
      (r): r is { merchantOrderNo: string } => r.merchantOrderNo != null,
    )
    const results: Record<string, number> = {}
    // Bounded parallelism: fast enough at volume (~RECONCILE_CONCURRENCY × Epay RTT), but never
    // a burst against a third party. Orders a poll/callback is already querying are skipped.
    await mapPool(rows, RECONCILE_CONCURRENCY, async (row) => {
      if (!(await acquireEpayQueryGate(row.merchantOrderNo, PAYIN_POLL_QUERY_MIN_INTERVAL_MS))) {
        results.SKIPPED_IN_FLIGHT = (results.SKIPPED_IN_FLIGHT ?? 0) + 1
        return
      }
      try {
        const r = await epayPayinService.settlePayin(row.merchantOrderNo, 'reconcile')
        results[r] = (results[r] ?? 0) + 1
      } catch (err) {
        results.ERROR = (results.ERROR ?? 0) + 1
        log.warn(
          { merchantOrderNo: row.merchantOrderNo, err: (err as Error).message },
          'epay reconcile: settle failed (retried next run)',
        )
      }
    })
    return { checked: rows.length, results }
  },

  /**
   * Status-poll hook. NEVER blocks the poll: if this order may have been paid (PENDING) and no
   * instance queried Epay for it in the last few seconds, start one settle in the background
   * and return immediately. The buyer's next poll (~2 s later) sees the result.
   * Single-flight across all instances via a Redis gate, so polling clients can't stampede Epay.
   */
  kickRefresh(merchantOrderNo: string | null): void {
    if (!merchantOrderNo || !isEpayConfigured()) return
    void (async () => {
      if (!(await acquireEpayQueryGate(merchantOrderNo, PAYIN_POLL_QUERY_MIN_INTERVAL_MS))) return
      await epayPayinService.settlePayin(merchantOrderNo, 'poll')
    })().catch((err) => {
      log.debug({ merchantOrderNo, err: (err as Error).message }, 'epay poll refresh failed')
    })
  },
}

/** Max parallel Epay queries per reconcile run. */
export const RECONCILE_CONCURRENCY = 8

/**
 * Single-flight gate for Epay status queries on one order (Redis `SET NX PX`, shared by every
 * instance). Returns true if the caller may query now. Fails OPEN when Redis is unavailable:
 * the gate only saves Epay round-trips; exactly-once crediting is enforced in Postgres.
 */
export async function acquireEpayQueryGate(
  merchantOrderNo: string,
  ttlMs: number,
): Promise<boolean> {
  try {
    const ok = await redisClient.set(
      RedisKeys.epayQueryGate(merchantOrderNo),
      '1',
      'PX',
      ttlMs,
      'NX',
    )
    return ok === 'OK'
  } catch {
    return true
  }
}
