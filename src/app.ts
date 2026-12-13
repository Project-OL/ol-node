import Fastify from 'fastify'
import crypto from 'crypto'
import helmet from '@fastify/helmet'
import cors from '@fastify/cors'
import rateLimit from '@fastify/rate-limit'
import jwt from '@fastify/jwt'
import websocket from '@fastify/websocket'
import swagger from '@fastify/swagger'
import swaggerUi from '@fastify/swagger-ui'
import compress from '@fastify/compress'
import * as zlib from 'zlib'

import { env } from './config/env'
import { logger } from './config/logger'
import { redisClient } from './config/redis'
import { errorHandler } from './middlewares/errorHandler'
import { notFoundHandler } from './middlewares/notFoundHandler'
import {
  isHealthPath,
  isRateLimitExemptPath,
  requestIdHook,
  requestLoggerHook,
} from './middlewares/requestLogger'
import {
  requestTimingOnRequest,
  requestTimingOnResponse,
  requestTimingOnSend,
} from './middlewares/requestTiming.middleware'
import { trafficOnResponse } from './services/traffic.service'
import { requestMetrics } from './utils/requestMetrics'

import authRoutes from './routes/v1/auth.routes'
import securityPasswordRoutes from './routes/v1/security-password.routes'
import deviceRoutes from './routes/v1/device.routes'
import privacyRoutes from './routes/v1/privacy.routes'
import accountDeletionRoutes from './routes/v1/account-deletion.routes'
import uploadRoutes from './routes/v1/upload.routes'
import healthRoutes from './routes/v1/health.routes'
import socialRoutes from './routes/v1/social.routes'
import usersRoutes from './routes/v1/users.routes'
import settingsRoutes from './routes/v1/settings.routes'
import postRoutes from './routes/v1/post.routes'
import conversationRoutes from './routes/v1/conversation.routes'
import messageRoutes from './routes/v1/message.routes'
import blockRoutes from './routes/v1/block.routes'
import reportRoutes from './routes/v1/report.routes'
import reminderRoutes from './routes/v1/reminder.routes'
import { walletCoinsRoutes } from './routes/v1/wallet-coins.routes'
import { walletDiamondsRoutes } from './routes/v1/wallet-diamonds.routes'
import { gamesRoutes } from './routes/v1/games.routes'
import { gameWebhooksRoutes } from './routes/v1/game-webhooks.routes'
import { walletPointsRoutes } from './routes/v1/wallet-points.routes'
import { walletLevelsRoutes } from './routes/v1/wallet-levels.routes'
import callRoutes from './routes/v1/call.routes'
import giftRoutes from './routes/v1/gift.routes'
import giftGalleryRoutes from './routes/v1/gift-gallery.routes'
import fanRankingRoutes from './routes/v1/fan-ranking.routes'
import rankingRoutes from './routes/v1/ranking.routes'
import subscriptionRoutes from './routes/v1/subscription.routes'
import guardianRoutes from './routes/v1/guardian.routes'
import { registerAdminAuthRoutes } from './routes/v1/admin-auth.routes'
import otpDeliveryAdminRoutes from './routes/v1/otp-delivery-admin.routes'
import gcpInfraAdminRoutes from './routes/v1/gcp-infra-admin.routes'
import adminOverviewRoutes from './routes/v1/admin-overview.routes'
import infraCapacityAdminRoutes from './routes/v1/infra-capacity-admin.routes'
import trafficAdminRoutes from './routes/v1/traffic-admin.routes'
import superHostRoutes from './routes/v1/super-host.routes'
import { supportRoutes } from './routes/v1/support.routes'
import storeRoutes from './routes/v1/store.routes'
import storeAdminRoutes from './routes/v1/store-admin.routes'
import giftAdminRoutes from './routes/v1/gift-admin.routes'
import { richTierRoutes } from './routes/v1/rich-tier.routes'
import vipMembershipRoutes from './routes/v1/vip-membership.routes'
import rewardsRoutes from './routes/v1/rewards.routes'
import agencyRoutes from './routes/v1/agency.routes'
import agencyAdminRoutes from './routes/v1/agency-admin.routes'
import questionnaireRoutes from './routes/v1/questionnaire.routes'
import questionnaireAdminRoutes from './routes/v1/questionnaire-admin.routes'
import csaAdminRoutes from './routes/v1/csa-admin.routes'
import supportAdminRoutes from './routes/v1/support-admin.routes'
import userAdminRoutes from './routes/v1/user-admin.routes'
import platformMessageAdminRoutes from './routes/v1/platform-message-admin.routes'
import pushNotificationAdminRoutes from './routes/v1/push-notification-admin.routes'
import ledgerAuditAdminRoutes from './routes/v1/ledger-audit-admin.routes'
import paymentsAdminRoutes from './routes/v1/payments-admin.routes'
import accountDeletionAdminRoutes from './routes/v1/account-deletion-admin.routes'
import adminUserWalletRoutes from './routes/v1/admin-user-wallet.routes'
import adminTransactionsRoutes from './routes/v1/admin-transactions.routes'
import adminRewardsRoutes from './routes/v1/admin-rewards.routes'
import adminUserRewardsOverviewRoutes from './routes/v1/admin-user-rewards-overview.routes'
import adminHostInvitationRoutes from './routes/v1/admin-host-invitation.routes'
import invitationRoutes from './routes/v1/invitation.routes'
import adminCurrencyRoutes from './routes/v1/admin-currency.routes'
import adminActivityRoutes from './routes/v1/admin-activity.routes'
import adminUserModerationRoutes from './routes/v1/admin-user-moderation.routes'
import adminUserRestrictionRoutes from './routes/v1/admin-user-restriction.routes'
import adminLiveModerationRoutes from './routes/v1/admin-live-moderation.routes'
import postAdminRoutes from './routes/v1/post-admin.routes'
import faceVerificationAdminRoutes from './routes/v1/face-verification-admin.routes'
import faceVerificationRoutes from './routes/v1/face-verification.routes'
import faceRegistrationRoutes from './routes/v1/face-registration.routes'
import livePhotoRoutes from './routes/v1/live-photo.routes'
import agencyKycRoutes from './routes/v1/agency-kyc.routes'
import agencyCoinsellerRoutes from './routes/v1/agency-coinseller.routes'
import coinTradingRoutes from './routes/v1/coin-trading.routes'
import { paymentMethodRoutes } from './routes/v1/payment-method.routes'
import { withdrawalRoutes } from './routes/v1/withdrawal.routes'
import { webhooksRoutes } from './routes/v1/webhooks.routes'
import bannerRoutes from './routes/v1/banner.routes'
import bannerAdminRoutes from './routes/v1/banner-admin.routes'
import customGiftRoutes from './routes/v1/custom-gift.routes'
import appLinksRoutes from './routes/v1/app-links.routes'
import liveChatConfigRoutes from './routes/v1/live-chat-config.routes'
import customGiftAdminRoutes from './routes/v1/custom-gift-admin.routes'
import systemSettingsAdminRoutes from './routes/v1/system-settings-admin.routes'
import luckyTierAdminRoutes from './routes/v1/lucky-tier-admin.routes'
import adminViewRoutes from './routes/v1/admin-view.routes'
import adminCountryAccessRoutes from './routes/v1/admin-country-access.routes'
import adminCountryUserSearchRoutes from './routes/v1/admin-country-user-search.routes'
import superAdminNotificationRoutes from './routes/v1/super-admin-notification.routes'
import { schedulePublicIdPregen } from './queues/public-id-pregen.queue'
import { publicIdPreGenerationService } from './services/public-id-pre-generation.service'
import { rootLogger } from './utils/rootLogger'
import { registerRealtimeGateway } from './realtime/ws.gateway'
import { globalRequestTimeoutHook } from './utils/requestTimeout'
import { trustProxySetting } from './utils/client-ip'
import { rateLimitSubject } from './utils/rate-limit-subject'
import { ipFloodGuardHook } from './middlewares/rateLimitAuth'
import { isDraining } from './utils/drain'

