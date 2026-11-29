import { Prisma } from '@prisma/client'
import { prisma } from '../config/database'
import { AppError } from '../middlewares/errorHandler'
import { rootLogger } from '../utils/rootLogger'
import { auditService } from './audit.service'

const log = rootLogger.child({ module: 'payment-review' })

export type ReviewDecision = 'CREDIT_PAID' | 'CREDIT_ORDER' | 'REJECT' | 'CREDIT_MANUAL'

/** Overpayments can credit more than the order, but never more than this multiple of it. */
const MAX_CREDIT_MULTIPLE = 2

/** Trading coins for `paidUsd` at the order's own rate (rounded down). */
export function unitsForPaid(
  orderUnits: bigint,
  orderUsd: Prisma.Decimal,
  paidUsd: Prisma.Decimal,
): bigint {
  if (orderUsd.lte(0) || paidUsd.lte(0)) return 0n
  const u = new Prisma.Decimal(orderUnits.toString()).mul(paidUsd).div(orderUsd).floor()
  return BigInt(u.toFixed(0))
}

/**
 * Admin decision on a held agent trading top-up (Payments → Needs attention).
 *  - REVIEW (amount mismatch / Epay "exception"):
 *      CREDIT_PAID  → trading coins for what was actually paid, at the order's rate
 *      CREDIT_ORDER → the order's coins (e.g. a small overpayment)
 *      REJECT       → order FAILED; the admin does NOT confirm it in Epay (Epay returns it)
 *    Credit decisions are stored, then credited once Epay reports status 7 (right away when it
 *    already does; otherwise after the admin confirms it in the Epay client — the callback or
 *    the reconcile job credits it). Exactly once: conditional REVIEW → COMPLETED claim.
 *  - FAILED / EXPIRED (paid after we closed it, adjusted by Epay's account manager by hand —
 *    no callback comes for such an adjustment):
 *      CREDIT_MANUAL → credited NOW for `paidUsd`; SUPER_ADMIN only, note required.
 */
