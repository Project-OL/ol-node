import { describe, expect, it } from 'vitest'
import {
  HOST_INVITATION_MAX_REWARD_POINTS,
  HOST_INVITATION_TASKS,
  buildTaskViews,
  dueTasks,
  hostInvitationRewardIdempotencyKey,
} from '../../src/config/host-invitation'

const H = 3600n
const none = new Set<string>()
const p = (
  o: Partial<{ faceVerified: boolean; liveSecondsCapped: bigint; receivedPoints: bigint }>,
) => ({
  faceVerified: false,
  liveSecondsCapped: 0n,
  receivedPoints: 0n,
  ...o,
})

describe('host invitation task table (spec PDF)', () => {
  it('pays at most 200,000 points ($20) over 10 tasks', () => {
    expect(HOST_INVITATION_TASKS).toHaveLength(10)
    expect(HOST_INVITATION_MAX_REWARD_POINTS).toBe(200_000n)
    const phase1 = HOST_INVITATION_TASKS.filter((t) => t.phase === 1)
    const phase2 = HOST_INVITATION_TASKS.filter((t) => t.phase === 2)
    expect(phase1.reduce((s, t) => s + t.rewardPoints, 0n)).toBe(40_000n)
    expect(phase2.reduce((s, t) => s + t.rewardPoints, 0n)).toBe(160_000n)
  })

  it('live stages are sequential: 14 h, then 60 h more, then 180 h more', () => {
    const live = HOST_INVITATION_TASKS.filter((t) => t.kind === 'LIVE')
    expect(live.map((t) => t.cumulativeTarget)).toEqual([14n * H, 74n * H, 254n * H])
  })

  it('receiving stages are sequential: 100K .. 7M in total', () => {
    const recv = HOST_INVITATION_TASKS.filter((t) => t.kind === 'RECEIVE')
    expect(recv.map((t) => t.cumulativeTarget)).toEqual([
      100_000n,
      400_000n,
      1_000_000n,
      2_000_000n,
      4_000_000n,
      7_000_000n,
    ])
  })

  it('task keys are unique and stable', () => {
    const keys = HOST_INVITATION_TASKS.map((t) => t.key)
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys).toEqual([
      'FACE_VERIFIED',
      'LIVE_14H',
      'LIVE_60H',
      'LIVE_180H',
      'RECEIVE_100K',
      'RECEIVE_300K',
      'RECEIVE_600K',
      'RECEIVE_1M',
      'RECEIVE_2M',
      'RECEIVE_3M',
    ])
  })

  it('idempotency key is per invitee and task', () => {
    expect(hostInvitationRewardIdempotencyKey('u1', 'LIVE_14H')).toBe('host-invite:u1:LIVE_14H')
  })
})

describe('dueTasks', () => {
  it('nothing is due with no progress', () => {
    expect(dueTasks(p({}), none)).toEqual([])
  })

  it('300K received pays only the 100K stage (the next needs 400K in total)', () => {
    expect(dueTasks(p({ receivedPoints: 300_000n }), none).map((t) => t.key)).toEqual([
      'RECEIVE_100K',
    ])
    expect(dueTasks(p({ receivedPoints: 399_999n }), none).map((t) => t.key)).toEqual([
      'RECEIVE_100K',
    ])
    expect(dueTasks(p({ receivedPoints: 400_000n }), none).map((t) => t.key)).toEqual([
      'RECEIVE_100K',
      'RECEIVE_300K',
    ])
  })

  it('one big jump pays every stage it crosses', () => {
    expect(dueTasks(p({ receivedPoints: 7_000_000n }), none)).toHaveLength(6)
  })

  it('already-paid tasks are never due again', () => {
    const paid = new Set(['FACE_VERIFIED', 'LIVE_14H'])
    const due = dueTasks(p({ faceVerified: true, liveSecondsCapped: 80n * H }), paid)
    expect(due.map((t) => t.key)).toEqual(['LIVE_60H'])
  })

  it('14 h live is exactly the first live target', () => {
    expect(dueTasks(p({ liveSecondsCapped: 14n * H - 1n }), none)).toEqual([])
    expect(dueTasks(p({ liveSecondsCapped: 14n * H }), none).map((t) => t.key)).toEqual([
      'LIVE_14H',
    ])
  })
})

describe('buildTaskViews', () => {
  it('shows progress inside the current stage and what remains', () => {
    const views = buildTaskViews(p({ receivedPoints: 250_000n }), new Map())
    const s100 = views.find((v) => v.task === 'RECEIVE_100K')!
    const s300 = views.find((v) => v.task === 'RECEIVE_300K')!
    const s600 = views.find((v) => v.task === 'RECEIVE_600K')!
    expect(s100).toMatchObject({ achieved: true, stageProgress: '100000', remaining: '0' })
    expect(s300).toMatchObject({
      achieved: false,
      stageProgress: '150000',
      remaining: '150000',
      progressPercent: 50,
    })
    expect(s600).toMatchObject({ achieved: false, stageProgress: '0', remaining: '600000' })
  })

  it('marks credited tasks', () => {
    const paidAt = new Date('2026-11-27T00:00:00Z')
    const views = buildTaskViews(
      p({ faceVerified: true }),
      new Map([['FACE_VERIFIED', { paidAt, ledgerEntryId: 'l1' }]]),
    )
    expect(views[0]).toMatchObject({
      task: 'FACE_VERIFIED',
      achieved: true,
      credited: true,
      creditedAt: paidAt.toISOString(),
      ledgerEntryId: 'l1',
      unit: 'boolean',
    })
  })
})
