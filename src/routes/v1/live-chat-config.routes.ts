import type { FastifyInstance } from 'fastify'
import { authenticate } from '../../middlewares/auth.middleware'
import { liveChatConfigService } from '../../services/liveChatConfig.service'

/**
 * Live-room chat prices for the app (set by admin in System Settings → Live chat).
 *
 * GET /v1/live-chat/config → { globalMessageCostCoins }
 *
 * Display only: the charge itself is read by the internal ledger inside the money transaction.
 */
export default async function liveChatConfigRoutes(app: FastifyInstance) {
  app.get('/config', { preHandler: [authenticate] }, async (_request, reply) => {
    return reply
      .header('Cache-Control', 'private, max-age=60')
      .send(await liveChatConfigService.getPublicConfig())
  })
}
