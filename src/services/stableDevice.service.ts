/**
 * Stable device id: a per-PHONE id the app sends in the `X-Stable-Device-Id` header on every
 * request (Android `Settings.Secure.ANDROID_ID`, iOS a UUID kept in the Keychain). Unlike the
 * body `deviceId` (a UUID the app keeps in its own storage, regenerated after a reinstall or
 * "clear data"), it survives a reinstall, so device rules (Host Invitation same-device / one
 * account per phone) cannot be beaten by reinstalling the app.
 *
 * Recorded per user in `user_stable_devices` from `authenticate` (every logged-in request), so
 * every login method is covered. Hot path cost: nothing awaited; an in-process set and a Redis
 * SET NX (24 h) keep it to about one DB upsert per user + phone per day.
 */
import type { FastifyRequest } from 'fastify'
import { prisma } from '../config/database'
import { redisClient, RedisKeys } from '../config/redis'
import { rootLogger } from '../utils/rootLogger'

const log = rootLogger.child({ module: 'stable-device' })

export const STABLE_DEVICE_HEADER = 'x-stable-device-id'
const SEEN_TTL_SECONDS = 86_400
const LOCAL_CAP = 20_000
const ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/

/** Header value → id, or null when absent / malformed (never throws). */
export function parseStableDeviceId(raw: unknown): string | null {
  const v = Array.isArray(raw) ? raw[0] : raw
  if (typeof v !== 'string') return null
  const id = v.trim()
  return ID_PATTERN.test(id) ? id : null
}

export function stableDeviceIdFromHeaders(
  headers: Record<string, string | string[] | undefined> | undefined,
): string | null {
  return parseStableDeviceId(headers?.[STABLE_DEVICE_HEADER])
}

/** Recently recorded user|id pairs in this process (cleared when it grows past LOCAL_CAP). */
const recent = new Set<string>()

export const stableDeviceService = {
  /** Upsert now (awaited): used at signup, where the binding rules read it right after. */
  async record(userId: string, stableDeviceId: string): Promise<void> {
    await prisma.userStableDevice.upsert({
      where: { userId_stableDeviceId: { userId, stableDeviceId } },
      create: { userId, stableDeviceId },
      update: { lastSeenAt: new Date() },
    })
  },

  /** Fire-and-forget from `authenticate`: never throws, never delays the request. */
  recordFromRequest(request: FastifyRequest, userId: string): void {
    const id = stableDeviceIdFromHeaders(request.headers)
    if (!id) return
    const key = `${userId}|${id}`
    if (recent.has(key)) return
    if (recent.size >= LOCAL_CAP) recent.clear()
    recent.add(key)
    void (async () => {
      try {
        const first = await redisClient.set(
          RedisKeys.stableDeviceSeen(userId, id),
          '1',
          'EX',
          SEEN_TTL_SECONDS,
          'NX',
        )
        if (first !== 'OK') return
        await stableDeviceService.record(userId, id)
      } catch (err) {
        // Let the next request retry instead of waiting for the marker to expire.
        recent.delete(key)
        await redisClient.del(RedisKeys.stableDeviceSeen(userId, id)).catch(() => {})
        log.warn({ err, userId }, 'stable device record failed')
      }
    })()
  },
}
