/**
 * Account deletion: schedule with ONE admin-configured grace period (default 45 days), cancel
 * (login at any time before `deletionAt`, PIN, or admin), status, 30-minute reminder, and the
 * deletion job. While scheduled, `users.status = deactivating` and every user list tags the
 * account `scheduledDeletion: true` (utils/scheduled-deletion.ts).
 */

import { RedisKeys } from '../config/redis'
import { accountDeletionRepository } from '../repositories/account-deletion.repository'
import { userRepository } from '../repositories/user.repository'
import { sessionService } from './session.service'
import { securityPasswordService } from './security-password.service'
import { cacheService } from './cache.service'
import { auditService } from './audit.service'
import { meService } from './me.service'
import { accountDeletionConfigService } from './accountDeletionConfig.service'
import { accountDeletionNoticeService } from './account-deletion-notice.service'
import { platformMessagingService } from './platformMessaging.service'
import { AppError } from '../middlewares/errorHandler'
import { rootLogger } from '../utils/rootLogger'

const DELETION_STATUS_CACHE_TTL = 3600
const DAY_MS = 24 * 60 * 60 * 1000
const REMINDER_LEAD_MS = 30 * 60 * 1000

/**
 * Deletion confirmation by typing one's own ID. Any ID the user may see as theirs counts: the
 * current public ID, the default (pre-VIP) ID, or the VIP number. This is a "you really mean it"
 * check, not authentication (the request already carries the user's JWT).
 */
async function assertOwnPublicId(userId: string, typed: string): Promise<void> {
  const user = await userRepository.findById(userId)
  if (!user) throw new AppError(404, 'User not found', 'USER_NOT_FOUND')
  const own = [user.publicId, user.defaultPublicId, user.currentVipPublicId]
    .filter((v): v is bigint => v !== null && v !== undefined)
    .map((v) => v.toString())
  const normalized = typed.replace(/^0+(?=\d)/, '')
  if (!own.includes(normalized)) {
    throw new AppError(400, 'The ID does not match your account', 'PUBLIC_ID_MISMATCH')
  }
}
const log = rootLogger.child({ module: 'account-deletion' })

const LOGIN_CANCEL_SYSTEM_MESSAGE =
  'Your account deletion was cancelled because you logged in before the deletion period ended. Your account remains active.'

