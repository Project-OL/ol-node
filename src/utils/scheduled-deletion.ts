import { prismaRead } from '../config/database'

/**
 * Users whose account deletion is scheduled (`users.status = 'deactivating'`) stay visible in
 * search, follow lists, visitors, rankings and inbox, and carry `scheduledDeletion: true` so the
 * app can mark them. One indexed query per list page; never throws (a failed lookup means no tag).
 */
export const SCHEDULED_DELETION_STATUS = 'deactivating'

export function isScheduledDeletionStatus(status: string | null | undefined): boolean {
  return status === SCHEDULED_DELETION_STATUS
}

export async function findScheduledDeletionUserIds(
  userIds: ReadonlyArray<string | null | undefined>,
): Promise<Set<string>> {
  const ids = [...new Set(userIds.filter((id): id is string => typeof id === 'string' && !!id))]
  if (ids.length === 0) return new Set()
  try {
    const rows = await prismaRead.user.findMany({
      where: { id: { in: ids }, status: SCHEDULED_DELETION_STATUS },
      select: { id: true },
    })
    return new Set(rows.map((r) => r.id))
  } catch (err) {
    console.warn('[scheduled-deletion] lookup failed, list served without tags', err)
    return new Set()
  }
}

/** Returns each item with `scheduledDeletion` set from the user id `getUserId` picks. */
export async function withScheduledDeletion<T extends object>(
  items: T[],
  getUserId: (item: T) => string | null | undefined,
): Promise<Array<T & { scheduledDeletion: boolean }>> {
  const scheduled = await findScheduledDeletionUserIds(items.map(getUserId))
  return items.map((item) => {
    const id = getUserId(item)
    return { ...item, scheduledDeletion: id ? scheduled.has(id) : false }
  })
}
