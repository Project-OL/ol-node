import { Prisma } from '@prisma/client'
import type { FastifyInstance } from 'fastify'
import { authenticateAdmin } from '../../middlewares/adminAuth.middleware'
import { AppError } from '../../middlewares/errorHandler'
import {
  adminPaymentRefundBodySchema,
  autoPayoutConfigPatchSchema,
  tradingReviewDecisionBodySchema,
  paymentSuspectListQuerySchema,
  paymentSuspectPatchBodySchema,
  paymentTxnListQuerySchema,
} from '../../models/payments-admin.schemas'
import { auditService } from '../../services/audit.service'
import { paymentRefundService } from '../../services/payment-refund.service'
import { paymentAttentionService } from '../../services/payment-attention.service'
import { epayAutoPayoutService } from '../../services/epay-auto-payout.service'
import { paymentReviewService } from '../../services/payment-review.service'
import { paymentSuspectsService } from '../../services/payment-suspects.service'
import { paymentTransactionsService } from '../../services/payment-transactions.service'
import { parseRequest } from '../../utils/zod-request'

/**
 * Payment transaction list (Epay / Google Play / Apple), refunds and the payment suspect list.
 * GET   /v1/admin/payments/transactions
 * GET   /v1/admin/payments/suspects
 * PATCH /v1/admin/payments/suspects/:id
 * POST  /v1/admin/payments/refunds
 * Company-wide finance: refused to country-restricted admins (adminCountryScope).
 */
export default async function paymentsAdminRoutes(app: FastifyInstance) {
  app.get(
    '/payments/transactions',
    {
      preHandler: [authenticateAdmin],
      schema: {
        tags: ['Admin', 'Payments'],
        description:
          'Purchases, refunds and payouts with Epay / Google Play / Apple, newest first. Cursor pagination (nextCursor).',
      },
    },
    async (request, reply) => {
      const q = parseRequest(paymentTxnListQuerySchema, request.query ?? {})
      return reply.send(await paymentTransactionsService.list(q))
    },
  )

  app.get(
    '/payments/attention',
    {
      preHandler: [authenticateAdmin],
      schema: {
        tags: ['Admin', 'Payments'],
        description:
          'Payments that need a person: Epay pay-ins held for REVIEW, payouts with an unknown outcome (> 10 min) and payouts refused for low merchant balance (withdrawal still unpaid).',
      },
    },
    async (_request, reply) => reply.send(await paymentAttentionService.list()),
  )

  app.post(
    '/payments/review/trading/:orderId',
    {
      preHandler: [authenticateAdmin],
      schema: {
        tags: ['Admin', 'Payments'],
        description:
          'Decide a held agent trading top-up: CREDIT_PAID / CREDIT_ORDER / REJECT (REVIEW orders; credits once Epay reports status 7), or CREDIT_MANUAL (failed/expired order Epay adjusted by hand; SUPER_ADMIN, note required).',
        params: {
          type: 'object',
          required: ['orderId'],
          properties: { orderId: { type: 'string', format: 'uuid' } },
        },
      },
    },
    async (request, reply) => {
      const admin = request.adminUser
      if (!admin?.id) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')
      const { orderId } = request.params as { orderId: string }
      const body = parseRequest(tradingReviewDecisionBodySchema, request.body ?? {})
      const result = await paymentReviewService.decideTradingTopup({
        orderId,
        ...body,
        adminUserId: admin.id,
        adminRole: admin.role,
      })
      return reply.send(result)
    },
  )

  app.get(
    '/payments/auto-payout',
    {
      preHandler: [authenticateAdmin],
      schema: {
        tags: ['Admin', 'Payments'],
        description:
          'Automatic Epay payout settings + the last run (paid, skipped with reasons, why it stopped).',
      },
    },
    async (_request, reply) => {
      const [config, lastRun] = await Promise.all([
        epayAutoPayoutService.getConfig(),
        epayAutoPayoutService.lastRun(),
      ])
      return reply.send({ config, lastRun })
    },
  )

  app.put(
    '/payments/auto-payout',
    {
      preHandler: [authenticateAdmin],
      schema: {
        tags: ['Admin', 'Payments'],
        description:
          'Update automatic Epay payout settings (partial). enabled=false stops new automatic payouts at the next run.',
      },
    },
    async (request, reply) => {
      const adminUserId = request.adminUser?.id
      if (!adminUserId) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')
      const patch = parseRequest(autoPayoutConfigPatchSchema, request.body ?? {})
      const config = await epayAutoPayoutService.updateConfig(adminUserId, patch)
      auditService.logAdmin({
        adminUserId,
        actionType: 'ADMIN_EPAY_AUTO_PAYOUT_CONFIG',
        actionStatus: 'success',
        actionDetails: patch as Record<string, unknown>,
      })
      return reply.send({ config })
    },
  )

  app.get(
    '/payments/suspects',
    {
      preHandler: [authenticateAdmin],
      schema: {
        tags: ['Admin', 'Payments'],
        description: 'Payment suspect list (phones, emails, devices, users tied to refunds).',
      },
    },
    async (request, reply) => {
      const q = parseRequest(paymentSuspectListQuerySchema, request.query ?? {})
      return reply.send(await paymentSuspectsService.list(q))
    },
  )

  app.patch(
    '/payments/suspects/:id',
    {
      preHandler: [authenticateAdmin],
      schema: {
        tags: ['Admin', 'Payments'],
        description:
          'Clear or re-activate a suspect entry. Does NOT lift the account suspension (do that on the user).',
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', format: 'uuid' } },
        },
      },
    },
    async (request, reply) => {
      const adminUserId = request.adminUser?.id
      if (!adminUserId) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')
      const { id } = request.params as { id: string }
      const body = parseRequest(paymentSuspectPatchBodySchema, request.body ?? {})
      const result = await paymentSuspectsService.setStatus({ id, ...body, adminUserId })
      auditService.logAdmin({
        adminUserId,
        actionType: 'ADMIN_PAYMENT_SUSPECT_STATUS',
        actionStatus: 'success',
        actionDetails: { id, status: body.status },
      })
      return reply.send(result)
    },
  )

  app.post(
    '/payments/refunds',
    {
      preHandler: [authenticateAdmin],
      schema: {
        tags: ['Admin', 'Payments'],
        description:
          'Apply the refund policy to a recorded purchase: take the coins back (balance may go negative), suspend + freeze the account, add the buyer to the suspect list. Idempotent per refund id.',
      },
    },
    async (request, reply) => {
      const adminUserId = request.adminUser?.id
      if (!adminUserId) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')
      const body = parseRequest(adminPaymentRefundBodySchema, request.body ?? {})
      const result = await paymentRefundService.applyRefund({
        channel: body.channel,
        purchaseExternalId: body.purchaseExternalId,
        refundExternalId: body.refundExternalId ?? null,
        refundAmount: body.refundAmount ? new Prisma.Decimal(body.refundAmount) : null,
        reason: `Admin: ${body.reason}`,
        metadata: { recordedByAdminId: adminUserId },
      })
      if (result.outcome === 'PURCHASE_NOT_FOUND') {
        throw new AppError(404, 'No recorded purchase with that id', 'PURCHASE_NOT_FOUND')
      }
      auditService.logAdmin({
        adminUserId,
        targetUserId: result.userId,
        actionType: 'ADMIN_PAYMENT_REFUND_APPLIED',
        actionStatus: 'success',
        actionDetails: { ...body, outcome: result.outcome, refundTxnId: result.refundTxnId },
      })
      return reply.code(result.outcome === 'APPLIED' ? 201 : 200).send(result)
    },
  )
}
