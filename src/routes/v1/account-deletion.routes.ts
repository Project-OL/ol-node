import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { clientIp } from '../../utils/client-ip'
import { authenticate } from '../../middlewares/auth.middleware'
import {
  accountDeletionRateLimits,
  scheduleDeletionAttempts,
} from '../../middlewares/rateLimitAuth'
import { scheduleDeletionSchema, cancelDeletionSchema } from '../../models/account-deletion.schemas'
import { accountDeletionService } from '../../services/account-deletion.service'
import { AppError } from '../../middlewares/errorHandler'

export default async function accountDeletionRoutes(app: FastifyInstance) {
  const preAuth = [authenticate]

  app.post(
    '/schedule-deletion',
    {
      preHandler: [
        preAuth,
        scheduleDeletionAttempts.guardFailures,
        accountDeletionRateLimits.scheduleDeletion,
      ].flat(),
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.userId!
      try {
        const body = scheduleDeletionSchema.safeParse(request.body)
        if (!body.success) {
          throw new AppError(
            400,
            body.error.issues[0]?.message ?? 'Validation failed',
            'INVALID_REQUEST',
            { fieldErrors: body.error.flatten().fieldErrors },
          )
        }
        const result = await accountDeletionService.scheduleDeletion(
          userId,
          { publicId: body.data.publicId, securityPassword: body.data.securityPassword },
          body.data.reason,
          clientIp(request) ?? request.ip,
        )
        return reply.status(201).send({ data: result })
      } catch (err) {
        await scheduleDeletionAttempts.recordFailure(userId)
        throw err
      }
    },
  )

  app.get(
    '/deletion-status',
    {
      preHandler: [preAuth, accountDeletionRateLimits.deletionStatus].flat(),
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.userId!
      const result = await accountDeletionService.getDeletionStatus(userId)
      return reply.status(200).send({ data: result })
    },
  )

  app.post(
    '/cancel-deletion',
    {
      preHandler: [preAuth, accountDeletionRateLimits.cancelDeletion].flat(),
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const userId = request.userId!
      const body = cancelDeletionSchema.safeParse(request.body)
      if (!body.success) {
        throw new AppError(
          400,
          body.error.issues[0]?.message ?? 'Validation failed',
          'INVALID_REQUEST',
          { fieldErrors: body.error.flatten().fieldErrors },
        )
      }
      const result = await accountDeletionService.cancelDeletion(userId, body.data.securityPassword)
      return reply.status(200).send({ data: result })
    },
  )
}
