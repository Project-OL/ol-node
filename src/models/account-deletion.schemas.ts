import { z } from 'zod'

/**
 * Confirmation: the user types their own public ID (the app's "Enter ID number to confirm").
 * The security PIN is still accepted for older clients. At least one is required; when both are
 * sent, both must be correct.
 */
export const scheduleDeletionSchema = z
  .object({
    publicId: z
      .union([z.string(), z.number()])
      .transform((v) => String(v).replace(/\s+/g, ''))
      .refine((v) => /^\d{1,20}$/.test(v), 'ID must contain digits only')
      .optional(),
    securityPassword: z.string().min(1, 'Security password required').optional(),
    reason: z.string().max(500, 'Reason too long').optional(),
  })
  .refine((b) => b.publicId !== undefined || b.securityPassword !== undefined, {
    message: 'Enter your ID to confirm',
    path: ['publicId'],
  })

export const cancelDeletionSchema = z.object({
  securityPassword: z.string().min(1, 'Security password required'),
})

export type ScheduleDeletionBody = z.infer<typeof scheduleDeletionSchema>
export type CancelDeletionBody = z.infer<typeof cancelDeletionSchema>
