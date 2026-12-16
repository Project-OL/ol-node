import { z } from 'zod'
import {
  HOST_INVITATION_REWARD_MAX_POINTS,
  HOST_INVITATION_REWARD_MIN_POINTS,
  HOST_INVITATION_TASK_KEYS,
} from '../config/host-invitation'

/** An invite code is an inviter's public id: digits only (default, current or VIP public id). */
export const InviteCodeSchema = z
  .string()
  .trim()
  .regex(/^\d{1,19}$/, 'Invite code must be a numeric user ID')

const RewardPointsSchema = z
  .union([
    z.number().int(),
    z
      .string()
      .trim()
      .regex(/^\d{1,12}$/),
  ])
  .transform((v) => BigInt(v))
  .refine(
    (v) => v >= HOST_INVITATION_REWARD_MIN_POINTS && v <= HOST_INVITATION_REWARD_MAX_POINTS,
    `Reward must be ${HOST_INVITATION_REWARD_MIN_POINTS}..${HOST_INVITATION_REWARD_MAX_POINTS} points`,
  )

/**
 * PUT /admin/system-settings/host-invitation. `taskRewards` (optional) = { "<task key>": points };
 * keys left out keep their current value. Unknown task keys are rejected.
 */
/** What the app's invitee table "Earning" column (`earnings`) shows. */
export const HOST_INVITATION_APP_EARNINGS_COLUMNS = ['INVITEE_RECEIVED', 'INVITER_REWARD'] as const
export type HostInvitationAppEarningsColumn = (typeof HOST_INVITATION_APP_EARNINGS_COLUMNS)[number]

export const HostInvitationConfigUpdateSchema = z.object({
  enabled: z.boolean(),
  liveDailyCapMinutes: z.number().int().min(1).max(1440),
  /** Optional: left out keeps the current value. */
  appEarningsColumn: z.enum(HOST_INVITATION_APP_EARNINGS_COLUMNS).optional(),
  taskRewards: z
    .record(z.string(), RewardPointsSchema)
    .refine((r) => Object.keys(r).every((k) => HOST_INVITATION_TASK_KEYS.includes(k)), {
      message: `Unknown task key; allowed: ${HOST_INVITATION_TASK_KEYS.join(', ')}`,
    })
    .optional(),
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

const OptionalDate = z.preprocess(
  (v) => (v === '' || v === null ? undefined : v),
  z.coerce.date().optional(),
)

/** Optional date range (`from` inclusive, `to` exclusive; ISO date or date-time). */
export const HostInvitationRangeQuerySchema = z
  .object({ from: OptionalDate, to: OptionalDate })
  .refine((q) => !q.from || !q.to || q.from < q.to, { message: '`from` must be before `to`' })

export type HostInvitationRangeQuery = z.infer<typeof HostInvitationRangeQuerySchema>

const EmptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v)

/** GET /admin/host-invitations: every invitation, filters + keyset paging (newest first). */
export const HostInvitationAdminListQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().max(200).optional(),
    status: z.preprocess(
      EmptyToUndefined,
      z.enum(['ACTIVE', 'COMPLETED', 'INELIGIBLE', 'VOID']).optional(),
    ),
    /** status_reason, e.g. SHARED_DEVICE, DEVICE_ALREADY_INVITED, NO_DEVICE_ID, ADMIN_VOID. */
    reason: z.preprocess(EmptyToUndefined, z.string().trim().max(64).optional()),
    /** Inviter / invitee: public id or user UUID. */
    inviter: z.preprocess(EmptyToUndefined, z.string().trim().max(64).optional()),
    invitee: z.preprocess(EmptyToUndefined, z.string().trim().max(64).optional()),
    from: OptionalDate,
    to: OptionalDate,
  })
  .refine((q) => !q.from || !q.to || q.from < q.to, { message: '`from` must be before `to`' })

export type HostInvitationAdminListQuery = z.infer<typeof HostInvitationAdminListQuerySchema>

/** GET /admin/host-invitations/top-inviters */
export const HostInvitationTopInvitersQuerySchema = z
  .object({
    sort: z.enum(['points', 'invited', 'ineligible']).default('points'),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    from: OptionalDate,
    to: OptionalDate,
  })
  .refine((q) => !q.from || !q.to || q.from < q.to, { message: '`from` must be before `to`' })

export type HostInvitationTopInvitersQuery = z.infer<typeof HostInvitationTopInvitersQuerySchema>

/** POST /admin/host-invitations/:inviteeUserId/void | /reinstate */
export const HostInvitationAdminActionSchema = z.object({
  reason: z.string().trim().min(3).max(500),
})

/** Internal (Live-server, HMAC): a live stream just ended. */
export const StreamEndedSchema = z.object({
  userId: z.string().uuid(),
  streamId: z.string().max(255).optional(),
})
