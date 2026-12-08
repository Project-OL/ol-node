import { Queue } from 'bullmq'
import { redisClient, RedisKeys } from '../config/redis'
import {
  HOST_INVITATION_DEBOUNCE_GRACE_MS,
  HOST_INVITATION_DEBOUNCE_MS,
  HOST_INVITATION_EVALUATE_JOB,
  HOST_INVITATION_QUEUE,
  HOST_INVITATION_SWEEP_JOB,
} from './host-invitation.constants'

/*
 * This module is imported by the money, face and live-stream paths, so importing it must stay
 * cheap and side-effect free: the BullMQ queue is created on first use, and the logger is only
 * loaded when a signal has to be dropped.
 */
let queue: Queue | null = null

export function getHostInvitationQueue(): Queue {
  if (!queue) queue = new Queue(HOST_INVITATION_QUEUE, { connection: redisClient })
  return queue
}

export async function closeHostInvitationQueue(): Promise<void> {
  if (!queue) return
  const q = queue
  queue = null
  await q.close()
}

export type HostInvitationSignalSource = 'points_credit' | 'stream_ended' | 'face_verified'

/**
 * Queue a debounced evaluation of `inviteeUserId`.
 *
 * The jobId carries the debounce window, so every event inside one window maps to the same id
 * and BullMQ keeps only the first (the rest are no-ops). An event that arrives while that job is
 * already running falls into the NEXT window and gets its own job, so no event is ever lost the
 * way a single fixed jobId per invitee would lose it. BullMQ forbids ':' in custom ids.
 */
export async function enqueueHostInvitationEvaluation(
  inviteeUserId: string,
  opts: { immediate?: boolean } = {},
): Promise<void> {
  const now = Date.now()
  const window = Math.floor(now / HOST_INVITATION_DEBOUNCE_MS)
  const delay = opts.immediate
    ? 0
    : (window + 1) * HOST_INVITATION_DEBOUNCE_MS - now + HOST_INVITATION_DEBOUNCE_GRACE_MS
  await getHostInvitationQueue().add(
    HOST_INVITATION_EVALUATE_JOB,
    { inviteeUserId },
    {
      jobId: opts.immediate
        ? `hinv-eval-${inviteeUserId}-now-${now}`
        : `hinv-eval-${inviteeUserId}-${window}`,
      delay,
      attempts: 5,
      backoff: { type: 'exponential', delay: 10_000 },
      removeOnComplete: true,
      removeOnFail: 500,
    },
  )
}

/** One-off sweep (e.g. right after an admin switches the feature on). */
export async function enqueueHostInvitationSweepNow(): Promise<void> {
  await getHostInvitationQueue().add(
    HOST_INVITATION_SWEEP_JOB,
    {},
    {
      jobId: `host-invitation-sweep-now-${Date.now()}`,
      attempts: 3,
      backoff: { type: 'exponential', delay: 60_000 },
      removeOnComplete: 30,
      removeOnFail: 30,
    },
  )
}

/**
 * Hot-path hook, called AFTER a commit that may move an invited host's progress (points credit,
 * stream end, face verified). Costs one Redis SISMEMBER for everyone; queues a job only for
 * invitees with unfinished tasks. Never throws and never blocks the caller: any failure is
 * logged and left to the daily sweep.
 */
export function signalHostInvitationActivity(
  userId: string | null | undefined,
  source: HostInvitationSignalSource,
): void {
  if (!userId) return
  void (async () => {
    try {
      const member = await redisClient.sismember(RedisKeys.hostInvitationPending(), userId)
      if (member !== 1) return
      await enqueueHostInvitationEvaluation(userId)
    } catch (err) {
      try {
        const { rootLogger } = await import('../utils/rootLogger')
        rootLogger.warn(
          { err, userId, source, module: 'host-invitation-queue' },
          'host invitation signal dropped (daily sweep will catch up)',
        )
      } catch {
        /* logging must never surface */
      }
    }
  })()
}

/** Awaited variant for the internal API: throws on a Redis failure so the caller can retry. */
export async function queueHostInvitationIfPending(userId: string): Promise<boolean> {
  const member = await redisClient.sismember(RedisKeys.hostInvitationPending(), userId)
  if (member !== 1) return false
  await enqueueHostInvitationEvaluation(userId)
  return true
}

export async function markHostInvitationPending(inviteeUserId: string): Promise<void> {
  await redisClient.sadd(RedisKeys.hostInvitationPending(), inviteeUserId)
}

export async function clearHostInvitationPending(inviteeUserId: string): Promise<void> {
  await redisClient.srem(RedisKeys.hostInvitationPending(), inviteeUserId)
}
