import type { FastifyInstance } from 'fastify'
import { authenticateAdmin } from '../../middlewares/adminAuth.middleware'
import { AppError } from '../../middlewares/errorHandler'
import {
  HostInvitationAdminActionSchema,
  HostInvitationAdminListQuerySchema,
  HostInvitationConfigUpdateSchema,
  HostInvitationListQuerySchema,
  HostInvitationRangeQuerySchema,
  HostInvitationTopInvitersQuerySchema,
} from '../../models/hostInvitation.schemas'
import { hostInvitationService } from '../../services/host-invitation.service'
import { hostInvitationConfigService } from '../../services/hostInvitationConfig.service'
import { auditService } from '../../services/audit.service'
import { enqueueHostInvitationSweepNow } from '../../queues/host-invitation.queue'

const preAuth = [authenticateAdmin]

/**
 * Host Invitation Bonus admin routes (prefix /admin). Docs: docs/flow-md/host-invitation-flow.md
 *
 * GET  /admin/host-invitations/overview                    platform totals (Host Invitations page)
 * GET  /admin/host-invitations/top-inviters                inviter ranking (points / invited / ineligible)
 * GET  /admin/host-invitations                             every invitation, filters + paging
 * GET  /admin/users/:userId/host-invitations              user-detail "Invitations" tab
 * POST /admin/host-invitations/:inviteeUserId/void        stop further payouts
 * POST /admin/host-invitations/:inviteeUserId/reinstate   back to ACTIVE (overrides device rule)
 * POST /admin/host-invitations/:inviteeUserId/evaluate    evaluate + pay now
 * GET|PUT /admin/system-settings/host-invitation          on/off + live minutes per day
 */
export default async function adminHostInvitationRoutes(app: FastifyInstance) {
  app.get(
    '/host-invitations/overview',
    {
      preHandler: preAuth,
      schema: {
        tags: ['Admin', 'Rewards'],
        description:
          'Host Invitation Bonus platform totals: invitations by status, flagged by reason, points paid (all time + range), current config.',
      },
    },
    async (request, reply) => {
      const range = HostInvitationRangeQuerySchema.parse(request.query ?? {})
      return reply.send(await hostInvitationService.adminOverview(range))
    },
  )

  app.get(
    '/host-invitations/top-inviters',
    {
      preHandler: preAuth,
      schema: {
        tags: ['Admin', 'Rewards'],
        description:
          'Inviters ranked by points earned, invitees, or ineligible invitees (fraud signal), optionally in a date range.',
      },
    },
    async (request, reply) => {
      const query = HostInvitationTopInvitersQuerySchema.parse(request.query ?? {})
      return reply.send(await hostInvitationService.adminTopInviters(query))
    },
  )

  app.get(
    '/host-invitations',
    {
      preHandler: preAuth,
      schema: {
        tags: ['Admin', 'Rewards'],
        description:
          'Every Host Invitation (newest first): filter by status, reason, inviter / invitee (public id or UUID), bound date range.',
      },
    },
    async (request, reply) => {
      const query = HostInvitationAdminListQuerySchema.parse(request.query ?? {})
      return reply.send(await hostInvitationService.adminListAll(query))
    },
  )

  app.get<{ Params: { userId: string } }>(
    '/users/:userId/host-invitations',
    {
      preHandler: preAuth,
      schema: {
        tags: ['Admin', 'Users', 'Rewards'],
        description:
          'Host Invitation Bonus for one user: who invited them, and every user they invited with task progress, credited and pending points.',
      },
    },
    async (request, reply) => {
      const query = HostInvitationListQuerySchema.parse(request.query ?? {})
      return reply.send(
        await hostInvitationService.getAdminUserInvitations(request.params.userId, query),
      )
    },
  )

  app.post<{ Params: { inviteeUserId: string } }>(
    '/host-invitations/:inviteeUserId/void',
    { preHandler: preAuth },
    async (request, reply) => {
      const adminUserId = request.adminUser?.id
      if (!adminUserId) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')
      const body = HostInvitationAdminActionSchema.parse(request.body ?? {})
      const result = await hostInvitationService.adminVoid(
        request.params.inviteeUserId,
        adminUserId,
      )
      auditService.logAdminFromRequest(request, {
        actionType: 'ADMIN_HOST_INVITATION_VOIDED',
        targetUserId: request.params.inviteeUserId,
        actionDetails: { reason: body.reason },
      })
      return reply.send(result)
    },
  )

  app.post<{ Params: { inviteeUserId: string } }>(
    '/host-invitations/:inviteeUserId/reinstate',
    { preHandler: preAuth },
    async (request, reply) => {
      const adminUserId = request.adminUser?.id
      if (!adminUserId) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')
      const body = HostInvitationAdminActionSchema.parse(request.body ?? {})
      const result = await hostInvitationService.adminReinstate(
        request.params.inviteeUserId,
        adminUserId,
      )
      auditService.logAdminFromRequest(request, {
        actionType: 'ADMIN_HOST_INVITATION_REINSTATED',
        targetUserId: request.params.inviteeUserId,
        actionDetails: { reason: body.reason },
      })
      return reply.send(result)
    },
  )

  app.post<{ Params: { inviteeUserId: string } }>(
    '/host-invitations/:inviteeUserId/evaluate',
    { preHandler: preAuth },
    async (request, reply) => {
      const result = await hostInvitationService.adminEvaluateNow(request.params.inviteeUserId)
      auditService.logAdminFromRequest(request, {
        actionType: 'ADMIN_HOST_INVITATION_EVALUATED',
        targetUserId: request.params.inviteeUserId,
        actionDetails: { outcome: result.outcome },
      })
      return reply.send(result)
    },
  )

  app.get('/system-settings/host-invitation', { preHandler: preAuth }, async (_request, reply) => {
    return reply.send(await hostInvitationConfigService.getConfig())
  })

  app.put('/system-settings/host-invitation', { preHandler: preAuth }, async (request, reply) => {
    const adminUserId = request.adminUser?.id
    if (!adminUserId) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')
    const body = HostInvitationConfigUpdateSchema.parse(request.body ?? {})
    const before = await hostInvitationConfigService.getConfigFresh()
    const result = await hostInvitationConfigService.updateConfig(adminUserId, body)
    auditService.logAdminFromRequest(request, {
      actionType: 'ADMIN_SYSTEM_SETTINGS_UPDATED',
      actionDetails: {
        settingKey: 'host-invitation',
        enabled: body.enabled,
        liveDailyCapMinutes: body.liveDailyCapMinutes,
        // BigInt is not JSON: log the before/after reward table as strings.
        ...(body.taskRewards
          ? { taskRewardsBefore: before.taskRewards, taskRewardsAfter: result.taskRewards }
          : {}),
      },
    })
    // Switched on: pay any backlog now instead of waiting for the 03:00 IST sweep.
    if (!before.enabled && result.enabled) {
      await enqueueHostInvitationSweepNow().catch(() => {})
    }
    return reply.send(result)
  })
}
