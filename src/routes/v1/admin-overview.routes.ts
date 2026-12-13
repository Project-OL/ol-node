import type { FastifyInstance } from 'fastify'
import { authenticateAdmin, requireAdminRole } from '../../middlewares/adminAuth.middleware'
import { adminOverviewService } from '../../services/admin-overview.service'

/**
 * GET /v1/admin/overview — Home page: one summary of every admin tab (live, users, face,
 * agency, payroll, gifts, finance, payments, support, moderation, deletions, OTP, push,
 * host invitations, infra). SUPER_ADMIN. Cached 60 s; `?refresh=1` bypasses the cache.
 * Each section is `{ ...numbers }` or `{ error }` (one failing source never blanks the page).
 */
export default async function adminOverviewRoutes(app: FastifyInstance) {
  const preHandler = [authenticateAdmin, requireAdminRole('SUPER_ADMIN')]

  app.get('/overview', { preHandler }, async (request, reply) => {
    const q = (request.query ?? {}) as { refresh?: string }
    const forceRefresh = q.refresh === '1' || q.refresh === 'true'
    return reply.send(await adminOverviewService.get({ forceRefresh }))
  })
}
