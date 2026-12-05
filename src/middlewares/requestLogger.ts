import { FastifyRequest, FastifyReply } from 'fastify'
import { env } from '../config/env'

function requestPath(url: string): string {
  const q = url.indexOf('?')
  return q === -1 ? url : url.slice(0, q)
}

export function isHealthPath(url: string): boolean {
  const path = requestPath(url)
  return path === '/health' || path.startsWith('/health/')
}

/**
 * Paths the global per-IP / per-user rate limiter skips. Besides health checks this is the
 * game-provider callbacks (`/game-webhooks/*`): BAISHUN sends every user's bets from one
 * server IP with no user token, so they all shared one anonymous IP bucket and peak minutes
 * (~350 calls/min, 2026-12-04) were rejected with 429. Those routes are already protected by
 * the provider signature, a 15 s timestamp window and a one-time nonce.
 */
export function isRateLimitExemptPath(url: string): boolean {
  if (isHealthPath(url)) return true
  return requestPath(url).startsWith(`/api/${env.API_VERSION}/game-webhooks/`)
}

export async function requestIdHook(request: FastifyRequest, _reply: FastifyReply) {
  const id = (request.headers['x-request-id'] as string | undefined) ?? request.id
  request.log = request.log.child({ requestId: id, traceId: id })
}

export async function requestLoggerHook(request: FastifyRequest, _reply: FastifyReply) {
  if (isHealthPath(request.url)) return
  if (env.REQUEST_LOG_SAMPLE_RATE < 1 && Math.random() >= env.REQUEST_LOG_SAMPLE_RATE) return
  request.log.info({ method: request.method, url: request.url }, 'incoming request')
}
