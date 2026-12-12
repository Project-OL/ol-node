import { describe, it, expect, vi, beforeEach } from 'vitest'
import { AppError } from '../../src/middlewares/errorHandler'

const findByUserId = vi.fn()
const findByUserIdPrimary = vi.fn()
const upsertSchedule = vi.fn()
const cancelIfOpen = vi.fn()
const findForDeletion = vi.fn()
vi.mock('../../src/repositories/account-deletion.repository', () => ({
  accountDeletionRepository: {
    findByUserId: (...args: unknown[]) => findByUserId(...args),
    findByUserIdPrimary: (...args: unknown[]) => findByUserIdPrimary(...args),
    upsertSchedule: (...args: unknown[]) => upsertSchedule(...args),
    cancelIfOpen: (...args: unknown[]) => cancelIfOpen(...args),
    findForDeletion: (...args: unknown[]) => findForDeletion(...args),
  },
}))

// The single grace period is admin-configured; pin it so the test does not hit Redis/DB.
const getDeletionPeriodDays = vi.fn()
vi.mock('../../src/services/accountDeletionConfig.service', () => ({
  accountDeletionConfigService: {
    getDeletionPeriodDays: (...args: unknown[]) => getDeletionPeriodDays(...args),
  },
}))

const sendPlatformMessage = vi.fn()
vi.mock('../../src/services/platformMessaging.service', () => ({
  platformMessagingService: {
    sendPlatformMessage: (...args: unknown[]) => sendPlatformMessage(...args),
  },
}))

const userUpdate = vi.fn()
const userFindById = vi.fn()
const deleteAccountPermanently = vi.fn()
vi.mock('../../src/repositories/user.repository', () => ({
  userRepository: {
    update: (...args: unknown[]) => userUpdate(...args),
    findById: (...args: unknown[]) => userFindById(...args),
    deleteAccountPermanently: (...args: unknown[]) => deleteAccountPermanently(...args),
  },
}))

const revokeAllSessions = vi.fn()
vi.mock('../../src/services/session.service', () => ({
  sessionService: {
    revokeAllSessions: (...args: unknown[]) => revokeAllSessions(...args),
  },
}))

const verifyCurrentPassword = vi.fn()
vi.mock('../../src/services/security-password.service', () => ({
  securityPasswordService: {
    verifyCurrentPassword: (...args: unknown[]) => verifyCurrentPassword(...args),
  },
}))

const cacheGet = vi.fn()
const cacheSet = vi.fn()
const cacheDelete = vi.fn()
vi.mock('../../src/services/cache.service', () => ({
  cacheService: {
    get: (...args: unknown[]) => cacheGet(...args),
    set: (...args: unknown[]) => cacheSet(...args),
    delete: (...args: unknown[]) => cacheDelete(...args),
  },
}))

vi.mock('../../src/config/redis', () => {
  const stubRedis = {
    on: vi.fn(),
    once: vi.fn(),
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn(),
    quit: vi.fn().mockResolvedValue('OK'),
  }
  return {
    redisClient: stubRedis,
    redisReadClient: null,
    getRedisForRead: () => stubRedis,
    RedisKeys: {
      userDeletionStatus: (userId: string) => `user:${userId}:deletion-status`,
      userAuthIdentifiers: (userId: string) => `user:${userId}:auth_identifiers`,
      userDevices: (userId: string) => `user:${userId}:devices`,
      userSessions: (userId: string) => `user:${userId}:sessions`,
      userMe: (userId: string) => `user:me:${userId}`,
      userMeAssembled: (userId: string) => `user:me:assembled:${userId}`,
      userProfile: (userId: string) => `user:profile:${userId}`,
      userUsernameLock: (userId: string) => `user:username_lock:${userId}`,
      userSearchCard: (userId: string) => `user:search:card:${userId}`,
    },
  }
})

vi.mock('../../src/services/cacheRedis.service', () => ({
  cacheRedisService: {
    del: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
    exists: vi.fn().mockResolvedValue(false),
    ttl: vi.fn().mockResolvedValue(-2),
  },
}))

const auditLog = vi.fn().mockResolvedValue(undefined)
vi.mock('../../src/services/audit.service', () => ({
  auditService: { log: (...args: unknown[]) => auditLog(...args) },
}))

const { accountDeletionService } = await import('../../src/services/account-deletion.service')

const userId = 'user-123'

