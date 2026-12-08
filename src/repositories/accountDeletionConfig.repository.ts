import type { Prisma } from '@prisma/client'
import { prisma } from '../config/database'

/**
 * One grace period: a scheduled account is deleted `DEFAULT_DELETION_PERIOD_DAYS` after the request,
 * and logging in at any point before that cancels it. `grace_period_days` is kept equal to
 * `deletion_period_days` (legacy column, still returned to older clients).
 */
export const DEFAULT_DELETION_PERIOD_DAYS = 45
export const DEFAULT_GRACE_PERIOD_DAYS = DEFAULT_DELETION_PERIOD_DAYS

export const accountDeletionConfigRepository = {
  async getOrCreate() {
    return prisma.accountDeletionConfig.upsert({
      where: { id: 1 },
      create: {
        id: 1,
        gracePeriodDays: DEFAULT_GRACE_PERIOD_DAYS,
        deletionPeriodDays: DEFAULT_DELETION_PERIOD_DAYS,
      },
      update: {},
    })
  },

  async update(data: Prisma.AccountDeletionConfigUpdateInput) {
    return prisma.accountDeletionConfig.update({
      where: { id: 1 },
      data,
    })
  },
}
