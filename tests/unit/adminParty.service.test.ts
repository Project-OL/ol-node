import { describe, it, expect, vi, beforeEach } from 'vitest'

const state = vi.hoisted(() => ({
  stream: null as null | Record<string, unknown>,
  redis: new Map<string, string>(),
  hashes: new Map<string, Record<string, string>>(),
  zadds: [] as Array<{ key: string; score: number; member: string }>,
  hsets: [] as Array<{ key: string; field: string; value: string }>,
  daily: new Map<string, number>(),
  audits: [] as unknown[],
}))

vi.mock('../../src/config/database', () => ({
  prismaRead: {
    liveStream: { findFirst: vi.fn(async () => state.stream) },
    user: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.map((id) => ({ id, publicId: 1n, username: id, firstName: id.toUpperCase(), lastName: null, avatarUrl: null, gender: 'female' })),
      ),
    },
  },
  prisma: {},
}))

vi.mock('../../src/config/redis', () => {
  const multi = () => {
    const ops: Array<() => void> = []
    const m = {
      zadd: (key: string, score: number, member: string) => { ops.push(() => state.zadds.push({ key, score, member })); return m },
      hset: (key: string, field: string, value: string) => { ops.push(() => state.hsets.push({ key, field, value })); return m },
      exec: async () => { ops.forEach((o) => o()); return [] },
    }
    return m
  }
  return {
    redisClient: {
      get: vi.fn(async (k: string) => state.redis.get(k) ?? null),
      hgetall: vi.fn(async (k: string) => state.hashes.get(k) ?? {}),
      scard: vi.fn(async () => 42),
      multi,
    },
    RedisKeys: {},
  }
})

vi.mock('../../src/repositories/partySeatTime.repository', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/repositories/partySeatTime.repository')>()
  return {
    ...actual,
    partySeatTimeRepository: {
      dailyForUsers: vi.fn(async (ids: string[]) => new Map(ids.filter((i) => state.daily.has(i)).map((i) => [i, state.daily.get(i)!]))),
    },
  }
})

vi.mock('../../src/services/audit.service', () => ({
  auditService: { logAdmin: vi.fn((e: unknown) => state.audits.push(e)) },
}))

import { adminPartyService } from '../../src/services/adminParty.service'

const SID = 'room-1'
const HOST = '11111111-1111-4111-8111-111111111111'
const F = '22222222-2222-4222-8222-222222222222'
const M = '33333333-3333-4333-8333-333333333333'

const seat = (userId: string, extra: Record<string, unknown> = {}) => ({ userId, since: Date.UTC(2026, 11, 7, 9), selfMuted: false, hostMuted: false, away: false, ...extra })

describe('adminPartyService', () => {
  beforeEach(() => {
    state.stream = { id: 'db-1', streamId: SID, userId: HOST, title: 'Party', startedAt: new Date(), roomType: 'PARTY' }
    state.redis.clear()
    state.hashes.clear()
    state.zadds.length = 0
    state.hsets.length = 0
    state.daily.clear()
    state.audits.length = 0
    const seats = Array(12).fill(null)
    seats[0] = seat(HOST)
    seats[1] = seat(F)
    seats[6] = seat(M, { hostMuted: true })
    state.redis.set(`party:state:${SID}`, JSON.stringify({ v: 9, hostId: HOST, seats, queue: [{ userId: M, at: 1 }] }))
  })

  it('monitor: 12 seats, timed counters = written today + open interval up to verifiedAt', async () => {
    const now = Date.now()
    state.daily.set(F, 600)
    state.hashes.set(`party:accrual:${SID}`, { [F]: JSON.stringify({ id: 'a1', seat: 2, startedAt: now - 120_000, verifiedAt: now - 30_000 }) })
    const r = await adminPartyService.getParty(SID)
    expect(r.seats).toHaveLength(12)
    expect(r.seatVersion).toBe(9)
    expect(r.audienceCount).toBe(42)
    const s2 = r.seats[1] as { timed: boolean; counting: boolean; partySecondsToday: number; user: { userId: string } }
    expect(s2.timed).toBe(true)
    expect(s2.counting).toBe(true)
    expect(s2.partySecondsToday).toBe(600 + 90)
    expect(s2.user.userId).toBe(F)
    expect((r.seats[6] as { hostMuted: boolean; counting: boolean }).hostMuted).toBe(true)
    expect((r.seats[6] as { counting: boolean }).counting).toBe(false)
    expect(r.seats[2]).toEqual({ seat: 3, timed: true, isHost: false, empty: true })
    expect(r.requests.map((q) => q.userId)).toEqual([M])
  })

  it('not a party → NOT_PARTY; no live stream → 404', async () => {
    state.stream = { ...state.stream!, roomType: 'VIDEO' }
    await expect(adminPartyService.getParty(SID)).rejects.toMatchObject({ code: 'NOT_PARTY' })
    state.stream = null
    await expect(adminPartyService.getParty(SID)).rejects.toMatchObject({ statusCode: 404 })
  })

  it('seat action: queued as a due party_admin deadline with payload, audited', async () => {
    const r = await adminPartyService.queueSeatAction({ streamRef: SID, targetUserId: F, action: 'REMOVE', adminUserId: 'adm' })
    expect(r).toMatchObject({ ok: true, status: 'QUEUED', seat: 2 })
    expect(state.zadds).toHaveLength(1)
    expect(state.zadds[0].key).toBe('live:deadlines')
    expect(state.zadds[0].member.startsWith(`party_admin|${SID}:${F}:`)).toBe(true)
    expect(state.zadds[0].score).toBeLessThan(Date.now())
    expect(state.hsets[0].key).toBe('live:deadlines:payload')
    expect(state.hsets[0].field).toBe(state.zadds[0].member)
    expect(JSON.parse(state.hsets[0].value)).toEqual({ streamId: SID, targetUserId: F, action: 'REMOVE', adminId: 'adm' })
    expect(state.audits).toHaveLength(1)
  })

  it('seat action refusals: not seated, host removal, no state', async () => {
    await expect(adminPartyService.queueSeatAction({ streamRef: SID, targetUserId: '44444444-4444-4444-8444-444444444444', action: 'MUTE', adminUserId: 'a' }))
      .rejects.toMatchObject({ code: 'NOT_SEATED' })
    await expect(adminPartyService.queueSeatAction({ streamRef: SID, targetUserId: HOST, action: 'REMOVE', adminUserId: 'a' }))
      .rejects.toMatchObject({ code: 'SEAT_RESERVED' })
    // Muting the host is allowed (seat 1 stays).
    await expect(adminPartyService.queueSeatAction({ streamRef: SID, targetUserId: HOST, action: 'MUTE', adminUserId: 'a' })).resolves.toMatchObject({ seat: 1 })
    state.redis.clear()
    await expect(adminPartyService.queueSeatAction({ streamRef: SID, targetUserId: F, action: 'MUTE', adminUserId: 'a' }))
      .rejects.toMatchObject({ code: 'PARTY_STATE_MISSING' })
    expect(state.zadds).toHaveLength(1)
  })
})
