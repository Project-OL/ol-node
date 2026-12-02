import { Queue } from 'bullmq'
import { redisClient } from '../config/redis'
import { LIVE_SESSION_JOBS, LIVE_SESSION_QUEUE } from './live-session.constants'

export const liveSessionQueue = new Queue(LIVE_SESSION_QUEUE, {
  connection: redisClient,
})

/**
 * Enqueues a delayed safety-net job for a session that just started.
 * If the session ends cleanly, the job becomes a no-op (checks DB status).
 */
export async function enqueueLiveSessionSafetyNet(
  sessionId: string,
  hostUserId: string,
  timeoutHours: number,
): Promise<void> {
  await liveSessionQueue.add(
    LIVE_SESSION_JOBS.SAFETY_NET_SESSION,
    { sessionId, hostUserId },
    {
      delay: timeoutHours * 60 * 60 * 1000,
      jobId: `safety-net-session-${sessionId}`,
      removeOnComplete: true,
      removeOnFail: 50,
    },
  )
}

/** Wait before alerting so a failed go-live (app restart, no video) never sends followers into an ended room. */
export const LIVE_OPEN_ALERT_DELAY_MS = 30_000

/**
 * Live room opening alert for a stream that just went live. Delayed; the job re-checks the
 * host is still on this stream. jobId = streamId, so a repeated webhook enqueues once.
 */
export async function enqueueLiveOpenAlert(hostUserId: string, streamId: string): Promise<void> {
  await liveSessionQueue.add(
    LIVE_SESSION_JOBS.LIVE_OPEN_ALERT,
    { hostUserId, streamId },
    {
      delay: LIVE_OPEN_ALERT_DELAY_MS,
      jobId: `live-open-alert-${streamId}`,
      removeOnComplete: 1000,
      removeOnFail: 200,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
    },
  )
}