beforeEach(() => {
  vi.clearAllMocks()
  verifyCurrentPassword.mockResolvedValue(undefined)
  auditLog.mockResolvedValue(undefined)
  getDeletionPeriodDays.mockResolvedValue(45)
  cancelIfOpen.mockResolvedValue(true)
  sendPlatformMessage.mockResolvedValue(undefined)
})

const DAY = 24 * 60 * 60 * 1000

describe('accountDeletionService.scheduleDeletion', () => {
  it('schedules deletion and revokes all sessions', async () => {
    findByUserId.mockResolvedValue(null)
    upsertSchedule.mockResolvedValue(undefined)

    const result = await accountDeletionService.scheduleDeletion(userId, { securityPassword: 'MyP@ssw0rd!' }, 'Privacy')

    expect(verifyCurrentPassword).toHaveBeenCalledWith(userId, 'MyP@ssw0rd!')
    expect(findByUserId).toHaveBeenCalledWith(userId)
    expect(upsertSchedule).toHaveBeenCalledWith(
      expect.objectContaining({
        userId,
        reason: 'Privacy',
        ipAddress: undefined,
      }),
    )
    expect(userUpdate).toHaveBeenCalledWith(userId, { status: 'deactivating' })
    expect(revokeAllSessions).toHaveBeenCalledWith(userId)
    expect(result.success).toBe(true)
    expect(result.status).toBe('deactivating')
    // One grace period: the PIN/login window runs right up to the deletion time.
    expect(result.daysUntilDeletion).toBe(45)
    expect(result.daysGracePeriod).toBe(45)
    expect(result.deactivationUntil.getTime()).toBe(result.deletionAt.getTime())
    expect(result.deletionAt.getTime() - result.scheduledAt.getTime()).toBe(45 * DAY)
    expect(auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        userId,
        actionType: 'ACCOUNT_DELETION_SCHEDULED',
        actionStatus: 'success',
      }),
    )
  })

  it('throws SECURITY_PASSWORD_INCORRECT when password wrong', async () => {
    verifyCurrentPassword.mockRejectedValue(new AppError(403, 'Incorrect security password', 'SECURITY_PASSWORD_INCORRECT'))

    await expect(
      accountDeletionService.scheduleDeletion(userId, { securityPassword: 'Wrong' }),
    ).rejects.toMatchObject({ code: 'SECURITY_PASSWORD_INCORRECT', statusCode: 403 })

    expect(upsertSchedule).not.toHaveBeenCalled()
  })

  describe('confirmation by typing the public ID', () => {
    const own = { publicId: 34216697n, defaultPublicId: 34216697n, currentVipPublicId: null }

    it('schedules when the typed ID is the current public ID (no PIN needed)', async () => {
      userFindById.mockResolvedValue(own)
      findByUserId.mockResolvedValue(null)

      const result = await accountDeletionService.scheduleDeletion(userId, { publicId: '34216697' })

      expect(result.success).toBe(true)
      expect(verifyCurrentPassword).not.toHaveBeenCalled()
      expect(upsertSchedule).toHaveBeenCalled()
    })

    it('accepts the VIP number and the default ID too', async () => {
      userFindById.mockResolvedValue({ publicId: 888n, defaultPublicId: 34216697n, currentVipPublicId: 888n })
      findByUserId.mockResolvedValue(null)

      await expect(accountDeletionService.scheduleDeletion(userId, { publicId: '888' })).resolves.toMatchObject({ success: true })
      await expect(accountDeletionService.scheduleDeletion(userId, { publicId: '34216697' })).resolves.toMatchObject({ success: true })
    })

    it('ignores leading zeros', async () => {
      userFindById.mockResolvedValue(own)
      findByUserId.mockResolvedValue(null)

      await expect(accountDeletionService.scheduleDeletion(userId, { publicId: '0034216697' })).resolves.toMatchObject({ success: true })
    })

    it('throws PUBLIC_ID_MISMATCH for someone else\'s ID and schedules nothing', async () => {
      userFindById.mockResolvedValue(own)

      await expect(
        accountDeletionService.scheduleDeletion(userId, { publicId: '34216698' }),
      ).rejects.toMatchObject({ code: 'PUBLIC_ID_MISMATCH', statusCode: 400 })

      expect(upsertSchedule).not.toHaveBeenCalled()
      expect(revokeAllSessions).not.toHaveBeenCalled()
    })

    it('with both ID and PIN, both must be right', async () => {
      userFindById.mockResolvedValue(own)
      verifyCurrentPassword.mockRejectedValue(new AppError(403, 'Incorrect security password', 'SECURITY_PASSWORD_INCORRECT'))

      await expect(
        accountDeletionService.scheduleDeletion(userId, { publicId: '34216697', securityPassword: 'Wrong' }),
      ).rejects.toMatchObject({ code: 'SECURITY_PASSWORD_INCORRECT' })
      expect(upsertSchedule).not.toHaveBeenCalled()
    })

    it('refuses when neither ID nor PIN is given', async () => {
      await expect(accountDeletionService.scheduleDeletion(userId, {})).rejects.toMatchObject({
        code: 'INVALID_REQUEST',
        statusCode: 400,
      })
      expect(upsertSchedule).not.toHaveBeenCalled()
    })
  })

  it('throws DELETION_ALREADY_SCHEDULED when already scheduled', async () => {
    findByUserId.mockResolvedValue({ isCancelled: false })

    await expect(
      accountDeletionService.scheduleDeletion(userId, { securityPassword: 'MyP@ssw0rd!' }),
    ).rejects.toMatchObject({ code: 'DELETION_ALREADY_SCHEDULED', statusCode: 409 })

    expect(upsertSchedule).not.toHaveBeenCalled()
  })
})