const REQUEST_TIMEOUT_MS = 30_000

export async function buildApp() {
  const app = Fastify({
    logger,
    genReqId: () => crypto.randomUUID(),
    trustProxy: trustProxySetting(),
    // Keep idle connections longer than the Google LB's 600 s backend keepalive: with 30 s the LB
    // often had to open a fresh connection to Mumbai, which cost far-away users ~4 round trips
    // (p95 1.65 s vs 0.2 s for users near Mumbai, 2026-10-21). The socket inactivity timeout must
    // not undercut it; slow requests are still capped by globalRequestTimeoutHook.
    keepAliveTimeout: env.HTTP_KEEP_ALIVE_TIMEOUT_MS,
    connectionTimeout: Math.max(REQUEST_TIMEOUT_MS, env.HTTP_KEEP_ALIVE_TIMEOUT_MS + 10_000),
    bodyLimit: env.REQUEST_BODY_LIMIT_BYTES,
  })

  // Graceful drain (utils/drain.ts): while shutting down, retire each connection after its response.
  app.addHook('onSend', async (_request, reply, payload) => {
    if (isDraining()) reply.header('connection', 'close')
    return payload
  })

  app.setReplySerializer((payload, _statusCode) =>
    JSON.stringify(payload, (_, v) => (typeof v === 'bigint' ? v.toString() : v)),
  )

  await app.register(compress, {
    global: true,
    encodings: ['gzip', 'deflate', 'br'],
    threshold: 1024,
    // Node's brotli default is quality 11 (max) — lab/scripts/benchmark-brotli.ts
    // (see lab/reports/brotli-benchmark.md) shows quality 11 costs 100-200x more
    // CPU than quality 6 on 15-100KB+ JSON payloads (e.g. 209ms vs 1.8ms on a
    // ~120KB payload) for only a few percentage points of extra compression
    // ratio — quality 6 sits just before that cost cliff while keeping ~all of
    // the ratio benefit.
    brotliOptions: {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 6,
      },
    },
  })

  if (env.NODE_ENV !== 'production') {
    await app.register(swagger, {
      openapi: {
        openapi: '3.0.3',
        info: {
          title: 'Offoo REST API',
          version: env.API_VERSION,
          description: 'Offoo VoIP REST API',
        },
        servers: [{ url: `/api/${env.API_VERSION}`, description: 'API v1' }],
      },
    })
    await app.register(swaggerUi, {
      routePrefix: '/docs',
      uiConfig: { docExpansion: 'list' },
    })
  }

  await app.register(jwt, {
    secret: env.JWT_ACCESS_SECRET,
    sign: { algorithm: 'HS256', expiresIn: env.JWT_ACCESS_EXPIRES_IN },
  })

  if (env.WS_EMBED_IN_API) {
    await app.register(websocket)
  }

  await app.register(helmet, {
    contentSecurityPolicy: env.NODE_ENV === 'production',
  })

  const isLocalhostOrigin = (origin: string): boolean => {
    try {
      const url = new URL(origin)
      return url.hostname === 'localhost' && (url.protocol === 'http:' || url.protocol === 'https:')
    } catch {
      return false
    }
  }

  await app.register(cors, {
    origin: (origin, callback) => {
      if (!origin) {
        callback(null, true)
        return
      }
      if (env.ALLOWED_ORIGINS.includes(origin)) {
        callback(null, origin)
        return
      }
      if (env.NODE_ENV !== 'production' && isLocalhostOrigin(origin)) {
        callback(null, origin)
        return
      }
      callback(null, false)
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  })

  const labInMemoryRateLimit = env.LAB_REQUEST_METRICS || env.LAB_INMEMORY_RATE_LIMIT

  await app.register(rateLimit, {
    // SEC-18: logged-in requests get a bucket per user (carrier NAT puts many phones on one IP);
    // only requests without a valid access token share a per-IP bucket. A route's own
    // `config.rateLimit.max` still overrides this for both kinds.
    max: (_req, key) => (key.startsWith('u:') ? env.RATE_LIMIT_MAX : env.RATE_LIMIT_ANON_MAX),
    timeWindow: env.RATE_LIMIT_TIME_WINDOW,
    ...(labInMemoryRateLimit ? {} : { redis: redisClient }),
    skipOnError: labInMemoryRateLimit,
    allowList: (req) => isRateLimitExemptPath(req.url),
    // SEC-12: the IP is req.ip (honours TRUST_PROXY_HOPS), never the raw leftmost X-Forwarded-For.
    keyGenerator: (req) => rateLimitSubject(req).key,
    errorResponseBuilder: () => ({
      statusCode: 429,
      error: 'Too Many Requests',
      message: 'Rate limit exceeded. Please try again later.',
    }),
  })

  if (!labInMemoryRateLimit && env.RATE_LIMIT_IP_FLOOD_MAX > 0) {
    app.addHook('onRequest', ipFloodGuardHook(isRateLimitExemptPath))
  }
  app.addHook('onRequest', requestIdHook)
  app.addHook('onRequest', requestLoggerHook)
  app.addHook('onRequest', requestTimingOnRequest)
  app.addHook('onRequest', globalRequestTimeoutHook(isHealthPath))
  app.addHook('onSend', requestTimingOnSend)
  app.addHook('onResponse', requestTimingOnResponse)
  app.addHook('onResponse', trafficOnResponse)

  app.setErrorHandler(errorHandler)
  app.setNotFoundHandler(notFoundHandler)

  const prefix = `/api/${env.API_VERSION}`
  await app.register(healthRoutes, { prefix: '/health' })
  await app.register(authRoutes, { prefix: `${prefix}/auth` })
  await app.register(securityPasswordRoutes, { prefix: `${prefix}/security` })
  await app.register(deviceRoutes, { prefix: `${prefix}/devices` })
  await app.register(privacyRoutes, { prefix: `${prefix}/privacy` })
  await app.register(accountDeletionRoutes, { prefix: `${prefix}/account` })
  await app.register(uploadRoutes, { prefix: `${prefix}/upload` })
  await app.register(socialRoutes, { prefix: `${prefix}/social` })
  await app.register(usersRoutes, { prefix: `${prefix}/users` })
  await app.register(settingsRoutes, { prefix: `${prefix}/settings` })
  await app.register(postRoutes, { prefix: `${prefix}/posts` })
  await app.register(conversationRoutes, { prefix: `${prefix}/conversations` })
  await app.register(messageRoutes, { prefix: `${prefix}/messages` })
  await app.register(blockRoutes, { prefix: `${prefix}/blocks` })
  await app.register(reportRoutes, { prefix: `${prefix}/reports` })
  await app.register(reminderRoutes, { prefix: `${prefix}/reminders` })
  await app.register(walletCoinsRoutes, { prefix: `${prefix}/wallet/coins` })
  await app.register(walletDiamondsRoutes, { prefix: `${prefix}/wallet/diamonds` })
  await app.register(walletPointsRoutes, { prefix: `${prefix}/wallet/points` })
  await app.register(walletLevelsRoutes, { prefix: `${prefix}/wallet/levels` })
  await app.register(gamesRoutes, { prefix: `${prefix}/games` })
  // Inbound merchant-server webhooks called BY game providers (e.g. BAISHUN) — not under
  // JWT auth, gated by gameProviderWebhookAuth instead. Kept out of /webhooks (Epay/live)
  // since the envelope/signature scheme is provider-specific, not shared.
  await app.register(gameWebhooksRoutes, { prefix: `${prefix}/game-webhooks` })
  await app.register(callRoutes, { prefix: `${prefix}/call` })
  await app.register(giftRoutes, { prefix: `${prefix}/gifts` })
  await app.register(giftGalleryRoutes, { prefix: `${prefix}/gift-gallery` })
  await app.register(fanRankingRoutes, { prefix: `${prefix}/fan-ranking` })
  await app.register(rankingRoutes, { prefix: `${prefix}/rankings` })
  await app.register(subscriptionRoutes, { prefix: `${prefix}/subscriptions` })
  await app.register(guardianRoutes, { prefix: `${prefix}/guardian` })
  await app.register(
    async (adminApp) => {
      await registerAdminAuthRoutes(adminApp)
      await adminApp.register(otpDeliveryAdminRoutes)
      await adminApp.register(gcpInfraAdminRoutes)
      await adminApp.register(adminOverviewRoutes)
      await adminApp.register(infraCapacityAdminRoutes)
      await adminApp.register(trafficAdminRoutes)
      await adminApp.register(systemSettingsAdminRoutes)
      await adminApp.register(luckyTierAdminRoutes)
      await adminApp.register(superHostRoutes)
      await adminApp.register(storeAdminRoutes)
      await adminApp.register(giftAdminRoutes)
      await adminApp.register(adminUserWalletRoutes)
      await adminApp.register(adminTransactionsRoutes)
      await adminApp.register(adminRewardsRoutes)
      await adminApp.register(adminUserRewardsOverviewRoutes)
      await adminApp.register(adminHostInvitationRoutes)
      await adminApp.register(adminCurrencyRoutes)
      await adminApp.register(adminActivityRoutes)
      await adminApp.register(adminUserModerationRoutes)
      await adminApp.register(adminUserRestrictionRoutes)
      await adminApp.register(adminLiveModerationRoutes)
      await adminApp.register(userAdminRoutes)
      await adminApp.register(platformMessageAdminRoutes)
      await adminApp.register(pushNotificationAdminRoutes)
      await adminApp.register(ledgerAuditAdminRoutes)
      await adminApp.register(paymentsAdminRoutes)
      await adminApp.register(accountDeletionAdminRoutes)
      await adminApp.register(postAdminRoutes)
      await adminApp.register(faceVerificationAdminRoutes)
      await adminApp.register(agencyAdminRoutes, { prefix: '/agency' })
      await adminApp.register(questionnaireAdminRoutes, { prefix: '/questionnaires' })
      await adminApp.register(csaAdminRoutes, { prefix: '/support' })
      await adminApp.register(supportAdminRoutes, { prefix: '/support' })
      await adminApp.register(bannerAdminRoutes)
      await adminApp.register(customGiftAdminRoutes)
      await adminApp.register(adminViewRoutes)
      await adminApp.register(adminCountryAccessRoutes)
      await adminApp.register(adminCountryUserSearchRoutes)
      await adminApp.register(superAdminNotificationRoutes)
    },
    { prefix: `${prefix}/admin` },
  )
  await app.register(supportRoutes, { prefix: `${prefix}/support` })
  await app.register(storeRoutes, { prefix: `${prefix}/store` })
  await app.register(richTierRoutes, { prefix: `${prefix}/rich-tier` })
  await app.register(vipMembershipRoutes, { prefix: `${prefix}/vip-membership` })
  await app.register(rewardsRoutes, { prefix: `${prefix}/rewards` })
  await app.register(invitationRoutes, { prefix: `${prefix}/invitation` })
  await app.register(agencyRoutes, { prefix: `${prefix}/agency` })
  await app.register(agencyKycRoutes, { prefix: `${prefix}/agency/kyc` })
  await app.register(agencyCoinsellerRoutes, { prefix: `${prefix}/agency/coinseller` })
  await app.register(coinTradingRoutes, { prefix: `${prefix}/coin-trading` })
  await app.register(paymentMethodRoutes, { prefix: `${prefix}/payment-methods` })
  await app.register(withdrawalRoutes, { prefix: `${prefix}/withdrawal` })
  await app.register(webhooksRoutes, { prefix: `${prefix}/webhooks` })
  await app.register(questionnaireRoutes, { prefix: `${prefix}/questionnaires` })
  await app.register(faceVerificationRoutes, { prefix: `${prefix}/face-verification` })
  await app.register(faceRegistrationRoutes, { prefix: `${prefix}/face-registration` })
  await app.register(livePhotoRoutes, { prefix: `${prefix}/live-photo` })
  await app.register(bannerRoutes, { prefix: `${prefix}/banners` })
  await app.register(customGiftRoutes, { prefix: `${prefix}/custom-gifts` })
  await app.register(appLinksRoutes, { prefix: `${prefix}/app-links` })
  await app.register(liveChatConfigRoutes, { prefix: `${prefix}/live-chat` })

  if (env.WS_EMBED_IN_API) {
    app.log.warn(
      'WS gateway embedded in API process (WS_EMBED_IN_API=true) — ensure this is intentional and not double-running alongside a dedicated ws-server',
    )
    registerRealtimeGateway(app)
  }

  app.addHook('onReady', async () => {
    try {
      await schedulePublicIdPregen()
    } catch (err) {
      rootLogger.error(
        { err },
        '[pregen] failed to register hourly job; worker may still process manual jobs',
      )
    }
    try {
      await publicIdPreGenerationService.runHorizonJob()
    } catch (err) {
      rootLogger.error({ err }, '[pregen] startup horizon run failed; cron will retry')
    }
    if (env.LAB_REQUEST_METRICS) {
      const interval = setInterval(() => requestMetrics.logSummary('periodic'), 60_000)
      interval.unref()
      rootLogger.info('LAB_REQUEST_METRICS enabled — GET /health/metrics for server p50/p95/p99')
    }
  })

  return app
}
