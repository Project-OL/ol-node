import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * Host invitation: the admin switch for what the app's invitee table "Earning" column
 * (GET /invitation/invitees `earnings`) shows. Admin views always keep the invitee's receiving.
 */

const listByInviter = vi.fn()
const paidRewardsForInvitees = vi.fn()
const receivedPointsForInvitees = vi.fn()
const summaryForInviter = vi.fn()
const getConfig = vi.fn()

vi.mock('../../src/config/database', () => ({
  prisma: {},
  prismaRead: {
    user: { findUnique: vi.fn(async () => ({ id: 'inviter-1' })) },
    hostInvitation: { findUnique: vi.fn(async () => null) },
  },
}))
vi.mock('../../src/queues/host-invitation.queue', () => ({
  enqueueHostInvitationEvaluation: vi.fn(),
  clearHostInvitationPending: vi.fn(),
  markHostInvitationPending: vi.fn(),
}))
vi.mock('../../src/repositories/hostInvitation.repository', () => ({
  hostInvitationRepository: {
    listByInviter,
    paidRewardsForInvitees,
    receivedPointsForInvitees,
    summaryForInviter,
  },
}))
vi.mock('../../src/services/stableDevice.service', () => ({
  parseStableDeviceId: vi.fn(),
  stableDeviceService: {},
}))

const { hostInvitationService } = await import('../../src/services/host-invitation.service')
const realConfig = await vi.importActual<
  typeof import('../../src/services/hostInvitationConfig.service')
>('../../src/services/hostInvitationConfig.service')
const { HOST_INVITATION_TASKS } = await import('../../src/config/host-invitation')

function config(appEarningsColumn: 'INVITEE_RECEIVED' | 'INVITER_REWARD') {
  return {
    enabled: true,
    liveDailyCapMinutes: 180,
    taskRewards: Object.fromEntries(
      HOST_INVITATION_TASKS.map((t) => [t.key, t.rewardPoints.toString()]),
    ),
    defaultTaskRewards: {},
    maxRewardPointsPerInvite: '0',
    appEarningsColumn,
    updatedAt: new Date(0).toISOString(),
  }
}

const boundAt = new Date('2026-12-01T00:00:00Z')

afterEach(() => {
  vi.restoreAllMocks()
})

beforeEach(() => {
  vi.clearAllMocks()
  listByInviter.mockResolvedValue([
    {
      inviteeUserId: 'invitee-1',
      status: 'ACTIVE',
      statusReason: null,
      boundAt,
      evaluatedAt: null,
      faceVerified: true,
      liveSecondsCapped: 0n,
      receivedPoints: 15000n,
      invitee: {
        id: 'invitee-1',
        username: 'host1',
        firstName: null,
        lastName: null,
        publicId: 123456,
        avatarUrl: null,
        status: 'active',
      },
    },
  ])
  const face = HOST_INVITATION_TASKS.find((t) => t.kind === 'FACE')!
  paidRewardsForInvitees.mockResolvedValue([
    {
      inviteeUserId: 'invitee-1',
      task: face.key,
      pointsAmount: 2500n,
      paidAt: boundAt,
      ledgerEntryId: 'le-1',
    },
  ])
  receivedPointsForInvitees.mockResolvedValue(new Map([['invitee-1', 15400n]]))
  summaryForInviter.mockResolvedValue({
    total: 1,
    counts: { ACTIVE: 1, COMPLETED: 0, INELIGIBLE: 0, VOID: 0 },
    rewardsPaid: 1,
    pointsEarned: 2500n,
  })
})

describe('app invitee list: Earning column switch', () => {
  beforeEach(() => {
    vi.spyOn(realConfig.hostInvitationConfigService, 'getConfig').mockImplementation(getConfig)
  })

  it('INVITEE_RECEIVED (default): earnings = the invitee own receiving', async () => {
    getConfig.mockResolvedValue(config('INVITEE_RECEIVED'))
    const res = await hostInvitationService.listMyInvitees('inviter-1', { limit: 20 })
    expect(res.items[0].earnings).toBe('15400')
    expect(res.items[0].pointsCredited).toBe('2500')
    expect(res).not.toHaveProperty('config')
    expect(res.items[0]).not.toHaveProperty('statusReason')
  })

  it('INVITER_REWARD: earnings = points paid to the inviter for that invitee', async () => {
    getConfig.mockResolvedValue(config('INVITER_REWARD'))
    const res = await hostInvitationService.listMyInvitees('inviter-1', { limit: 20 })
    expect(res.items[0].earnings).toBe('2500')
    expect(res.items[0].pointsCredited).toBe('2500')
    expect(res.items[0].progress.receivedPoints).toBe('15000')
  })

  it('admin user tab keeps the invitee receiving even when the switch is on', async () => {
    getConfig.mockResolvedValue(config('INVITER_REWARD'))
    const res = await hostInvitationService.getAdminUserInvitations('inviter-1', { limit: 20 })
    expect(res.invitees[0].earnings).toBe('15400')
    expect(res).not.toHaveProperty('config')
  })
})

describe('config cache written before the switch existed', () => {
  it('reads as INVITEE_RECEIVED', async () => {
    const { redisClient, RedisKeys } = await import('../../src/config/redis')
    const old = { ...config('INVITEE_RECEIVED') } as Record<string, unknown>
    delete old.appEarningsColumn
    vi.spyOn(redisClient, 'get').mockImplementation(async (k: string) =>
      k === RedisKeys.hostInvitationConfig() ? JSON.stringify(old) : null,
    )
    const cfg = await realConfig.hostInvitationConfigService.getConfig()
    expect(cfg.appEarningsColumn).toBe('INVITEE_RECEIVED')
  })
})
