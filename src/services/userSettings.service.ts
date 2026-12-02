import { RedisKeys } from '../config/redis'
import { cacheService } from './cache.service'
import { auditService } from './audit.service'
import { AppError } from '../middlewares/errorHandler'
import {
  userSettingsRepository,
  type UserSettingsUpdateData,
} from '../repositories/userSettings.repository'

export interface MessagePrivacyFlags {
  allowMsgFromMutual?: boolean
  allowMsgFromFollowing?: boolean
  allowMsgFromStranger?: boolean
}

/** New message notification screen switches. */
export interface NotificationFlags {
  messagePush?: boolean
  liveRoomAlerts?: boolean
}

export interface AuditMeta {
  request?: { ip?: string; headers?: Record<string, string | undefined> }
  deviceId?: string | null
}

export interface UserSettingsPayload {
  id: string
  userId: string
  language: string
  allowMsgFromMutual: boolean
  allowMsgFromFollowing: boolean
  allowMsgFromStranger: boolean
  messagePushEnabled: boolean
  liveOpenAlert: boolean
  createdAt: string
  updatedAt: string
}

const USER_SETTINGS_CACHE_TTL_SEC = 3600

function toPayload(settings: {
  id: string
  userId: string
  language: string
  allowMsgFromMutual: boolean
  allowMsgFromFollowing: boolean
  allowMsgFromStranger: boolean
  messagePushEnabled: boolean
  liveOpenAlert: boolean
  createdAt: Date
  updatedAt: Date
}): UserSettingsPayload {
  return {
    id: settings.id,
    userId: settings.userId,
    language: settings.language,
    allowMsgFromMutual: settings.allowMsgFromMutual,
    allowMsgFromFollowing: settings.allowMsgFromFollowing,
    allowMsgFromStranger: settings.allowMsgFromStranger,
    messagePushEnabled: settings.messagePushEnabled,
    liveOpenAlert: settings.liveOpenAlert,
    createdAt: settings.createdAt.toISOString(),
    updatedAt: settings.updatedAt.toISOString(),
  }
}

export const userSettingsService = {
  async getOrCreateSettings(userId: string): Promise<UserSettingsPayload> {
    const cacheKey = RedisKeys.userSettings(userId)
    const cached = await cacheService.get(cacheKey)
    if (cached) {
      const parsed = JSON.parse(cached) as Partial<UserSettingsPayload> & UserSettingsPayload
      // Entries cached before the push prefs existed lack them — both default ON.
      return {
        ...parsed,
        messagePushEnabled: parsed.messagePushEnabled ?? true,
        liveOpenAlert: parsed.liveOpenAlert ?? true,
      }
    }

    const settings = await userSettingsRepository.upsertSettings(userId, {})
    const payload = toPayload(settings)
    await cacheService.set(cacheKey, JSON.stringify(payload), USER_SETTINGS_CACHE_TTL_SEC)
    return payload
  },

  /**
   * Message-push switch for one recipient, read on every new DIRECT/GROUP message push.
   * Cache-first; never creates a row (no row = default ON) and never throws.
   */
  async isMessagePushEnabled(userId: string): Promise<boolean> {
    try {
      const cached = await cacheService.get(RedisKeys.userSettings(userId))
      if (cached) {
        return (JSON.parse(cached) as Partial<UserSettingsPayload>).messagePushEnabled ?? true
      }
      const row = await userSettingsRepository.findPushPrefs(userId)
      return row?.messagePushEnabled ?? true
    } catch {
      return true
    }
  },

  async updateLanguage(userId: string, language: 'en' | 'ne', meta: AuditMeta) {
    if (language !== 'en' && language !== 'ne') {
      throw new AppError(400, 'Invalid language', 'INVALID_LANGUAGE')
    }

    const updated = await userSettingsRepository.upsertSettings(userId, { language })
    const cacheKey = RedisKeys.userSettings(userId)
    await cacheService.delete(cacheKey)

    await auditService.log({
      userId,
      actionType: 'USER_LANGUAGE_UPDATED',
      actionStatus: 'success',
      actionDetails: { language },
      request: meta.request,
      deviceId: meta.deviceId ?? null,
    })

    return toPayload(updated)
  },

  async updateMessagePrivacy(userId: string, flags: MessagePrivacyFlags, meta: AuditMeta) {
    const hasAnyField =
      typeof flags.allowMsgFromMutual === 'boolean' ||
      typeof flags.allowMsgFromFollowing === 'boolean' ||
      typeof flags.allowMsgFromStranger === 'boolean'

    if (!hasAnyField) {
      throw new AppError(400, 'No fields to update', 'NO_UPDATE_FIELDS')
    }

    const updateData: UserSettingsUpdateData = {}
    if (typeof flags.allowMsgFromMutual === 'boolean') {
      updateData.allowMsgFromMutual = flags.allowMsgFromMutual
    }
    if (typeof flags.allowMsgFromFollowing === 'boolean') {
      updateData.allowMsgFromFollowing = flags.allowMsgFromFollowing
    }
    if (typeof flags.allowMsgFromStranger === 'boolean') {
      updateData.allowMsgFromStranger = flags.allowMsgFromStranger
    }

    const updated = await userSettingsRepository.upsertSettings(userId, updateData)
    const cacheKey = RedisKeys.userSettings(userId)
    await cacheService.delete(cacheKey)

    const changed: Record<string, boolean> = {}
    if ('allowMsgFromMutual' in updateData && updateData.allowMsgFromMutual != null) {
      changed.allowMsgFromMutual = updateData.allowMsgFromMutual
    }
    if ('allowMsgFromFollowing' in updateData && updateData.allowMsgFromFollowing != null) {
      changed.allowMsgFromFollowing = updateData.allowMsgFromFollowing
    }
    if ('allowMsgFromStranger' in updateData && updateData.allowMsgFromStranger != null) {
      changed.allowMsgFromStranger = updateData.allowMsgFromStranger
    }

    await auditService.log({
      userId,
      actionType: 'USER_MESSAGE_PRIVACY_UPDATED',
      actionStatus: 'success',
      actionDetails: changed,
      request: meta.request,
      deviceId: meta.deviceId ?? null,
    })

    return toPayload(updated)
  },

  async updateNotificationSettings(userId: string, flags: NotificationFlags, meta: AuditMeta) {
    const updateData: UserSettingsUpdateData = {}
    if (typeof flags.messagePush === 'boolean') updateData.messagePushEnabled = flags.messagePush
    if (typeof flags.liveRoomAlerts === 'boolean') updateData.liveOpenAlert = flags.liveRoomAlerts

    if (Object.keys(updateData).length === 0) {
      throw new AppError(400, 'No fields to update', 'NO_UPDATE_FIELDS')
    }

    const updated = await userSettingsRepository.upsertSettings(userId, updateData)
    await cacheService.delete(RedisKeys.userSettings(userId))

    await auditService.log({
      userId,
      actionType: 'USER_NOTIFICATION_SETTINGS_UPDATED',
      actionStatus: 'success',
      actionDetails: { ...flags },
      request: meta.request,
      deviceId: meta.deviceId ?? null,
    })

    return toPayload(updated)
  },
}
