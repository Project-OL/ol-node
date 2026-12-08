import { z } from 'zod'

/** An invite code is an inviter's public id: digits only (default, current or VIP public id). */
export const InviteCodeSchema = z
  .string()
  .trim()
  .regex(/^\d{1,19}$/, 'Invite code must be a numeric user ID')

/** PUT /admin/system-settings/host-invitation */
export const HostInvitationConfigUpdateSchema = z.object({
  enabled: z.boolean(),
  liveDailyCapMinutes: z.number().int().min(1).max(1440),
})

export type HostInvitationConfigUpdateInput = z.infer<typeof HostInvitationConfigUpdateSchema>

/**
 * Invitee list order: `recent` (default) = newest signup first; `rewards` = ranked by the points
 * the inviter has earned from each invitee, highest first (ties: stable by invitee id).
 */
export const HOST_INVITATION_LIST_SORTS = ['recent', 'rewards'] as const
export type HostInvitationListSort = (typeof HOST_INVITATION_LIST_SORTS)[number]

/** Cursor pagination for invitee lists (cursor = opaque value from the previous page, same sort). */
export const HostInvitationListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().max(200).optional(),
  sort: z.enum(HOST_INVITATION_LIST_SORTS).default('recent'),
})

export type HostInvitationListQuery = z.infer<typeof HostInvitationListQuerySchema>

/** POST /admin/host-invitations/:inviteeUserId/void | /reinstate */
export const HostInvitationAdminActionSchema = z.object({
  reason: z.string().trim().min(3).max(500),
})

/** Internal (Live-server, HMAC): a live stream just ended. */
export const StreamEndedSchema = z.object({
  userId: z.string().uuid(),
  streamId: z.string().max(255).optional(),
})