describe('accountDeletionService.getDeletionStatus', () => {
  it('returns isScheduledForDeletion false when no record', async () => {
    cacheGet.mockResolvedValue(null)
    findByUserId.mockResolvedValue(null)

    const result = await accountDeletionService.getDeletionStatus(userId)

    expect(result.isScheduledForDeletion).toBe(false)
    expect(cacheSet).not.toHaveBeenCalled()
  })

  it('returns isScheduledForDeletion false when cancelled', async () => {
    cacheGet.mockResolvedValue(null)
    findByUserId.mockResolvedValue({ isCancelled: true })

    const result = await accountDeletionService.getDeletionStatus(userId)

    expect(result.isScheduledForDeletion).toBe(false)
  })

  it('returns full status when scheduled', async () => {
    cacheGet.mockResolvedValue(null)
    const now = new Date()
    const deactivationUntil = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000)
    const deletionAt = new Date(now.getTime() + 45 * 24 * 60 * 60 * 1000)
    findByUserId.mockResolvedValue({
      isCancelled: false,
      scheduledAt: now,
      deactivationUntil,
      deletionAt,
      reason: 'Privacy',
    })

    const result = await accountDeletionService.getDeletionStatus(userId)

    expect(result.isScheduledForDeletion).toBe(true)
    expect(result.daysRemaining).toBe(45)
    expect(result.canReactivate).toBe(true)
    expect(result.reason).toBe('Privacy')
    expect(cacheSet).toHaveBeenCalled()
  })

  it('legacy row (old 30-day grace): still recoverable until deletionAt', async () => {
    cacheGet.mockResolvedValue(null)
    const now = Date.now()
    findByUserId.mockResolvedValue({
      isCancelled: false,
      scheduledAt: new Date(now - 35 * DAY),
      deactivationUntil: new Date(now - 5 * DAY),
      deletionAt: new Date(now + 10 * DAY),
    })

    const result = await accountDeletionService.getDeletionStatus(userId)

    expect(result.canReactivate).toBe(true)
    expect(result.daysUntilCancel).toBe(10)
    expect(result.deactivationUntil?.getTime()).toBe(result.deletionAt?.getTime())
  })

  it('returns cached result when cache hit', async () => {
    const cached = JSON.stringify({
      isScheduledForDeletion: true,
      scheduledAt: new Date().toISOString(),
      deactivationUntil: new Date(Date.now() + 30 * 86400000).toISOString(),
      deletionAt: new Date(Date.now() + 45 * 86400000).toISOString(),
      daysRemaining: 44,
      daysUntilCancel: 29,
      canReactivate: true,
      reason: null,
    })
    cacheGet.mockResolvedValue(cached)

    const result = await accountDeletionService.getDeletionStatus(userId)

    expect(result.isScheduledForDeletion).toBe(true)
    expect(result.daysRemaining).toBe(44)
    expect(findByUserId).not.toHaveBeenCalled()
  })
})