export const accountDeletionService = {
  async scheduleDeletion(
    userId: string,
    confirmation: { publicId?: string; securityPassword?: string },
    reason?: string,
    ipAddress?: string,
  ): Promise<{
    success: boolean
    message: string
    scheduledAt: Date
    deactivationUntil: Date
    deletionAt: Date
    daysUntilDeletion: number
    daysGracePeriod: number
    status: string
  }> {
    if (confirmation.publicId === undefined && confirmation.securityPassword === undefined) {
      throw new AppError(400, 'Enter your ID to confirm', 'INVALID_REQUEST')
    }
    if (confirmation.publicId !== undefined) {
      await assertOwnPublicId(userId, confirmation.publicId)
    }
    if (confirmation.securityPassword !== undefined) {
      await securityPasswordService.verifyCurrentPassword(userId, confirmation.securityPassword)
    }

    const existing = await accountDeletionRepository.findByUserId(userId)
    if (existing && existing.isDeleted) {
      throw new AppError(409, 'Account already deleted', 'ACCOUNT_ALREADY_DELETED')
    }
    if (existing && !existing.isCancelled) {
      throw new AppError(409, 'Deletion already scheduled', 'DELETION_ALREADY_SCHEDULED')
    }

    // One grace period: logging in at any time before `deletionAt` cancels the deletion.
    // `deactivationUntil` is kept equal to `deletionAt` for older clients that read it.
    const deletionPeriodDays = await accountDeletionConfigService.getDeletionPeriodDays()
    const gracePeriodDays = deletionPeriodDays
    const now = new Date()
    const deletionAt = new Date(now.getTime() + deletionPeriodDays * DAY_MS)
    const deactivationUntil = deletionAt

    await accountDeletionRepository.upsertSchedule({
      userId,
      scheduledAt: now,
      deactivationUntil,
      deletionAt,
      reason: reason ?? undefined,
      ipAddress: ipAddress ?? undefined,
    })

    await userRepository.update(userId, { status: 'deactivating' })
    await sessionService.revokeAllSessions(userId)
    await invalidateUserCaches(userId)

    await auditService.log({
      userId,
      actionType: 'ACCOUNT_DELETION_SCHEDULED',
      actionStatus: 'success',
      actionDetails: {
        scheduledAt: now.toISOString(),
        deactivationUntil: deactivationUntil.toISOString(),
        deletionAt: deletionAt.toISOString(),
        gracePeriodDays,
        deletionPeriodDays,
        reason: reason ?? undefined,
        ipAddress: ipAddress ?? undefined,
      },
    })

    return {
      success: true,
      message: 'Account scheduled for deletion',
      scheduledAt: now,
      deactivationUntil,
      deletionAt,
      daysUntilDeletion: deletionPeriodDays,
      daysGracePeriod: gracePeriodDays,
      status: 'deactivating',
    }
  },

  async getDeletionStatus(userId: string): Promise<{
    isScheduledForDeletion: boolean
    scheduledAt?: Date
    deactivationUntil?: Date
    deletionAt?: Date
    daysRemaining?: number
    daysUntilCancel?: number
    canReactivate?: boolean
    reason?: string
  }> {
    const cacheKey = RedisKeys.userDeletionStatus(userId)
    const cached = await cacheService.get(cacheKey)
    if (cached) {
      try {
        const parsed = JSON.parse(cached) as {
          isScheduledForDeletion: boolean
          scheduledAt?: string
          deactivationUntil?: string
          deletionAt?: string
          daysRemaining?: number
          daysUntilCancel?: number
          canReactivate?: boolean
          reason?: string
        }
        return {
          ...parsed,
          scheduledAt: parsed.scheduledAt ? new Date(parsed.scheduledAt) : undefined,
          deactivationUntil: parsed.deactivationUntil
            ? new Date(parsed.deactivationUntil)
            : undefined,
          deletionAt: parsed.deletionAt ? new Date(parsed.deletionAt) : undefined,
        }
      } catch {
        // invalid cache, fall through
      }
    }

    const deletion = await accountDeletionRepository.findByUserId(userId)
    if (!deletion || deletion.isCancelled || deletion.isDeleted) {
      return { isScheduledForDeletion: false }
    }

    const now = new Date()
    const daysRemaining = Math.max(
      0,
      Math.ceil((deletion.deletionAt.getTime() - now.getTime()) / DAY_MS),
    )
    // Single period: the account can be recovered (log in, or PIN cancel) until deletionAt.
    const daysUntilCancel = daysRemaining
    const canReactivate = deletion.deletionAt > now

    const result = {
      isScheduledForDeletion: true,
      scheduledAt: deletion.scheduledAt,
      deactivationUntil: deletion.deletionAt,
      deletionAt: deletion.deletionAt,
      daysRemaining,
      daysUntilCancel,
      canReactivate,
      reason: deletion.reason ?? undefined,
    }

    await cacheService.set(
      cacheKey,
      JSON.stringify({
        ...result,
        scheduledAt: result.scheduledAt.toISOString(),
        deactivationUntil: result.deactivationUntil.toISOString(),
        deletionAt: result.deletionAt.toISOString(),
      }),
      DELETION_STATUS_CACHE_TTL,
    )

    return result
  },

  async cancelDeletion(
    userId: string,
    securityPassword: string,
  ): Promise<{
    success: boolean
    message: string
    status: string
    cancelledAt: Date
  }> {
    await securityPasswordService.verifyCurrentPassword(userId, securityPassword)

    const deletion = await accountDeletionRepository.findByUserId(userId)
    if (!deletion || deletion.isCancelled || deletion.isDeleted) {
      throw new AppError(400, 'No deletion scheduled', 'NOT_SCHEDULED_FOR_DELETION')
    }

    const now = new Date()
    if (deletion.deletionAt <= now) {
      throw new AppError(
        400,
        'Grace period expired. Account cannot be reactivated.',
        'DELETION_WINDOW_EXPIRED',
      )
    }

    const result = await cancelScheduledDeletion(deletion.id, userId, now, 'user')
    if (!result) {
      throw new AppError(400, 'No deletion scheduled', 'NOT_SCHEDULED_FOR_DELETION')
    }
    return result
  },

  async cancelDeletionByAdmin(
    deletionId: string,
    _adminUserId: string,
  ): Promise<{
    success: boolean
    message: string
    status: string
    cancelledAt: Date
    userId: string
  }> {
    const deletion = await accountDeletionRepository.findByIdWithUser(deletionId)
    if (!deletion) {
      throw new AppError(404, 'Account deletion request not found', 'ACCOUNT_DELETION_NOT_FOUND')
    }
    if (deletion.isDeleted) {
      throw new AppError(400, 'Account already deleted', 'ACCOUNT_ALREADY_DELETED')
    }
    if (deletion.isCancelled) {
      throw new AppError(409, 'Deletion already cancelled', 'DELETION_ALREADY_CANCELLED')
    }

    const now = new Date()
    const result = await cancelScheduledDeletion(deletion.id, deletion.userId, now, 'admin')
    if (!result) {
      // Lost the race: the deletion job claimed the row, or someone cancelled it first.
      throw new AppError(409, 'Deletion already processed', 'DELETION_ALREADY_CANCELLED')
    }
    return { ...result, userId: deletion.userId }
  },

  /**
   * Called on every successful login (`createSession`: password, OTP, OAuth).
   * - Deletion scheduled and still inside the grace period: cancel it, keep the account, and send
   *   the SYSTEM inbox message. Returns true.
   * - Grace period over but the sweep has not run yet: the account is gone. Delete it now and
   *   refuse the login with ACCOUNT_DELETED, so the phone/email is free for a new signup.
   */
  async cancelIfScheduledOnLogin(userId: string): Promise<boolean> {
    // Primary: the replica may not show a schedule made seconds ago.
    const deletion = await accountDeletionRepository.findByUserIdPrimary(userId)
    if (!deletion || deletion.isCancelled || deletion.isDeleted) return false

    const now = new Date()
    if (deletion.deletionAt <= now) {
      void deleteOne(deletion.id, userId).catch((err) =>
        log.error({ err, userId, deletionId: deletion.id }, 'deletion at login failed'),
      )
      throw new AppError(403, 'Account has been permanently deleted.', 'ACCOUNT_DELETED')
    }

    const cancelled = await cancelScheduledDeletion(deletion.id, userId, now, 'login')
    if (!cancelled) return false

    try {
      await platformMessagingService.sendPlatformMessage({
        targetUserId: userId,
        type: 'SYSTEM',
        content: LOGIN_CANCEL_SYSTEM_MESSAGE,
        metadata: { category: 'system' },
        clientMessageId: `account-deletion-cancel-login:${deletion.id}`,
      })
    } catch (err) {
      log.warn({ err, userId, deletionId: deletion.id }, 'login-cancel system message failed')
    }

    return true
  },

  async runReminderJob(): Promise<{
    notifiedCount: number
    skippedCount: number
    errors: Array<{ userId: string; error: string }>
  }> {
    const now = new Date()
    const windowEnd = new Date(now.getTime() + REMINDER_LEAD_MS)
    const due = await accountDeletionRepository.findDueForReminder(now, windowEnd)
    const errors: Array<{ userId: string; error: string }> = []
    let notifiedCount = 0
    let skippedCount = 0

    for (const deletion of due) {
      try {
        const claimed = await accountDeletionRepository.claimReminder(deletion.id, now)
        if (!claimed) continue
        const result = await accountDeletionNoticeService.sendUpcomingDeletionNotice({
          userId: deletion.userId,
          deletionAt: deletion.deletionAt,
        })
        if (result.sent) {
          notifiedCount += 1
        } else {
          skippedCount += 1
        }
      } catch (err) {
        errors.push({
          userId: deletion.userId,
          error: err instanceof Error ? err.message : 'Unknown error',
        })
      }
    }

    return { notifiedCount, skippedCount, errors }
  },

  async runDeletionJob(): Promise<{
    deletedCount: number
    errors: Array<{ userId: string; error: string }>
  }> {
    const now = new Date()
    const accountsToDelete = await accountDeletionRepository.findForDeletion(now)
    const errors: Array<{ userId: string; error: string }> = []
    let deletedCount = 0

    // Bounded parallel chunks: each delete is one longer transaction, so keep a few at a time
    // to leave the DB pool room for live traffic.
    const CHUNK_SIZE = 5
    for (let i = 0; i < accountsToDelete.length; i += CHUNK_SIZE) {
      const chunk = accountsToDelete.slice(i, i + CHUNK_SIZE)
      await Promise.all(
        chunk.map(async (deletion) => {
          try {
            if ((await deleteOne(deletion.id, deletion.userId)) === 'deleted') deletedCount += 1
          } catch (err) {
            errors.push({
              userId: deletion.userId,
              error: err instanceof Error ? err.message : 'Unknown error',
            })
          }
        }),
      )
    }

    // audit_logs.user_id is a UUID column: 'system' made every one of these inserts fail (P2023,
    // ~1.8k lost rows by 2026-10-19). A job has no subject user; the actor goes in the details.
    await auditService.log({
      userId: null,
      actionType: 'ACCOUNT_DELETION_JOB_COMPLETED',
      actionStatus: errors.length === 0 ? 'success' : 'failed',
      actionDetails: {
        actor: 'system',
        dueCount: accountsToDelete.length,
        deletedCount,
        errorCount: errors.length,
        partial: errors.length > 0,
        timestamp: now.toISOString(),
      },
    })

    return { deletedCount, errors }
  },
}

