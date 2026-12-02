import { z } from 'zod'

const adminTagSchema = z
  .string()
  .trim()
  .min(1, 'Tag cannot be empty')
  .max(50, 'Tag must be at most 50 characters')

export const adminUserTagsBodySchema = z.object({
  tags: z.array(adminTagSchema).max(20, 'At most 20 tags allowed'),
})

export type AdminUserTagsBody = z.infer<typeof adminUserTagsBodySchema>

/** GET /admin/user-tags/users — users carrying one tag (matched ignoring case, spaces, underscores). */
export const adminTagUsersQuerySchema = z.object({
  tag: adminTagSchema,
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
})

export type AdminTagUsersQuery = z.infer<typeof adminTagUsersQuerySchema>

/** POST /admin/user-tags/definitions — `value` is kept exactly as typed (only trimmed). */
export const adminTagDefinitionCreateSchema = z.object({
  value: adminTagSchema,
})

export type AdminTagDefinitionCreateBody = z.infer<typeof adminTagDefinitionCreateSchema>

/** Match key used everywhere tags are compared (ol_app badge matcher too): lower-case, spaces/underscores removed. */
export function adminTagKey(tag: string): string {
  return tag
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, '')
}

/** Built-in badges picked from fixed options in admin user detail (ol_app draws them). */
export const BUILT_IN_ADMIN_TAG_KEYS = new Set(['celebrityhost', 'royalhost', 'starhost', 'admin'])

/** Keys computed by ol-node-rest at read time (never stored by admins). */
export function isDerivedAdminTagKey(key: string): boolean {
  return (
    key.startsWith('rich') ||
    [
      'agency',
      'applyagency',
      'coinseller',
      'giftcollection',
      'vip',
      'vipdiamond',
      'svip',
      'diamondvip',
    ].includes(key)
  )
}

/** Trim, drop empties, dedupe case-insensitively while preserving first occurrence order. */
export function normalizeAdminTags(tags: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of tags) {
    const t = raw.trim()
    if (!t) continue
    const key = t.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(t)
  }
  return out
}
