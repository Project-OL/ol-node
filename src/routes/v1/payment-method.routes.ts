import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { authenticate } from '../../middlewares/auth.middleware'
import { AppError } from '../../middlewares/errorHandler'
import { userPaymentMethodService } from '../../services/userPaymentMethod.service'
import { rateLimitPmBind } from '../../middlewares/rateLimitAuth'
import { BindEpaySchema, BindBankSchema, BindUsdtSchema } from '../../models/paymentMethod.schemas'
import { parseRequest } from '../../utils/zod-request'

export async function paymentMethodRoutes(app: FastifyInstance) {
  app.get(
    '/',
    { preHandler: [authenticate] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const rows = await userPaymentMethodService.getMyMethods(request.userId!)
      return reply.send(rows)
    },
  )

  app.post(
    '/epay',
    { preHandler: [authenticate, rateLimitPmBind] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const body = parseRequest(BindEpaySchema, request.body ?? {})
      const pwd = (request.headers['x-security-password'] as string | undefined)?.trim() ?? ''
      if (!pwd) {
        throw new AppError(400, 'X-Security-Password header required', 'SECURITY_PASSWORD_REQUIRED')
      }
      await userPaymentMethodService.bindEpay(request.userId!, body, pwd)
      return reply.send({ ok: true })
    },
  )

  app.post(
    '/bank',
    { preHandler: [authenticate, rateLimitPmBind] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const body = parseRequest(BindBankSchema, request.body ?? {})
      const pwd = (request.headers['x-security-password'] as string | undefined)?.trim() ?? ''
      if (!pwd) {
        throw new AppError(400, 'X-Security-Password header required', 'SECURITY_PASSWORD_REQUIRED')
      }
      await userPaymentMethodService.bindBank(request.userId!, body, pwd)
      return reply.send({ ok: true })
    },
  )

  /** USDT withdrawal wallet (agents). Body `{ network, address }`; needs X-Security-Password. */
  app.post(
    '/usdt',
    { preHandler: [authenticate, rateLimitPmBind] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const body = parseRequest(BindUsdtSchema, request.body ?? {})
      const pwd = (request.headers['x-security-password'] as string | undefined)?.trim() ?? ''
      if (!pwd) {
        throw new AppError(400, 'X-Security-Password header required', 'SECURITY_PASSWORD_REQUIRED')
      }
      await userPaymentMethodService.bindUsdt(request.userId!, body, pwd)
      return reply.send({ ok: true })
    },
  )

  app.delete<{ Params: { methodType: string } }>(
    '/:methodType',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const mt = request.params.methodType.toUpperCase()
      if (mt !== 'EPAY' && mt !== 'BANK' && mt !== 'USDT') {
        throw new AppError(400, 'Invalid method type', 'INVALID_REQUEST')
      }
      await userPaymentMethodService.unbind(request.userId!, mt as 'EPAY' | 'BANK' | 'USDT')
      return reply.send({ ok: true })
    },
  )
}
