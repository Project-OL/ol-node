import { describe, it, expect, vi, beforeEach } from 'vitest'

const redisGet = vi.fn()
const redisSet = vi.fn()
const redisSmembers = vi.fn()
const multiSadd = vi.fn()
const queryRaw = vi.fn()
const userFindUnique = vi.fn()
const sendMulticast = vi.fn()

vi.mock('../../src/config/redis', () => ({
  RedisKeys: {
    userActiveStream: (id: string) => `user:active_stream:${id}`,
    liveOpenAlertCooldown: (id: string) => `live:open_alert:cooldown:${id}`,
    liveOpenAlertSentBatches: (id: string) => `live:open_alert:sent:${id}`,
  },
  redisClient: {
    get: (...a: unknown[]) => redisGet(...a),
    set: (...a: unknown[]) => redisSet(...a),
    smembers: (...a: unknown[]) => redisSmembers(...a),
    multi: () => {
      const m = {
        sadd: (...a: unknown[]) => {
          multiSadd(...a)
          return m
        },
        expire: () => m,
        exec: () => Promise.resolve([]),
      }
      return m
    },
  },
}))

vi.mock('../../src/config/database', () => ({
  prismaRead: {
    $queryRaw: (...a: unknown[]) => queryRaw(...a),
    user: { findUnique: (...a: unknown[]) => userFindUnique(...a) },
  },
}))

vi.mock('../../src/services/pushNotification.service', () => ({
  pushNotificationService: {
    sendMulticastToRecipients: (...a: unknown[]) => sendMulticast(...a),
  },
}))

// Global switch (LIVE_OPEN_ALERTS_ENABLED): on for these tests unless a test turns it off.
const alerts = { enabled: true }
vi.mock('../../src/config/env', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/config/env')>()
  return {
    ...real,
    env: {
      ...real.env,
      get LIVE_OPEN_ALERTS_ENABLED() {
        return alerts.enabled
      },
    },
  }
})

const { liveOpenAlertService } = await import('../../src/services/liveOpenAlert.service')

const HOST = '11111111-1111-1111-1111-111111111111'
const STREAM = 'stream-abc'

function recipients(n: number) {
  return Array.from({ length: n }, (_, i) => ({ userId: `u${i}`, token: `t${i}` }))
}

describe('liveOpenAlertService.run', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    redisGet.mockImplementation(async (key: string) =>
      key === `user:active_stream:${HOST}` ? STREAM : null,
    )
    redisSet.mockResolvedValue('OK')
    redisSmembers.mockResolvedValue([])
    userFindUnique.mockResolvedValue({
      username: 'host1',
      firstName: 'Asha',
      lastName: null,
      publicId: 100n,
      defaultPublicId: 100n,
      currentVipPublicId: null,
    })
    sendMulticast.mockImplementation(async (batch: unknown[]) => ({
      successCount: batch.length,
      failureCount: 0,
      results: [],
    }))
  })

  it('skips when the host is no longer on this stream (failed go-live)', async () => {
    redisGet.mockResolvedValue(null)
    expect(await liveOpenAlertService.run(HOST, STREAM)).toEqual({ skipped: 'NOT_LIVE' })
    expect(redisSet).not.toHaveBeenCalled()
    expect(sendMulticast).not.toHaveBeenCalled()
  })

  it('skips inside the cooldown claimed by an earlier stream', async () => {
    redisSet.mockResolvedValue(null)
    redisGet.mockImplementation(async (key: string) =>
      key.startsWith('user:active_stream') ? STREAM : 'older-stream',
    )
    expect(await liveOpenAlertService.run(HOST, STREAM)).toEqual({ skipped: 'COOLDOWN' })
    expect(sendMulticast).not.toHaveBeenCalled()
  })

  it('claims the cooldown with NX + 30 min TTL and sends LIVE_OPEN pushes', async () => {
    queryRaw.mockResolvedValue(recipients(3))
    const result = await liveOpenAlertService.run(HOST, STREAM)

    expect(redisSet).toHaveBeenCalledWith(`live:open_alert:cooldown:${HOST}`, STREAM, 'EX', 1800, 'NX')
    expect(result).toEqual({ sent: 3, failed: 0, recipients: 3 })
    expect(sendMulticast).toHaveBeenCalledWith(
      recipients(3),
      {
        title: 'Asha is live now',
        body: 'Tap to join the live room',
        data: { type: 'LIVE_OPEN', streamId: STREAM, hostUserId: HOST, hostPublicId: '100' },
      },
      { source: 'LIVE_OPEN', campaignId: `live-open-${STREAM}` },
    )
  })

  it('a retry of the same stream passes its own cooldown and skips batches already sent', async () => {
    redisSet.mockResolvedValue(null) // cooldown already held…
    redisGet.mockResolvedValue(STREAM) // …by this very stream
    redisSmembers.mockResolvedValue(['0'])
    queryRaw.mockResolvedValue(recipients(700))

    const result = await liveOpenAlertService.run(HOST, STREAM)

    expect(sendMulticast).toHaveBeenCalledTimes(1)
    expect((sendMulticast.mock.calls[0]![0] as unknown[]).length).toBe(200)
    expect(multiSadd).toHaveBeenCalledWith(`live:open_alert:sent:${STREAM}`, '1')
    expect(result).toEqual({ sent: 200, failed: 0, recipients: 700 })
  })

  it('sends in batches of 500', async () => {
    queryRaw.mockResolvedValue(recipients(1001))
    await liveOpenAlertService.run(HOST, STREAM)
    expect(sendMulticast.mock.calls.map((c) => (c[0] as unknown[]).length)).toEqual([500, 500, 1])
  })

  it('switched off globally: sends nothing and touches no cooldown', async () => {
    alerts.enabled = false
    try {
      expect(await liveOpenAlertService.run(HOST, STREAM)).toEqual({ skipped: 'DISABLED' })
      expect(redisGet).not.toHaveBeenCalled()
      expect(redisSet).not.toHaveBeenCalled()
      expect(sendMulticast).not.toHaveBeenCalled()
    } finally {
      alerts.enabled = true
    }
  })

  it('returns NO_RECIPIENTS without sending', async () => {
    queryRaw.mockResolvedValue([])
    expect(await liveOpenAlertService.run(HOST, STREAM)).toEqual({ skipped: 'NO_RECIPIENTS' })
    expect(sendMulticast).not.toHaveBeenCalled()
  })
})
