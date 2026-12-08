import type { FastifyInstance } from 'fastify'
import { StreamEndedSchema } from '../../models/hostInvitation.schemas'
import { queueHostInvitationIfPending } from '../../queues/host-invitation.queue'

/**
 * Host Invitation Bonus signals from Live-server, on the HMAC-verified internal listener
 * (src/internal/internal-app.ts). Docs: docs/flow-md/host-invitation-flow.md.
 *
 * POST /internal/v1/host-invitation/stream-ended  { userId, streamId? }
 *   Live-server calls this after it has written ended_at + effective_duration_seconds, so the
 *   host's live hours are re-evaluated within ~30 s. Idempotent: repeats collapse into one
 *   debounced evaluation. Non-invitees cost one Redis SISMEMBER.
 */
export async function internalHostInvitationRoutes(app: FastifyInstance) {
  app.post('/stream-ended', async (req) => {
    const body = StreamEndedSchema.parse(req.body)
    const queued = await queueHostInvitationIfPending(body.userId)
    return { ok: true, queued }
  })
}
