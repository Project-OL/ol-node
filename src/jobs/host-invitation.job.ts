import type { Job } from 'bullmq'
import { redisClient, RedisKeys } from '../config/redis'
import {
  HOST_INVITATION_EVALUATE_JOB,
  HOST_INVITATION_SWEEP_BATCH,
  HOST_INVITATION_SWEEP_JOB,
} from '../queues/host-invitation.constants'
import { enqueueHostInvitationEvaluation } from '../queues/host-invitation.queue'
import { hostInvitationRepository } from '../repositories/hostInvitation.repository'
import { hostInvitationConfigService } from '../services/hostInvitationConfig.service'
import { hostInvitationEvaluatorService } from '../services/host-invitation-evaluator.service'
import { rootLogger } from '../utils/rootLogger'

const log = rootLogger.child({ module: 'host-invitation-job' })

/**
 * Daily safety net: re-adds every ACTIVE invitee to the pending set (rebuilds it after a Redis
 * loss) and queues one evaluation each, so an event lost between a commit and its enqueue (a
 * crash in that instant) is paid at the latest a day later. Evaluations are idempotent.
 */
export async function runHostInvitationSweep(): Promise<{ active: number; queued: number }> {
  const { enabled } = await hostInvitationConfigService.getConfigFresh()
  let afterId: string | null = null
  let active = 0
  let queued = 0
  for (;;) {
    const ids = await hostInvitationRepository.listActiveInviteeIds(
      afterId,
      HOST_INVITATION_SWEEP_BATCH,
    )
    if (ids.length === 0) break
    await redisClient.sadd(RedisKeys.hostInvitationPending(), ...ids)
    active += ids.length
    if (enabled) {
      for (const id of ids) {
        await enqueueHostInvitationEvaluation(id)
        queued++
      }
    }
    afterId = ids[ids.length - 1]!
    if (ids.length < HOST_INVITATION_SWEEP_BATCH) break
  }
  log.info({ active, queued, enabled }, 'host invitation sweep done')
  return { active, queued }
}

export async function processHostInvitationJob(job: Job<{ inviteeUserId?: string }>) {
  if (job.name === HOST_INVITATION_EVALUATE_JOB) {
    const id = job.data?.inviteeUserId
    if (!id) return
    return hostInvitationEvaluatorService.evaluate(id)
  }
  if (job.name === HOST_INVITATION_SWEEP_JOB) {
    return runHostInvitationSweep()
  }
  return undefined
}