export const paymentReviewService = {
  async decideTradingTopup(params: {
    orderId: string
    decision: ReviewDecision
    paidUsd?: string
    note?: string
    adminUserId: string
    adminRole: string
  }) {
    const order = await prisma.coinTradingTopupOrder.findUnique({ where: { id: params.orderId } })
    if (!order || !order.merchantOrderNo) {
      throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND')
    }
    const paid = params.paidUsd != null ? new Prisma.Decimal(params.paidUsd) : null
    const note = params.note?.trim() || null

    if (params.decision === 'CREDIT_MANUAL') {
      if (params.adminRole !== 'SUPER_ADMIN') {
        throw new AppError(403, 'Only a super admin can credit manually', 'FORBIDDEN')
      }
      if (order.status !== 'FAILED' && order.status !== 'EXPIRED') {
        throw new AppError(
          400,
          'Manual credit is only for closed (failed / expired) orders',
          'INVALID_STATE',
        )
      }
      if (!paid || paid.lte(0)) throw new AppError(400, 'paidUsd is required', 'PAID_USD_REQUIRED')
      if (!note) throw new AppError(400, 'A note is required', 'NOTE_REQUIRED')
      const units = unitsForPaid(order.tradingCoinsAwarded, order.amountUsd, paid)
      assertCap(units, order.tradingCoinsAwarded)
      await prisma.coinTradingTopupOrder.updateMany({
        where: { id: order.id, status: { in: ['FAILED', 'EXPIRED'] } },
        data: {
          reviewDecision: 'CREDIT_MANUAL',
          reviewCreditUnits: units,
          reviewPaidUsd: paid,
          reviewNote: note,
          reviewedByAdminId: params.adminUserId,
          reviewedAt: new Date(),
        },
      })
      const { coinTradingService } = await import('./coinTrading.service')
      const credited = await coinTradingService.creditPaidTopup(
        order.id,
        {
          epayOrderNo: order.epayRef,
          epayStatus: 'MANUAL',
          paidAmount: paid,
          paidCurrency: order.currency,
        },
        { units, fromStatuses: ['FAILED', 'EXPIRED'] },
      )
      if (!credited) throw new AppError(409, 'Order was already settled', 'ALREADY_SETTLED')
      audit(params, order.id, { units: units.toString(), paidUsd: paid.toFixed(2) })
      return {
        orderId: order.id,
        decision: 'CREDIT_MANUAL' as const,
        status: 'COMPLETED',
        units: units.toString(),
      }
    }

    if (order.status !== 'REVIEW') {
      throw new AppError(400, 'Only orders held for review can be decided', 'INVALID_STATE')
    }

    if (params.decision === 'REJECT') {
      const res = await prisma.coinTradingTopupOrder.updateMany({
        where: { id: order.id, status: 'REVIEW' },
        data: {
          status: 'FAILED',
          failureReason: 'ADMIN_REJECTED',
          reviewDecision: 'REJECT',
          reviewNote: note,
          reviewedByAdminId: params.adminUserId,
          reviewedAt: new Date(),
        },
      })
      if (res.count === 0) throw new AppError(409, 'Order changed; reload', 'ALREADY_SETTLED')
      audit(params, order.id, {})
      return { orderId: order.id, decision: 'REJECT' as const, status: 'FAILED', units: '0' }
    }

    let units: bigint
    let paidUsd: Prisma.Decimal
    if (params.decision === 'CREDIT_ORDER') {
      units = order.tradingCoinsAwarded
      paidUsd = paid ?? order.paidAmount ?? order.amountUsd
    } else {
      const p = paid ?? order.paidAmount
      if (!p || p.lte(0)) {
        throw new AppError(
          400,
          'paidUsd is required (what was actually received)',
          'PAID_USD_REQUIRED',
        )
      }
      paidUsd = p
      units = unitsForPaid(order.tradingCoinsAwarded, order.amountUsd, p)
    }
    assertCap(units, order.tradingCoinsAwarded)
    if (units <= 0n) throw new AppError(400, 'Nothing to credit', 'NOTHING_TO_CREDIT')

    const res = await prisma.coinTradingTopupOrder.updateMany({
      where: { id: order.id, status: 'REVIEW' },
      data: {
        reviewDecision: params.decision,
        reviewCreditUnits: units,
        reviewPaidUsd: paidUsd.toDecimalPlaces(2),
        reviewNote: note,
        reviewedByAdminId: params.adminUserId,
        reviewedAt: new Date(),
      },
    })
    if (res.count === 0) throw new AppError(409, 'Order changed; reload', 'ALREADY_SETTLED')
    audit(params, order.id, { units: units.toString(), paidUsd: paidUsd.toFixed(2) })

    // Credits now if Epay already reports the money as received; otherwise the callback after
    // the admin's confirm in the Epay client (or the reconcile job) credits it.
    const { epayPayinService } = await import('./epay-payin.service')
    let result: string = 'REVIEW'
    try {
      result = await epayPayinService.settlePayin(order.merchantOrderNo, 'reconcile')
    } catch (err) {
      log.warn({ orderId: order.id, err: (err as Error).message }, 'review: settle deferred')
    }
    return {
      orderId: order.id,
      decision: params.decision,
      status: result === 'CREDITED' ? 'COMPLETED' : 'REVIEW',
      units: units.toString(),
      /** True until Epay reports the money (confirm it in the Epay client). */
      waitingForEpay: result !== 'CREDITED',
    }
  },
}

function assertCap(units: bigint, orderUnits: bigint) {
  if (units > orderUnits * BigInt(MAX_CREDIT_MULTIPLE)) {
    throw new AppError(
      400,
      `Credit is more than ${MAX_CREDIT_MULTIPLE}x the order; check the paid amount`,
      'CREDIT_TOO_LARGE',
    )
  }
}

function audit(
  params: { adminUserId: string; decision: ReviewDecision; note?: string },
  orderId: string,
  extra: Record<string, unknown>,
) {
  auditService.logAdmin({
    adminUserId: params.adminUserId,
    actionType: 'ADMIN_PAYMENT_REVIEW_DECISION',
    actionStatus: 'success',
    actionDetails: { orderId, decision: params.decision, note: params.note ?? null, ...extra },
  })
}