/** Permanently delete one due account. 'skipped' when a login or admin cancelled it first. */
async function deleteOne(deletionId: string, userId: string): Promise<'deleted' | 'skipped'> {
  const outcome = await userRepository.deleteAccountPermanently(userId, deletionId)
  if (outcome === 'deleted') {
    await invalidateUserCaches(userId)
  }
  return outcome
}

/**
 * Cancel only if the row is still open (and, for the user and login paths, still inside the grace
 * period), so a cancel and the deletion job can never both win. Returns null when nothing changed.
 */
async function cancelScheduledDeletion(
  deletionId: string,
  userId: string,
  now: Date,
  actor: 'user' | 'admin' | 'login',
): Promise<{
  success: boolean
  message: string
  status: string
  cancelledAt: Date
} | null> {
  const claimed = await accountDeletionRepository.cancelIfOpen(deletionId, now, {
    requireBeforeDeletionAt: actor !== 'admin',
  })
  if (!claimed) return null
  await userRepository.update(userId, { status: 'active' })
  await invalidateUserCaches(userId)

  if (actor === 'user' || actor === 'login') {
    await auditService.log({
      userId,
      actionType: 'ACCOUNT_DELETION_CANCELLED',
      actionStatus: 'success',
      actionDetails: { cancelledAt: now.toISOString(), cancelledBy: actor },
    })
  }

  return {
    success: true,
    message: 'Account deletion cancelled successfully',
    status: 'active',
    cancelledAt: now,
  }
}

async function invalidateUserCaches(userId: string): Promise<void> {
  await meService.invalidateUserCaches(userId)
  await cacheService.delete(RedisKeys.userDeletionStatus(userId))
  await cacheService.delete(RedisKeys.userAuthIdentifiers(userId))
  await cacheService.delete(RedisKeys.userDevices(userId))
  await cacheService.delete(RedisKeys.userSessions(userId))
}
