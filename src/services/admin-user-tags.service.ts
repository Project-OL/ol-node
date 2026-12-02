import { Prisma } from '@prisma/client'
import { AppError } from '../middlewares/errorHandler'
import {
  adminTagKey,
  BUILT_IN_ADMIN_TAG_KEYS,
  isDerivedAdminTagKey,
  normalizeAdminTags,
  type AdminTagUsersQuery,
} from '../models/admin-user-tags.schemas'
import { adminUserTagsRepository } from '../repositories/adminUserTags.repository'
import { userRepository } from '../repositories/user.repository'
import { formatUserName, resolveDisplayPublicId } from '../utils/user-display'
import { meService } from './me.service'

export interface AdminTagDefinitionItem {
  id: string
  /** Exactly as the admin typed it; this string is what gets stored on users. */
  value: string
  key: string
  createdAt: string
}

export interface AdminTagSummary {
  /** Match key: lower-case, spaces/underscores removed. */
  key: string
  /** Defined value when the tag was created on the User Tags page, else the most common stored spelling. */
  label: string
  /** Every stored spelling that maps to this key (empty for a defined tag nobody has yet). */
  variants: string[]
  userCount: number
  /** Set when the tag was created on the User Tags page (offered in user detail). */
  definition: AdminTagDefinitionItem | null
}

export interface AdminTagUserItem {
  userId: string
  name: string
  username: string
  publicId: string
  displayPublicId: string
  avatarUrl: string | null
  status: string
  isAgent: boolean
  country: string | null
  adminTags: string[]
  createdAt: string
  lastActiveAt: string | null
}

function toDefinitionItem(row: {
  id: string
  value: string
  tagKey: string
  createdAt: Date
}): AdminTagDefinitionItem {
  return { id: row.id, value: row.value, key: row.tagKey, createdAt: row.createdAt.toISOString() }
}

export const adminUserTagsService = {
  async setTags(
    targetUserId: string,
    tags: string[],
  ): Promise<{ userId: string; adminTags: string[] }> {
    const user = await userRepository.findById(targetUserId)
    if (!user) {
      throw new AppError(404, 'User not found', 'USER_NOT_FOUND')
    }

    const adminTags = normalizeAdminTags(tags)
    const updated = await userRepository.setAdminTags(targetUserId, adminTags)
    await meService.invalidateUserCaches(targetUserId)

    return { userId: updated.id, adminTags: updated.adminTags }
  },

  /**
   * Stored tags with user counts (non-deleted users; `countries` = country-restricted admin scope),
   * plus defined tags nobody carries yet (userCount 0). Defined tags come first, in creation order.
   */
  async listTags(countries?: string[]): Promise<{ tags: AdminTagSummary[]; taggedUsers: number }> {
    const [counts, taggedUsers, definitions] = await Promise.all([
      adminUserTagsRepository.listTagCounts(countries),
      adminUserTagsRepository.countTaggedUsers(countries),
      adminUserTagsRepository.listDefinitions(),
    ])
    const countByKey = new Map(counts.map((c) => [c.key, c]))
    const defined: AdminTagSummary[] = definitions.map((d) => {
      const c = countByKey.get(d.tagKey)
      return {
        key: d.tagKey,
        label: d.value,
        variants: c?.variants ?? [],
        userCount: c?.userCount ?? 0,
        definition: toDefinitionItem(d),
      }
    })
    const definedKeys = new Set(definitions.map((d) => d.tagKey))
    const others: AdminTagSummary[] = counts
      .filter((c) => !definedKeys.has(c.key))
      .map((c) => ({ ...c, definition: null }))
    return { tags: [...defined, ...others], taggedUsers }
  },

  /** Defined tags only (user detail picker). */
  async listDefinitions(): Promise<{ definitions: AdminTagDefinitionItem[] }> {
    const rows = await adminUserTagsRepository.listDefinitions()
    return { definitions: rows.map(toDefinitionItem) }
  },

  /** Adds a tag exactly as typed (trimmed). One definition per key; built-in and derived keys are refused. */
  async createDefinition(
    value: string,
    createdByAdminId: string | null,
  ): Promise<{ definition: AdminTagDefinitionItem }> {
    const trimmed = value.trim()
    const key = adminTagKey(trimmed)
    if (!key) throw new AppError(400, 'Tag cannot be empty', 'INVALID_REQUEST')
    if (BUILT_IN_ADMIN_TAG_KEYS.has(key)) {
      throw new AppError(
        409,
        `"${trimmed}" is a built-in badge; pick it from the badge list in user detail`,
        'TAG_RESERVED',
      )
    }
    if (isDerivedAdminTagKey(key)) {
      throw new AppError(
        409,
        `"${trimmed}" is set automatically by the system and cannot be added as a tag`,
        'TAG_RESERVED',
      )
    }
    const existing = await adminUserTagsRepository.findDefinitionByKey(key)
    if (existing) {
      throw new AppError(409, `Tag "${existing.value}" already exists`, 'TAG_EXISTS')
    }
    try {
      const row = await adminUserTagsRepository.createDefinition({
        value: trimmed,
        tagKey: key,
        createdByAdminId,
      })
      return { definition: toDefinitionItem(row) }
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new AppError(409, `Tag "${trimmed}" already exists`, 'TAG_EXISTS')
      }
      throw err
    }
  },

  /** Removes the tag from the picker only; users who carry it keep it. */
  async deleteDefinition(id: string): Promise<{ definition: AdminTagDefinitionItem }> {
    const row = await adminUserTagsRepository.deleteDefinition(id)
    if (!row) throw new AppError(404, 'Tag not found', 'TAG_NOT_FOUND')
    return { definition: toDefinitionItem(row) }
  },

  /** Page of users carrying `query.tag` (matched ignoring case, spaces, underscores), newest first. */
  async listTagUsers(
    query: AdminTagUsersQuery,
    countries?: string[],
  ): Promise<{
    tag: string
    page: number
    limit: number
    total: number
    users: AdminTagUserItem[]
  }> {
    const offset = (query.page - 1) * query.limit
    const { total, users } = await adminUserTagsRepository.findUsersByTag(
      query.tag,
      offset,
      query.limit,
      countries,
    )
    return {
      tag: query.tag,
      page: query.page,
      limit: query.limit,
      total,
      users: users.map((u) => ({
        userId: u.id,
        name: formatUserName(u),
        username: u.username,
        publicId: String(u.publicId),
        displayPublicId: resolveDisplayPublicId(u),
        avatarUrl: u.avatarUrl,
        status: u.status,
        isAgent: u.isAgent,
        country: u.country,
        adminTags: u.adminTags,
        createdAt: u.createdAt.toISOString(),
        lastActiveAt: u.lastActiveAt ? u.lastActiveAt.toISOString() : null,
      })),
    }
  },
}
