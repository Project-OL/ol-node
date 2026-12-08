import { redisClient, RedisKeys, ACCOUNT_DELETION_CONFIG_TTL } from '../config/redis'
import {
  DEFAULT_DELETION_PERIOD_DAYS,
  accountDeletionConfigRepository,
} from '../repositories/accountDeletionConfig.repository'
import type { AccountDeletionConfigUpdateInput } from '../models/accountDeletionConfig.schemas'

const MIN_DAYS = 1
const MAX_DAYS = 365

/**
 * Single grace period (admin-configurable, default 45 days). `gracePeriodDays` is always equal to
 * `deletionPeriodDays`; it stays in the DTO so older admin builds and the app keep working.
 */
export type AccountDeletionConfigDto = {
  gracePeriodDays: number
  deletionPeriodDays: number
  updatedAt: string
}

function clampDays(n: number | null | undefined, fallback: number): number {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < MIN_DAYS) return fallback
  return Math.min(MAX_DAYS, Math.max(MIN_DAYS, Math.trunc(n)))
}

function serialize(row: { deletionPeriodDays: number; updatedAt: Date }): AccountDeletionConfigDto {
  const days = clampDays(row.deletionPeriodDays, DEFAULT_DELETION_PERIOD_DAYS)
  return {
    gracePeriodDays: days,
    deletionPeriodDays: days,
    updatedAt: row.updatedAt.toISOString(),
  }
}

export const accountDeletionConfigService = {
  async getConfig(): Promise<AccountDeletionConfigDto> {
    const key = RedisKeys.accountDeletionConfig()
    try {
      const hit = await redisClient.get(key)
      if (hit) {
        const parsed = JSON.parse(hit) as AccountDeletionConfigDto
        if (
          typeof parsed.deletionPeriodDays === 'number' &&
          parsed.deletionPeriodDays >= MIN_DAYS &&
          parsed.gracePeriodDays === parsed.deletionPeriodDays
        ) {
          return parsed
        }
      }
    } catch {
      /* miss */
    }

    const row = await accountDeletionConfigRepository.getOrCreate()
    const dto = serialize(row)
    try {
      await redisClient.setex(key, ACCOUNT_DELETION_CONFIG_TTL, JSON.stringify(dto))
    } catch {
      /* ignore */
    }
    return dto
  },

  /** Days from the request until permanent deletion (login before then cancels it). */
  async getDeletionPeriodDays(): Promise<number> {
    try {
      const cfg = await accountDeletionConfigService.getConfig()
      return cfg.deletionPeriodDays
    } catch (err) {
      console.warn(
        `[account-deletion-config] using ${DEFAULT_DELETION_PERIOD_DAYS}-day fallback`,
        err,
      )
      return DEFAULT_DELETION_PERIOD_DAYS
    }
  },

  async bustCache() {
    await redisClient.del(RedisKeys.accountDeletionConfig())
  },

  /**
   * `deletionPeriodDays` sets the one period. A body with only `gracePeriodDays` (older admin
   * builds) sets it too; when both are sent, `deletionPeriodDays` wins.
   */
  async updateConfig(
    adminUserId: string,
    input: AccountDeletionConfigUpdateInput,
  ): Promise<AccountDeletionConfigDto> {
    const current = await accountDeletionConfigService.getConfig()
    const days = clampDays(
      input.deletionPeriodDays ?? input.gracePeriodDays ?? current.deletionPeriodDays,
      DEFAULT_DELETION_PERIOD_DAYS,
    )

    await accountDeletionConfigRepository.getOrCreate()
    const row = await accountDeletionConfigRepository.update({
      gracePeriodDays: days,
      deletionPeriodDays: days,
      updatedByUserId: adminUserId,
    })
    await accountDeletionConfigService.bustCache()
    const dto = serialize(row)
    try {
      await redisClient.setex(
        RedisKeys.accountDeletionConfig(),
        ACCOUNT_DELETION_CONFIG_TTL,
        JSON.stringify(dto),
      )
    } catch {
      /* ignore */
    }
    return dto
  },
}
