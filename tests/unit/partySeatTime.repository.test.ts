import { describe, it, expect, vi } from 'vitest'

vi.mock('../../src/config/database', () => ({ prismaRead: {} }))
vi.mock('../../src/config/redis', () => ({ redisClient: {} }))

import { provisionalSeconds } from '../../src/repositories/partySeatTime.repository'

const DAY = new Date('2026-12-06T00:00:00.000Z')
const END = new Date('2026-12-07T00:00:00.000Z')
const at = (iso: string) => new Date(iso).getTime()

describe('party timed-seat provisional seconds', () => {
  it('counts the open interval only up to the last LiveKit check', () => {
    expect(
      provisionalSeconds({ sid: 's', startedAt: at('2026-12-06T10:00:00Z'), verifiedAt: at('2026-12-06T10:05:30Z') }, DAY, END),
    ).toBe(330)
  })
  it('clamps to the reward day', () => {
    expect(
      provisionalSeconds({ sid: 's', startedAt: at('2026-12-05T23:59:00Z'), verifiedAt: at('2026-12-06T00:01:00Z') }, DAY, END),
    ).toBe(60)
    expect(
      provisionalSeconds({ sid: 's', startedAt: at('2026-12-05T10:00:00Z'), verifiedAt: at('2026-12-05T11:00:00Z') }, DAY, END),
    ).toBe(0)
  })
  it('nothing open, or garbage, is 0', () => {
    expect(provisionalSeconds(null, DAY, END)).toBe(0)
    expect(provisionalSeconds({ sid: 's', startedAt: NaN, verifiedAt: 5 }, DAY, END)).toBe(0)
    expect(provisionalSeconds({ sid: 's', startedAt: at('2026-12-06T10:00:00Z'), verifiedAt: at('2026-12-06T09:00:00Z') }, DAY, END)).toBe(0)
  })
})
