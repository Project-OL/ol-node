import { describe, it, expect, vi, beforeEach } from 'vitest'

const findMany = vi.fn()
vi.mock('../../src/config/database', () => ({
  prismaRead: { user: { findMany: (...args: unknown[]) => findMany(...args) } },
}))

const { findScheduledDeletionUserIds, withScheduledDeletion, isScheduledDeletionStatus } =
  await import('../../src/utils/scheduled-deletion')

beforeEach(() => {
  vi.clearAllMocks()
})

describe('scheduled-deletion list tag', () => {
  it('queries deactivating users once, deduplicated, ignoring empty ids', async () => {
    findMany.mockResolvedValue([{ id: 'u2' }])

    const set = await findScheduledDeletionUserIds(['u1', 'u2', 'u2', null, undefined, ''])

    expect(findMany).toHaveBeenCalledTimes(1)
    expect(findMany).toHaveBeenCalledWith({
      where: { id: { in: ['u1', 'u2'] }, status: 'deactivating' },
      select: { id: true },
    })
    expect([...set]).toEqual(['u2'])
  })

  it('skips the query for an empty page', async () => {
    const set = await findScheduledDeletionUserIds([])
    expect(set.size).toBe(0)
    expect(findMany).not.toHaveBeenCalled()
  })

  it('tags every item, true only for scheduled users', async () => {
    findMany.mockResolvedValue([{ id: 'b' }])

    const out = await withScheduledDeletion(
      [{ userId: 'a' }, { userId: 'b' }, { userId: null }],
      (i) => i.userId,
    )

    expect(out).toEqual([
      { userId: 'a', scheduledDeletion: false },
      { userId: 'b', scheduledDeletion: true },
      { userId: null, scheduledDeletion: false },
    ])
  })

  it('a failed lookup serves the list untagged instead of failing it', async () => {
    findMany.mockRejectedValue(new Error('replica down'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const out = await withScheduledDeletion([{ userId: 'a' }], (i) => i.userId)

    expect(out).toEqual([{ userId: 'a', scheduledDeletion: false }])
    warn.mockRestore()
  })

  it('status helper', () => {
    expect(isScheduledDeletionStatus('deactivating')).toBe(true)
    expect(isScheduledDeletionStatus('active')).toBe(false)
    expect(isScheduledDeletionStatus('deleted')).toBe(false)
    expect(isScheduledDeletionStatus(null)).toBe(false)
  })
})