describe('accountDeletionService.cancelDeletion', () => {
  it('cancels deletion within grace period', async () => {
    findByUserId.mockResolvedValue({
      id: 'del-1',
      isCancelled: false,
      deletionAt: new Date(Date.now() + 30 * DAY),
    })

    const result = await accountDeletionService.cancelDeletion(userId, 'MyP@ssw0rd!')

    expect(verifyCurrentPassword).toHaveBeenCalledWith(userId, 'MyP@ssw0rd!')
    expect(cancelIfOpen).toHaveBeenCalledWith('del-1', expect.any(Date), {
      requireBeforeDeletionAt: true,
    })
    expect(userUpdate).toHaveBeenCalledWith(userId, { status: 'active' })
    expect(result.success).toBe(true)
    expect(result.status).toBe('active')
    expect(auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionType: 'ACCOUNT_DELETION_CANCELLED',
        actionStatus: 'success',
      }),
    )
  })

  it('throws NOT_SCHEDULED_FOR_DELETION when no record', async () => {
    findByUserId.mockResolvedValue(null)

    await expect(
      accountDeletionService.cancelDeletion(userId, 'MyP@ssw0rd!'),
    ).rejects.toMatchObject({ code: 'NOT_SCHEDULED_FOR_DELETION', statusCode: 400 })
  })

  it('throws NOT_SCHEDULED_FOR_DELETION when already cancelled', async () => {
    findByUserId.mockResolvedValue({ isCancelled: true })

    await expect(
      accountDeletionService.cancelDeletion(userId, 'MyP@ssw0rd!'),
    ).rejects.toMatchObject({ code: 'NOT_SCHEDULED_FOR_DELETION', statusCode: 400 })
  })

  it('throws DELETION_WINDOW_EXPIRED when grace period passed', async () => {
    findByUserId.mockResolvedValue({
      id: 'del-1',
      isCancelled: false,
      deletionAt: new Date(Date.now() - 1000),
    })

    await expect(
      accountDeletionService.cancelDeletion(userId, 'MyP@ssw0rd!'),
    ).rejects.toMatchObject({ code: 'DELETION_WINDOW_EXPIRED', statusCode: 400 })

    expect(cancelIfOpen).not.toHaveBeenCalled()
  })

  it('throws NOT_SCHEDULED_FOR_DELETION when the job claimed the row first', async () => {
    findByUserId.mockResolvedValue({
      id: 'del-1',
      isCancelled: false,
      deletionAt: new Date(Date.now() + DAY),
    })
    cancelIfOpen.mockResolvedValue(false)

    await expect(
      accountDeletionService.cancelDeletion(userId, 'MyP@ssw0rd!'),
    ).rejects.toMatchObject({ code: 'NOT_SCHEDULED_FOR_DELETION' })
    expect(userUpdate).not.toHaveBeenCalled()
  })

  it('throws SECURITY_PASSWORD_INCORRECT when password wrong', async () => {
    findByUserId.mockResolvedValue({
      id: 'del-1',
      isCancelled: false,
      deletionAt: new Date(Date.now() + DAY),
    })
    verifyCurrentPassword.mockRejectedValue(
      new AppError(403, 'Incorrect security password', 'SECURITY_PASSWORD_INCORRECT'),
    )

    await expect(
      accountDeletionService.cancelDeletion(userId, 'Wrong'),
    ).rejects.toMatchObject({ code: 'SECURITY_PASSWORD_INCORRECT', statusCode: 403 })
  })
})

