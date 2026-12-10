import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { authenticate } from '../../middlewares/auth.middleware'
import { AppError } from '../../middlewares/errorHandler'
import {
  HostInvitationListQuerySchema,
  InviteCodeSchema,
} from '../../models/hostInvitation.schemas'
import { hostInvitationService } from '../../services/host-invitation.service'
import { appDownloadConfigService } from '../../services/appDownloadConfig.service'
import { renderInviteLandingPage } from '../../utils/inviteLandingPage'
import { INVITE_BG_FILE, INVITE_BG_WEBP } from '../../utils/inviteLandingBg'

const preAuth = [authenticate]

/** `https://<host>/api/v1/invitation/open` for the share link, from the request that asked. */
function shareLinkBase(request: FastifyRequest): string | null {
  const host = (request.headers['x-forwarded-host'] as string | undefined) ?? request.headers.host
  if (!host) return null
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)
  const path = (request.url.split('?')[0] ?? '').replace(/\/me\/?$/, '/open')
  return `${local ? 'http' : 'https'}://${host}${path}`
}

/**
 * Host Invitation Bonus (prefix /invitation). Docs: docs/flow-md/host-invitation-flow.md
 *
 * GET /invitation/me            my invite code, share link, totals, task table
 * GET /invitation/tasks         the 10 tasks with the current (admin-set) rewards
 * GET /invitation/invitees      people I invited, with per-task progress
 * GET /invitation/code/:code    who a code belongs to (signup screen check)
 * GET /invitation/open/:code    PUBLIC share link: landing page (copies OFFOO-INVITE:<code>, opens the store)
 * GET /invitation/assets/invite-bg-v1.webp   PUBLIC landing page background (immutable cache)
 */
export default async function invitationRoutes(app: FastifyInstance) {
  app.get(
    '/me',
    {
      preHandler: preAuth,
      schema: { tags: ['Invitation'], description: 'My invite code, share link, totals, tasks' },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      return reply.send(
        await hostInvitationService.getMine(request.userId!, shareLinkBase(request)),
      )
    },
  )

  app.get(
    '/tasks',
    {
      preHandler: preAuth,
      schema: { tags: ['Invitation'], description: 'Task list with the current rewards' },
    },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      return reply.send(await hostInvitationService.getTasks())
    },
  )

  app.get(
    '/invitees',
    {
      preHandler: preAuth,
      schema: { tags: ['Invitation'], description: 'Users I invited, with task progress' },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const query = HostInvitationListQuerySchema.parse(request.query ?? {})
      return reply.send(await hostInvitationService.listMyInvitees(request.userId!, query))
    },
  )

  app.get<{ Params: { code: string } }>(
    '/code/:code',
    {
      preHandler: preAuth,
      schema: { tags: ['Invitation'], description: 'Check an invite code before signup completes' },
    },
    async (request, reply) => {
      return reply.send(
        await hostInvitationService.lookupCode(request.params.code, request.userId!),
      )
    },
  )

  app.get<{ Params: { code: string }; Querystring: { direct?: string } }>(
    '/open/:code',
    {
      schema: {
        tags: ['Invitation'],
        description:
          'Public share link: landing page that copies the invite code, then opens the store (?direct=1: plain 302)',
      },
    },
    async (request, reply) => {
      const parsed = InviteCodeSchema.safeParse(request.params.code)
      if (!parsed.success) throw new AppError(400, 'Invalid invite code', 'INVALID_INVITE_CODE')
      const code = parsed.data
      const { ios, playStore, android } = await appDownloadConfigService.getPublicConfig()
      const ua = String(request.headers['user-agent'] ?? '')
      const isIos = /iPhone|iPad|iPod/i.test(ua)
      const isAndroid = /Android/i.test(ua)

      // Android Install Referrer: the app can read `invite_code=<code>` after install.
      let playWithReferrer: string | null = null
      if (playStore) {
        try {
          const url = new URL(playStore)
          url.searchParams.set('referrer', `invite_code=${code}`)
          playWithReferrer = url.toString()
        } catch {
          playWithReferrer = playStore // malformed admin-configured URL: still send them to the store
        }
      }

      if (request.query?.direct === '1') {
        const target = isIos && ios ? ios : (playWithReferrer ?? ios)
        if (!target) throw new AppError(404, 'No store link configured', 'APP_LINK_NOT_AVAILABLE')
        return reply.header('Cache-Control', 'no-store').redirect(target, 302)
      }

      // Same mount point as this route (/api/v1/invitation in prod, /invitation in tests).
      const bgUrl = `${(request.url.split('?')[0] ?? '').replace(/\/open\/[^/]*\/?$/, '')}/assets/${INVITE_BG_FILE}`
      const openBase = shareLinkBase(request)
      const ogImageUrl = openBase
        ? `${openBase.replace(/\/open\/[^/]*\/?$/, '')}/assets/${INVITE_BG_FILE}`
        : null
      const page = renderInviteLandingPage(
        code,
        { ios, playStore: playWithReferrer, apk: android?.url ?? null },
        isIos ? 'ios' : isAndroid ? 'android' : 'other',
        { bgUrl, ogImageUrl },
      )
      return reply
        .header('Cache-Control', 'no-store')
        .header('Content-Security-Policy', page.csp)
        .type('text/html; charset=utf-8')
        .send(page.html)
    },
  )

  // Landing page background (hero art). The name is versioned, so it can be cached for good.
  app.get(
    `/assets/${INVITE_BG_FILE}`,
    {
      schema: {
        tags: ['Invitation'],
        description: 'Share-link landing page background image (WebP)',
      },
    },
    async (_request, reply) => {
      return reply
        .header('Cache-Control', 'public, max-age=31536000, immutable')
        .header('Cross-Origin-Resource-Policy', 'cross-origin')
        .type('image/webp')
        .send(INVITE_BG_WEBP)
    },
  )
}
