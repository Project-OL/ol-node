import { z } from 'zod'

/**
 * One grace period. Send `deletionPeriodDays`; `gracePeriodDays` alone is accepted from older
 * admin builds and sets the same single value. If both are sent, `deletionPeriodDays` wins.
 */
export const AccountDeletionConfigUpdateSchema = z
  .object({
    gracePeriodDays: z.number().int().min(1).max(365).optional(),
    deletionPeriodDays: z.number().int().min(1).max(365).optional(),
  })
  .refine((v) => v.gracePeriodDays !== undefined || v.deletionPeriodDays !== undefined, {
    message: 'Provide deletionPeriodDays',
  })

export type AccountDeletionConfigUpdateInput = z.infer<typeof AccountDeletionConfigUpdateSchema>