describe('accountDeletionService.cancelIfScheduledOnLogin', () => {
  it('returns false when nothing is scheduled', async () => {
    findByUserIdPrimary.mockResolvedValue(null)

    await expect(accountDeletionService.cancelIfScheduledOnLogin(userId)).resolves.toBe(false)
    expect(cancelIfOpen).not.toHaveBeenCalled()
    expect(sendPlatformMessage).not.toHaveBeenCalled()
  })

  it('login inside the grace period cancels, reactivates and sends the inbox message', async () => {
    findByUserIdPrimary.mockResolvedValue({
      id: 'del-1',
      isCancelled: false,
      isDeleted: false,
      deletionAt: new Date(Date.now() + 44 * DAY),
    })

    await expect(accountDeletionService.cancelIfScheduledOnLogin(userId)).resolves.toBe(true)

    expect(cancelIfOpen).toHaveBeenCalledWith('del-1', expect.any(Date), {
      requireBeforeDeletionAt: true,
    })
    expect(userUpdate).toHaveBeenCalledWith(userId, { status: 'active' })
    expect(sendPlatformMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        targetUserId: userId,
        type: 'SYSTEM',
        clientMessageId: 'account-deletion-cancel-login:del-1',
      }),
    )
  })

  it('login after the grace period is refused with ACCOUNT_DELETED and deletes now', async () => {
    findByUserIdPrimary.mockResolvedValue({
      id: 'del-1',
      isCancelled: false,
      isDeleted: false,
      deletionAt: new Date(Date.now() - 60_000),
    })
    deleteAccountPermanently.mockResolvedValue('deleted')

    await expect(accountDeletionService.cancelIfScheduledOnLogin(userId)).rejects.toMatchObject({
      code: 'ACCOUNT_DELETED',
      statusCode: 403,
    })
    expect(cancelIfOpen).not.toHaveBeenCalled()
    expect(sendPlatformMessage).not.toHaveBeenCalled()
    expect(deleteAccountPermanently).toHaveBeenCalledWith(userId, 'del-1')
  })

  it('no inbox message when the deletion job won the race', async () => {
    findByUserIdPrimary.mockResolvedValue({
      id: 'del-1',
      isCancelled: false,
      isDeleted: false,
      deletionAt: new Date(Date.now() + 1000),
    })
    cancelIfOpen.mockResolvedValue(false)

    await expect(accountDeletionService.cancelIfScheduledOnLogin(userId)).resolves.toBe(false)
    expect(userUpdate).not.toHaveBeenCalled()
    expect(sendPlatformMessage).not.toHaveBeenCalled()
  })
})

describe('accountDeletionService.runDeletionJob', () => {
  it('calls deleteAccountPermanently for each account and returns counts', async () => {
    const now = new Date()
    findForDeletion.mockResolvedValue([
      { id: 'del-1', userId: 'user-1', deletionAt: now },
      { id: 'del-2', userId: 'user-2', deletionAt: now },
    ])
    deleteAccountPermanently.mockResolvedValue('deleted')

    const result = await accountDeletionService.runDeletionJob()

    expect(findForDeletion).toHaveBeenCalled()
    expect(deleteAccountPermanently).toHaveBeenCalledWith('user-1', 'del-1')
    expect(deleteAccountPermanently).toHaveBeenCalledWith('user-2', 'del-2')
    expect(result.deletedCount).toBe(2)
    expect(result.errors).toHaveLength(0)
    expect(auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: null,
        actionType: 'ACCOUNT_DELETION_JOB_COMPLETED',
        actionStatus: 'success',
        actionDetails: expect.objectContaining({ actor: 'system' }),
      }),
    )
  })

  it('collects errors and reports partial success', async () => {
    findForDeletion.mockResolvedValue([
      { id: 'del-1', userId: 'user-1', deletionAt: new Date() },
      { id: 'del-2', userId: 'user-2', deletionAt: new Date() },
    ])
    deleteAccountPermanently
      .mockResolvedValueOnce('deleted')
      .mockRejectedValueOnce(new Error('DB error'))

    const result = await accountDeletionService.runDeletionJob()

    expect(result.deletedCount).toBe(1)
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toMatchObject({ userId: 'user-2', error: 'DB error' })
    expect(auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actionStatus: 'failed',
        actionDetails: expect.objectContaining({ errorCount: 1, partial: true }),
      }),
    )
  })

  it('does not count accounts a login cancelled while the job ran', async () => {
    findForDeletion.mockResolvedValue([
      { id: 'del-1', userId: 'user-1', deletionAt: new Date() },
      { id: 'del-2', userId: 'user-2', deletionAt: new Date() },
    ])
    deleteAccountPermanently.mockResolvedValueOnce('deleted').mockResolvedValueOnce('skipped')

    const result = await accountDeletionService.runDeletionJob()

    expect(result.deletedCount).toBe(1)
    expect(result.errors).toHaveLength(0)
  })

  it('returns zero when no accounts to delete', async () => {
    findForDeletion.mockResolvedValue([])

    const result = await accountDeletionService.runDeletionJob()

    expect(result.deletedCount).toBe(0)
    expect(result.errors).toHaveLength(0)
    expect(deleteAccountPermanently).not.toHaveBeenCalled()
  })
})
