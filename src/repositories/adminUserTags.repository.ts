import { Prisma, type AdminTagDefinition } from '@prisma/client'
import { prisma, prismaRead } from '../config/database'
import { adminUserSearchSelect } from './adminUserSearch.repository'

/**
 * Stored admin tags (`users.admin_tags`) grouped the way ol_app / the admin badge picker match them:
 * case-insensitive, spaces and underscores ignored ("Royal Host" == "royal_host" == "royalhost").
 * Derived tags (agency, coinseller, VIP, RICH…) are computed at read time and are not stored here.
 */
const TAG_KEY_SQL = (expr: Prisma.Sql) =>
  Prisma.sql`regexp_replace(lower(${expr}), '[_[:space:]]+', '', 'g')`

function countryFilter(countries?: string[]): Prisma.Sql {
  return countries ? Prisma.sql`AND u.country IN (${Prisma.join(countries)})` : Prisma.empty
}

export const adminUserTagsListSelect = {
  ...adminUserSearchSelect,
  country: true,
  createdAt: true,
  lastActiveAt: true,
} satisfies Prisma.UserSelect

export type AdminUserTagsListRow = Prisma.UserGetPayload<{
  select: typeof adminUserTagsListSelect
}>

export type AdminTagCountRow = {
  key: string
  label: string
  variants: string[]
  userCount: number
}

export const adminUserTagsRepository = {
  /** Admin-defined tags, oldest first (read from the primary so a just-created tag shows at once). */
  listDefinitions(): Promise<AdminTagDefinition[]> {
    return prisma.adminTagDefinition.findMany({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
  },

  findDefinitionByKey(tagKey: string): Promise<AdminTagDefinition | null> {
    return prisma.adminTagDefinition.findUnique({ where: { tagKey } })
  },

  createDefinition(data: {
    value: string
    tagKey: string
    createdByAdminId: string | null
  }): Promise<AdminTagDefinition> {
    return prisma.adminTagDefinition.create({ data })
  },

  /** Returns the deleted row, or null when the id does not exist. */
  async deleteDefinition(id: string): Promise<AdminTagDefinition | null> {
    const existing = await prisma.adminTagDefinition.findUnique({ where: { id } })
    if (!existing) return null
    const { count } = await prisma.adminTagDefinition.deleteMany({ where: { id } })
    return count > 0 ? existing : null
  },

  /** Every stored tag key with its most common spelling, all spellings, and non-deleted user count. */
  async listTagCounts(countries?: string[]): Promise<AdminTagCountRow[]> {
    if (countries && countries.length === 0) return []
    const tagExpr = Prisma.sql`t.tag`
    return prismaRead.$queryRaw<AdminTagCountRow[]>`
      SELECT ${TAG_KEY_SQL(tagExpr)} AS "key",
             mode() WITHIN GROUP (ORDER BY btrim(t.tag)) AS "label",
             array_agg(DISTINCT btrim(t.tag) ORDER BY btrim(t.tag)) AS "variants",
             count(DISTINCT u.id)::int AS "userCount"
      FROM users u
      CROSS JOIN LATERAL unnest(u.admin_tags) AS t(tag)
      WHERE u.status <> 'deleted'
        AND ${TAG_KEY_SQL(tagExpr)} <> ''
        ${countryFilter(countries)}
      GROUP BY 1
      ORDER BY "userCount" DESC, "key" ASC
    `
  },

  /** Count of non-deleted users carrying at least one stored tag. */
  async countTaggedUsers(countries?: string[]): Promise<number> {
    if (countries && countries.length === 0) return 0
    const rows = await prismaRead.$queryRaw<Array<{ count: number }>>`
      SELECT count(*)::int AS "count"
      FROM users u
      WHERE u.status <> 'deleted'
        AND cardinality(u.admin_tags) > 0
        ${countryFilter(countries)}
    `
    return rows[0]?.count ?? 0
  },

  /** One page of non-deleted users whose stored tags match `tag` (same key rule as listTagCounts), newest first. */
  async findUsersByTag(
    tag: string,
    offset: number,
    limit: number,
    countries?: string[],
  ): Promise<{ total: number; users: AdminUserTagsListRow[] }> {
    if (countries && countries.length === 0) return { total: 0, users: [] }
    const match = Prisma.sql`
      u.status <> 'deleted'
      AND EXISTS (
        SELECT 1 FROM unnest(u.admin_tags) AS t(tag)
        WHERE ${TAG_KEY_SQL(Prisma.sql`t.tag`)} = ${TAG_KEY_SQL(Prisma.sql`${tag}::text`)}
      )
      ${countryFilter(countries)}
    `
    const [countRows, idRows] = await Promise.all([
      prismaRead.$queryRaw<Array<{ count: number }>>`
        SELECT count(*)::int AS "count" FROM users u WHERE ${match}
      `,
      prismaRead.$queryRaw<Array<{ id: string }>>`
        SELECT u.id::text AS "id" FROM users u
        WHERE ${match}
        ORDER BY u.created_at DESC, u.id ASC
        OFFSET ${offset} LIMIT ${limit}
      `,
    ])
    const ids = idRows.map((r) => r.id)
    if (ids.length === 0) return { total: countRows[0]?.count ?? 0, users: [] }
    const rows = await prismaRead.user.findMany({
      where: { id: { in: ids } },
      select: adminUserTagsListSelect,
    })
    const byId = new Map(rows.map((r) => [r.id, r]))
    return {
      total: countRows[0]?.count ?? 0,
      users: ids.map((id) => byId.get(id)).filter((r): r is AdminUserTagsListRow => !!r),
    }
  },
}
