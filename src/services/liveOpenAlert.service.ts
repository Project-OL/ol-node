import { prismaRead } from '../config/database'
import { env } from '../config/env'
import { RedisKeys, redisClient } from '../config/redis'
import { pushNotificationService, type PushRecipient } from './pushNotification.service'
import { buildUserDisplayName, resolveDisplayPublicId } from '../utils/user-display'
import { rootLogger } from '../utils/rootLogger'

const log = rootLogger.child({ module: 'live-open-alert' })

/** One alert per host per 30 min, however often they restart the stream. */
export const LIVE_OPEN_ALERT_COOLDOWN_SEC = 30 * 60
/** FCM multicast limit. */
const BATCH_SIZE = 500
const SENT_BATCHES_TTL_SEC = 60 * 60

/** Users whose status means the account is not usable. */
const EXCLUDED_STATUSES = ['suspended', 'banned', 'deactivating', 'deleted']

export type LiveOpenAlertResult =
  | { sent: number; failed: number; recipients: number }
  | { skipped: 'DISABLED' | 'NOT_LIVE' | 'COOLDOWN' | 'HOST_NOT_FOUND' | 'NO_RECIPIENTS' }

/**
 * Who gets "X is live now": followers of the host ∪ users who turned on the per-creator
 * "Live broadcast reminder" (broadcast_reminders.notify_on_live), minus anyone with the
 * global "Live room opening alerts" switch off, without a push token, with an unusable
 * account, or blocked either way with the host. Ordered by id so batch N is stable across
 * job retries.
 */
async function findRecipients(hostUserId: string): Promise<PushRecipient[]> {
  return prismaRead.$queryRaw<PushRecipient[]>`
    SELECT u.id::text AS "userId", u.fcm_token AS token
    FROM (
      SELECT f.follower_id AS uid FROM user_follows f WHERE f.following_id = ${hostUserId}::uuid
      UNION
      SELECT r.user_id FROM broadcast_reminders r
      WHERE r.creator_id = ${hostUserId}::uuid AND r.notify_on_live = true
    ) audience
    JOIN users u ON u.id = audience.uid
    LEFT JOIN user_settings s ON s.user_id = u.id
    WHERE u.id <> ${hostUserId}::uuid
      AND u.fcm_token IS NOT NULL
      AND u.status <> ALL(${EXCLUDED_STATUSES}::text[])
      AND COALESCE(s.live_open_alert, true)
      AND NOT EXISTS (
        SELECT 1 FROM block_lists b
        WHERE (b.blocker_id = u.id AND b.blocked_id = ${hostUserId}::uuid)
           OR (b.blocker_id = ${hostUserId}::uuid AND b.blocked_id = u.id)
      )
    ORDER BY u.id
  `
}

export const liveOpenAlertService = {
  /**
   * Runs ~30 s after go-live (see `enqueueLiveOpenAlert`). Safe to retry: the cooldown claim
   * belongs to this streamId, and batches already sent are recorded in Redis and skipped.
   */
  async run(hostUserId: string, streamId: string): Promise<LiveOpenAlertResult> {
    const result = await this.runOnce(hostUserId, streamId)
    if ('skipped' in result) {
      log.info({ hostUserId, streamId, skipped: result.skipped }, 'live open alert skipped')
    }
    return result
  },

  async runOnce(hostUserId: string, streamId: string): Promise<LiveOpenAlertResult> {
    // Global switch (also checked by the webhook): a job queued before it was turned off sends nothing.
    if (!env.LIVE_OPEN_ALERTS_ENABLED) return { skipped: 'DISABLED' }
    // Still live on this stream? (Live-server's marker; a failed go-live has deleted it by now.)
    const activeStreamId = await redisClient.get(RedisKeys.userActiveStream(hostUserId))
    if (activeStreamId !== streamId) return { skipped: 'NOT_LIVE' }

    const cooldownKey = RedisKeys.liveOpenAlertCooldown(hostUserId)
    const claimed = await redisClient.set(
      cooldownKey,
      streamId,
      'EX',
      LIVE_OPEN_ALERT_COOLDOWN_SEC,
      'NX',
    )
    if (claimed !== 'OK' && (await redisClient.get(cooldownKey)) !== streamId) {
      return { skipped: 'COOLDOWN' }
    }

    const host = await prismaRead.user.findUnique({
      where: { id: hostUserId },
      select: {
        username: true,
        firstName: true,
        lastName: true,
        publicId: true,
        defaultPublicId: true,
        currentVipPublicId: true,
      },
    })
    if (!host) return { skipped: 'HOST_NOT_FOUND' }

    const recipients = await findRecipients(hostUserId)
    if (recipients.length === 0) return { skipped: 'NO_RECIPIENTS' }

    const hostName = buildUserDisplayName(host)
    const payload = {
      title: `${hostName} is live now`,
      body: 'Tap to join the live room',
      data: {
        type: 'LIVE_OPEN',
        streamId,
        hostUserId,
        hostPublicId: resolveDisplayPublicId(host),
      },
    }

    const sentKey = RedisKeys.liveOpenAlertSentBatches(streamId)
    const alreadySent = new Set(await redisClient.smembers(sentKey))
    let sent = 0
    let failed = 0
    for (let i = 0, batch = 0; i < recipients.length; i += BATCH_SIZE, batch++) {
      if (alreadySent.has(String(batch))) continue
      const result = await pushNotificationService.sendMulticastToRecipients(
        recipients.slice(i, i + BATCH_SIZE),
        payload,
        { source: 'LIVE_OPEN', campaignId: `live-open-${streamId}` },
      )
      sent += result.successCount
      failed += result.failureCount
      await redisClient
        .multi()
        .sadd(sentKey, String(batch))
        .expire(sentKey, SENT_BATCHES_TTL_SEC)
        .exec()
    }

    log.info(
      { hostUserId, streamId, recipients: recipients.length, sent, failed },
      'live open alert sent',
    )
    return { sent, failed, recipients: recipients.length }
  },
}
