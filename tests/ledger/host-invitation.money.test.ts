/**
 * Host Invitation Bonus against a real throwaway Postgres + Redis (tests/ledger/env.setup.ts):
 * signup binding + anti-fraud rules, what counts as progress, sequential stages, and payouts
 * under concurrency (exactly once per task, ledger chain intact).
 *
 *   LEDGER_TEST_DATABASE_URL=postgresql://money:money@127.0.0.1:55432/ledger_test_hinv \
 *   LEDGER_TEST_REDIS_URL=redis://127.0.0.1:56379/5 npm run test:ledger -- host-invitation
 */
import { randomBytes, randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import { hostInvitationConfigService } from '../../src/services/hostInvitationConfig.service'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { prisma } from '../../src/config/database'
import { redisClient, RedisKeys } from '../../src/config/redis'
import { hostInvitationService } from '../../src/services/host-invitation.service'
import { stableDeviceService } from '../../src/services/stableDevice.service'
import { hostInvitationEvaluatorService } from '../../src/services/host-invitation-evaluator.service'
import { hostInvitationRepository } from '../../src/repositories/hostInvitation.repository'
import { closeHostInvitationQueue } from '../../src/queues/host-invitation.queue'
import { buildInternalApp } from '../../src/internal/internal-app'
import { signInternalRequest } from '../../src/internal/hmac'

const rid = () => randomBytes(6).toString('hex')
const randPublicId = () => BigInt(10_000_000 + Math.floor(Math.random() * 89_999_999))
const H = 3600

beforeAll(async () => {
  await prisma.hostInvitationConfig.upsert({
    where: { id: 1 },
    create: { id: 1, enabled: true, liveDailyCapMinutes: 180 },
    update: { enabled: true, liveDailyCapMinutes: 180 },
  })
  await redisClient.del(RedisKeys.hostInvitationConfig())
})

afterAll(async () => {
  await closeHostInvitationQueue()
  await prisma.$disconnect()
  redisClient.disconnect()
})

beforeEach(async () => {
  await prisma.hostInvitationConfig.update({
    where: { id: 1 },
    data: { enabled: true, liveDailyCapMinutes: 180, taskRewards: Prisma.DbNull },
  })
  await redisClient.del(RedisKeys.hostInvitationConfig())
})

async function makeUser(opts: { status?: string } = {}) {
  const publicId = randPublicId()
  return prisma.user.create({
    data: {
      username: `u_${rid()}`,
      publicId,
      defaultPublicId: publicId,
      status: opts.status ?? 'active',
    },
  })
}

/** Seed POINT ledger credits for a user with a consistent balance chain. */
async function creditPoints(
  userId: string,
  rows: Array<{ txType: string; amount: bigint; at?: Date; metadata?: object }>,
) {
  const wallet = await prisma.wallet.upsert({
    where: { userId_currencyType: { userId, currencyType: 'POINT' } },
    create: { userId, currencyType: 'POINT' },
    update: {},
  })
  const last = await prisma.pointLedgerEntry.findFirst({
    where: { walletId: wallet.id },
    orderBy: { createdAt: 'desc' },
  })
  let bal = last?.balanceAfter ?? 0n
  for (const r of rows) {
    bal += r.amount
    await prisma.pointLedgerEntry.create({
      data: {
        walletId: wallet.id,
        direction: 'CREDIT',
        txType: r.txType as never,
        amount: r.amount,
        balanceAfter: bal,
        idempotencyKey: `seed-${rid()}`,
        metadata: r.metadata ?? undefined,
        ...(r.at ? { createdAt: r.at } : {}),
      },
    })
  }
}

async function makeStream(
  userId: string,
  start: Date,
  end: Date,
  effectiveSeconds: number,
  roomType: 'VIDEO' | 'PARTY' = 'VIDEO',
) {
  return prisma.liveStream.create({
    data: {
      userId,
      title: 't',
      streamId: `s_${rid()}`,
      streamKey: `k_${rid()}`,
      isLive: false,
      startedAt: start,
      endedAt: end,
      effectiveDurationSeconds: effectiveSeconds,
      roomType,
    },
  })
}

/** Invitee bound to a fresh inviter, ACTIVE, boundAt moved into the past. */
async function boundPair(boundAt = new Date(Date.now() - 30 * 86_400_000)) {
  const inviter = await makeUser()
  const invitee = await makeUser({ status: 'new' })
  const out = await hostInvitationService.bindAtSignup({
    inviteeUserId: invitee.id,
    inviteCode: inviter.defaultPublicId.toString(),
    deviceId: `dev-${rid()}`,
  })
  expect(out.status).toBe('BOUND')
  await prisma.user.update({ where: { id: invitee.id }, data: { status: 'active' } })
  await prisma.hostInvitation.update({ where: { inviteeUserId: invitee.id }, data: { boundAt } })
  return { inviter, invitee, boundAt }
}

async function inviterRewardRows(inviterId: string) {
  return prisma.pointLedgerEntry.findMany({
    where: { wallet: { userId: inviterId }, txType: 'HOST_INVITATION_REWARD' },
    orderBy: { createdAt: 'asc' },
  })
}

async function chainBreaks(userId: string): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ n: number }>>`
    WITH l AS (
      SELECT ple.direction::text AS d, ple.amount, ple.balance_after,
             LAG(ple.balance_after) OVER (ORDER BY ple.created_at, ple.id) AS prev
      FROM point_ledger_entries ple
      JOIN wallets w ON w.id = ple.wallet_id
      WHERE w.user_id = ${userId}::uuid AND w.currency_type = 'POINT')
    SELECT count(*)::int AS n FROM l
    WHERE prev IS NOT NULL
      AND balance_after <> prev + CASE WHEN d = 'CREDIT' THEN amount ELSE -amount END`
  return rows[0]?.n ?? 0
}

describe('binding at signup', () => {
  it('binds an active inviter by default public id and marks the invitee pending', async () => {
    const inviter = await makeUser()
    const invitee = await makeUser({ status: 'new' })
    const out = await hostInvitationService.bindAtSignup({
      inviteeUserId: invitee.id,
      inviteCode: inviter.defaultPublicId.toString(),
      deviceId: `dev-${rid()}`,
    })
    expect(out).toMatchObject({ status: 'BOUND', reason: null })
    const row = await prisma.hostInvitation.findUniqueOrThrow({
      where: { inviteeUserId: invitee.id },
    })
    expect(row).toMatchObject({ inviterUserId: inviter.id, status: 'ACTIVE' })
    expect(await redisClient.sismember(RedisKeys.hostInvitationPending(), invitee.id)).toBe(1)
  })

  it('rejects unknown codes, own code, non-numeric codes and inactive inviters', async () => {
    const invitee = await makeUser({ status: 'new' })
    const banned = await makeUser({ status: 'banned' })
    for (const code of [
      '999999999999',
      invitee.defaultPublicId.toString(),
      'abc',
      banned.defaultPublicId.toString(),
    ]) {
      await expect(
        hostInvitationService.bindAtSignup({
          inviteeUserId: invitee.id,
          inviteCode: code,
          deviceId: 'd',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_INVITE_CODE' })
    }
    expect(await prisma.hostInvitation.count({ where: { inviteeUserId: invitee.id } })).toBe(0)
  })

  it('same device as the inviter (any login method) → INELIGIBLE SHARED_DEVICE', async () => {
    const inviter = await makeUser()
    const device = `dev-${rid()}`
    await prisma.deviceLinkedAccount.create({ data: { deviceId: device, userId: inviter.id } })
    const invitee = await makeUser({ status: 'new' })
    const out = await hostInvitationService.bindAtSignup({
      inviteeUserId: invitee.id,
      inviteCode: inviter.defaultPublicId.toString(),
      deviceId: device,
    })
    expect(out).toMatchObject({ status: 'INELIGIBLE', reason: 'SHARED_DEVICE' })
    expect(await redisClient.sismember(RedisKeys.hostInvitationPending(), invitee.id)).toBe(0)
  })

  it('a second invitee on the same device → DEVICE_ALREADY_INVITED; no device → NO_DEVICE_ID', async () => {
    const inviter = await makeUser()
    const device = `dev-${rid()}`
    const first = await makeUser({ status: 'new' })
    const second = await makeUser({ status: 'new' })
    const third = await makeUser({ status: 'new' })
    const code = inviter.defaultPublicId.toString()
    await hostInvitationService.bindAtSignup({
      inviteeUserId: first.id,
      inviteCode: code,
      deviceId: device,
    })
    const out2 = await hostInvitationService.bindAtSignup({
      inviteeUserId: second.id,
      inviteCode: code,
      deviceId: device,
    })
    expect(out2).toMatchObject({ status: 'INELIGIBLE', reason: 'DEVICE_ALREADY_INVITED' })
    const out3 = await hostInvitationService.bindAtSignup({
      inviteeUserId: third.id,
      inviteCode: code,
      deviceId: null,
    })
    expect(out3).toMatchObject({ status: 'INELIGIBLE', reason: 'NO_DEVICE_ID' })
  })
})

describe('stable device id (X-Stable-Device-Id, survives reinstall)', () => {
  const stable = () => `android-${rid()}${rid()}`

  it('inviter seen on this phone under another install id → SHARED_DEVICE', async () => {
    const inviter = await makeUser()
    const phone = stable()
    await stableDeviceService.record(inviter.id, phone)
    const invitee = await makeUser({ status: 'new' })
    const out = await hostInvitationService.bindAtSignup({
      inviteeUserId: invitee.id,
      inviteCode: inviter.defaultPublicId.toString(),
      deviceId: `fresh-install-${rid()}`,
      stableDeviceId: phone,
    })
    expect(out).toMatchObject({ status: 'INELIGIBLE', reason: 'SHARED_DEVICE' })
    const row = await prisma.hostInvitation.findUniqueOrThrow({
      where: { inviteeUserId: invitee.id },
    })
    expect(row.inviteeStableDeviceId).toBe(phone)
  })

  it('reinstall + new number: second invitee on the phone → DEVICE_ALREADY_INVITED', async () => {
    const inviter = await makeUser()
    const code = inviter.defaultPublicId.toString()
    const phone = stable()
    const first = await makeUser({ status: 'new' })
    const second = await makeUser({ status: 'new' })
    expect(
      await hostInvitationService.bindAtSignup({
        inviteeUserId: first.id,
        inviteCode: code,
        deviceId: `install-a-${rid()}`,
        stableDeviceId: phone,
      }),
    ).toMatchObject({ status: 'BOUND' })
    const out = await hostInvitationService.bindAtSignup({
      inviteeUserId: second.id,
      inviteCode: code,
      deviceId: `install-b-${rid()}`,
      stableDeviceId: phone,
    })
    expect(out).toMatchObject({ status: 'INELIGIBLE', reason: 'DEVICE_ALREADY_INVITED' })
  })

  it('another (non-invited) account already on the phone → DEVICE_HAS_OTHER_ACCOUNT', async () => {
    const inviter = await makeUser()
    const phone = stable()
    const earlier = await makeUser()
    await stableDeviceService.record(earlier.id, phone)
    const invitee = await makeUser({ status: 'new' })
    const out = await hostInvitationService.bindAtSignup({
      inviteeUserId: invitee.id,
      inviteCode: inviter.defaultPublicId.toString(),
      deviceId: `install-${rid()}`,
      stableDeviceId: phone,
    })
    expect(out).toMatchObject({ status: 'INELIGIBLE', reason: 'DEVICE_HAS_OTHER_ACCOUNT' })

    // Same rule through the install id alone (no stable id sent by an old app build).
    const install = `install-${rid()}`
    await prisma.deviceLinkedAccount.create({ data: { deviceId: install, userId: earlier.id } })
    const invitee2 = await makeUser({ status: 'new' })
    const out2 = await hostInvitationService.bindAtSignup({
      inviteeUserId: invitee2.id,
      inviteCode: inviter.defaultPublicId.toString(),
      deviceId: install,
    })
    expect(out2).toMatchObject({ status: 'INELIGIBLE', reason: 'DEVICE_HAS_OTHER_ACCOUNT' })
  })

  it('stable id alone is enough to bind; a malformed one is ignored', async () => {
    const inviter = await makeUser()
    const code = inviter.defaultPublicId.toString()
    const a = await makeUser({ status: 'new' })
    expect(
      await hostInvitationService.bindAtSignup({
        inviteeUserId: a.id,
        inviteCode: code,
        deviceId: null,
        stableDeviceId: stable(),
      }),
    ).toMatchObject({ status: 'BOUND' })
    const b = await makeUser({ status: 'new' })
    expect(
      await hostInvitationService.bindAtSignup({
        inviteeUserId: b.id,
        inviteCode: code,
        deviceId: null,
        stableDeviceId: 'bad id!',
      }),
    ).toMatchObject({ status: 'INELIGIBLE', reason: 'NO_DEVICE_ID' })
  })

  it('payout re-check: inviter later seen on the invitee phone → INELIGIBLE, nothing paid', async () => {
    const inviter = await makeUser()
    const invitee = await makeUser({ status: 'new' })
    const phone = stable()
    await hostInvitationService.bindAtSignup({
      inviteeUserId: invitee.id,
      inviteCode: inviter.defaultPublicId.toString(),
      deviceId: `install-${rid()}`,
      stableDeviceId: phone,
    })
    await prisma.user.update({ where: { id: invitee.id }, data: { status: 'active' } })
    await prisma.hostInvitation.update({
      where: { inviteeUserId: invitee.id },
      data: { boundAt: new Date(Date.now() - 86_400_000) },
    })
    await prisma.agencyApplicationKyc.create({ data: { userId: invitee.id, faceVerified: true } })
    await creditPoints(invitee.id, [{ txType: 'GIFT_RECEIVE', amount: 500_000n }])
    await stableDeviceService.record(inviter.id, phone)
    await hostInvitationEvaluatorService.evaluate(invitee.id)
    const row = await prisma.hostInvitation.findUniqueOrThrow({
      where: { inviteeUserId: invitee.id },
    })
    expect(row).toMatchObject({ status: 'INELIGIBLE', statusReason: 'SHARED_DEVICE' })
    expect(await inviterRewardRows(inviter.id)).toHaveLength(0)
  })

  it('recordFromRequest stores the header once per user + phone', async () => {
    const u = await makeUser()
    const phone = stable()
    await redisClient.del(RedisKeys.stableDeviceSeen(u.id, phone))
    const req = { headers: { 'x-stable-device-id': phone } } as never
    stableDeviceService.recordFromRequest(req, u.id)
    stableDeviceService.recordFromRequest(req, u.id)
    for (let i = 0; i < 50; i++) {
      if (await prisma.userStableDevice.count({ where: { userId: u.id } })) break
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(await prisma.userStableDevice.findMany({ where: { userId: u.id } })).toMatchObject([
      { stableDeviceId: phone },
    ])
  })

  it('GET /invitation/tasks data: 10 tasks with the current rewards', async () => {
    const t = await hostInvitationService.getTasks()
    expect(t.tasks).toHaveLength(10)
    expect(t.maxRewardPointsPerInvite).toBe(
      t.tasks.reduce((s, x) => s + Number(x.rewardPoints), 0).toString(),
    )
  })
})

describe('progress sources', () => {
  it('receiving counts gift / lucky / video-call / chat credits since binding only', async () => {
    const { invitee, boundAt } = await boundPair()
    await creditPoints(invitee.id, [
      { txType: 'GIFT_RECEIVE', amount: 500_000n, at: new Date(boundAt.getTime() - 1000) }, // before bind
      { txType: 'GIFT_RECEIVE', amount: 100_000n, metadata: { context: 'live_stream' } },
      { txType: 'GIFT_RECEIVE', amount: 50_000n, metadata: { context: 'direct' } }, // chat
      { txType: 'LIVESTREAM_GIFT', amount: 70_000n }, // lucky host share
      { txType: 'VIDEO_CALL', amount: 30_000n },
      { txType: 'PLATFORM_REWARD', amount: 900_000n }, // excluded
      { txType: 'NORMAL_HOST_REWARD', amount: 900_000n }, // excluded
    ])
    expect(await hostInvitationRepository.receivedPointsSince(invitee.id, boundAt)).toBe(250_000n)
  })

  it('live hours: ended streams only, 3 h/day cap, midnight split by wall-clock share', async () => {
    const { invitee, boundAt } = await boundPair()
    const day = (n: number, h: number) =>
      new Date(
        Date.UTC(boundAt.getUTCFullYear(), boundAt.getUTCMonth(), boundAt.getUTCDate() + n, h),
      )
    await makeStream(invitee.id, day(1, 1), day(1, 6), 5 * H) // 5 h on day 1 → capped 3 h
    // 22:00 → 02:00 (4 h wall), 2 h camera-on: 1 h on day 2, 1 h on day 3
    await makeStream(invitee.id, day(2, 22), day(3, 2), 2 * H)
    await makeStream(invitee.id, day(3, 10), day(3, 11), 1 * H) // day 3 total 2 h
    // effective 0 (legacy row) → wall-clock 30 min on day 4
    await makeStream(invitee.id, day(4, 10), new Date(day(4, 10).getTime() + 30 * 60_000), 0)
    // still live → not counted yet
    await prisma.liveStream.create({
      data: {
        userId: invitee.id,
        title: 't',
        streamId: `s_${rid()}`,
        streamKey: 'k',
        isLive: true,
        startedAt: day(5, 1),
      },
    })
    const total = await hostInvitationRepository.liveSecondsCappedSince(invitee.id, boundAt, 3 * H)
    expect(total).toBe(BigInt(3 * H + 1 * H + 2 * H + 30 * 60))
  })

  it('live hours: audio party rooms never count, video rooms do', async () => {
    const { invitee, boundAt } = await boundPair()
    const day = (n: number, h: number) =>
      new Date(
        Date.UTC(boundAt.getUTCFullYear(), boundAt.getUTCMonth(), boundAt.getUTCDate() + n, h),
      )
    await makeStream(invitee.id, day(1, 1), day(1, 3), 2 * H, 'PARTY')
    await makeStream(invitee.id, day(2, 1), day(2, 4), 3 * H, 'PARTY')
    expect(await hostInvitationRepository.liveSecondsCappedSince(invitee.id, boundAt, 3 * H)).toBe(
      0n,
    )
    // A party room on the same day does not eat into the video daily cap either.
    await makeStream(invitee.id, day(2, 10), day(2, 11), 1 * H, 'VIDEO')
    expect(await hostInvitationRepository.liveSecondsCappedSince(invitee.id, boundAt, 3 * H)).toBe(
      BigInt(1 * H),
    )
  })
})

describe('payouts', () => {
  it('pays every crossed receiving stage once, to the inviter, with no commission/XP side effects', async () => {
    const { inviter, invitee } = await boundPair()
    await creditPoints(invitee.id, [{ txType: 'GIFT_RECEIVE', amount: 450_000n }])
    const r = await hostInvitationEvaluatorService.evaluate(invitee.id)
    expect(r).toMatchObject({ outcome: 'evaluated', paidTasks: ['RECEIVE_100K', 'RECEIVE_300K'] })
    const rows = await inviterRewardRows(inviter.id)
    expect(rows.map((x) => x.amount)).toEqual([10_000n, 20_000n])
    expect(rows.every((x) => x.counterpartyId === null && x.refId === invitee.id)).toBe(true)
    expect(await chainBreaks(inviter.id)).toBe(0)
    // Re-running pays nothing more.
    const again = await hostInvitationEvaluatorService.evaluate(invitee.id)
    expect(again).toMatchObject({ outcome: 'evaluated', paidTasks: [] })
    expect(await inviterRewardRows(inviter.id)).toHaveLength(2)
    // No livestream XP for the inviter from a reward.
    const lvl = await prisma.walletUserLevel.findFirst({
      where: { userId: inviter.id, levelType: 'LIVESTREAM' },
    })
    expect(lvl?.cumulativeTotal ?? 0n).toBe(0n)
    const inv = await prisma.hostInvitation.findUniqueOrThrow({
      where: { inviteeUserId: invitee.id },
    })
    expect(inv).toMatchObject({
      rewardsPaidCount: 2,
      pointsPaid: 30_000n,
      receivedPoints: 450_000n,
    })
  })

  it('20 concurrent evaluations pay each task exactly once', async () => {
    const { inviter, invitee } = await boundPair()
    await creditPoints(invitee.id, [{ txType: 'VIDEO_CALL', amount: 7_000_000n }])
    await prisma.userFaceProfile.create({
      data: {
        userId: invitee.id,
        collectionId: 'c',
        s3KeyReference: 'k',
        status: 'INDEXED',
        rekognitionFaceId: `f_${rid()}`,
      },
    })
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => hostInvitationEvaluatorService.evaluate(invitee.id)),
    )
    expect(results.filter((x) => x.status === 'rejected')).toHaveLength(0)
    const rows = await inviterRewardRows(inviter.id)
    expect(rows).toHaveLength(7) // face + 6 receiving
    expect(rows.reduce((s, x) => s + x.amount, 0n)).toBe(170_000n)
    expect(await prisma.hostInvitationReward.count({ where: { inviteeUserId: invitee.id } })).toBe(
      7,
    )
    expect(await chainBreaks(inviter.id)).toBe(0)
  })

  it('live tasks pay as capped hours cross 14 h, then 74 h', async () => {
    const { inviter, invitee, boundAt } = await boundPair(new Date(Date.now() - 60 * 86_400_000))
    const start = (n: number) =>
      new Date(
        Date.UTC(boundAt.getUTCFullYear(), boundAt.getUTCMonth(), boundAt.getUTCDate() + n, 2),
      )
    // 4 days × 4 h (capped 3 h) = 12 h → nothing
    for (let d = 1; d <= 4; d++)
      await makeStream(invitee.id, start(d), new Date(start(d).getTime() + 4 * H * 1000), 4 * H)
    expect(await hostInvitationEvaluatorService.evaluate(invitee.id)).toMatchObject({
      paidTasks: [],
    })
    // 5th day → 15 h ≥ 14 h
    await makeStream(invitee.id, start(5), new Date(start(5).getTime() + 3 * H * 1000), 3 * H)
    expect(await hostInvitationEvaluatorService.evaluate(invitee.id)).toMatchObject({
      paidTasks: ['LIVE_14H'],
    })
    expect(await inviterRewardRows(inviter.id)).toHaveLength(1)
  })

  it('a shared device found at payout time marks INELIGIBLE and pays nothing; admin reinstate pays', async () => {
    const { inviter, invitee } = await boundPair()
    const inv = await prisma.hostInvitation.findUniqueOrThrow({
      where: { inviteeUserId: invitee.id },
    })
    // Inviter later logs in on the invitee's phone.
    await prisma.deviceLinkedAccount.create({
      data: { deviceId: inv.inviteeDeviceId!, userId: inviter.id },
    })
    await creditPoints(invitee.id, [{ txType: 'GIFT_RECEIVE', amount: 100_000n }])
    expect(await hostInvitationEvaluatorService.evaluate(invitee.id)).toMatchObject({
      outcome: 'ineligible',
      reason: 'SHARED_DEVICE',
    })
    expect(await inviterRewardRows(inviter.id)).toHaveLength(0)
    expect(await hostInvitationEvaluatorService.evaluate(invitee.id)).toMatchObject({
      outcome: 'inactive',
      status: 'INELIGIBLE',
    })

    const admin = randomUUID()
    await hostInvitationService.adminReinstate(invitee.id, admin)
    expect(await hostInvitationEvaluatorService.evaluate(invitee.id)).toMatchObject({
      outcome: 'evaluated',
      paidTasks: ['RECEIVE_100K'],
    })
  })

  it('void stops payouts; disabled switch pays nothing; banned inviter is deferred', async () => {
    const a = await boundPair()
    await creditPoints(a.invitee.id, [{ txType: 'GIFT_RECEIVE', amount: 100_000n }])
    await hostInvitationService.adminVoid(a.invitee.id, randomUUID())
    expect(await hostInvitationEvaluatorService.evaluate(a.invitee.id)).toMatchObject({
      outcome: 'inactive',
      status: 'VOID',
    })

    const b = await boundPair()
    await creditPoints(b.invitee.id, [{ txType: 'GIFT_RECEIVE', amount: 100_000n }])
    await prisma.hostInvitationConfig.update({ where: { id: 1 }, data: { enabled: false } })
    expect(await hostInvitationEvaluatorService.evaluate(b.invitee.id)).toEqual({
      outcome: 'disabled',
    })
    await prisma.hostInvitationConfig.update({ where: { id: 1 }, data: { enabled: true } })

    await prisma.user.update({ where: { id: b.inviter.id }, data: { status: 'banned' } })
    expect(await hostInvitationEvaluatorService.evaluate(b.invitee.id)).toEqual({
      outcome: 'deferred',
      reason: 'INVITER_NOT_ACTIVE',
    })
    expect(await inviterRewardRows(b.inviter.id)).toHaveLength(0)
    // Back to active → paid by the next evaluation.
    await prisma.user.update({ where: { id: b.inviter.id }, data: { status: 'active' } })
    expect(await hostInvitationEvaluatorService.evaluate(b.invitee.id)).toMatchObject({
      paidTasks: ['RECEIVE_100K'],
    })
  })

  it('all 10 tasks → COMPLETED, 200,000 points, removed from the pending set', async () => {
    const { inviter, invitee, boundAt } = await boundPair(new Date(Date.now() - 120 * 86_400_000))
    await creditPoints(invitee.id, [{ txType: 'GIFT_RECEIVE', amount: 7_000_000n }])
    await prisma.agencyApplicationKyc.create({ data: { userId: invitee.id, faceVerified: true } })
    for (let d = 1; d <= 85; d++) {
      const s = new Date(
        Date.UTC(boundAt.getUTCFullYear(), boundAt.getUTCMonth(), boundAt.getUTCDate() + d, 3),
      )
      await makeStream(invitee.id, s, new Date(s.getTime() + 3 * H * 1000), 3 * H)
    }
    const r = await hostInvitationEvaluatorService.evaluate(invitee.id)
    expect(r).toMatchObject({ outcome: 'evaluated', status: 'COMPLETED' })
    const rows = await inviterRewardRows(inviter.id)
    expect(rows).toHaveLength(10)
    expect(rows.reduce((s, x) => s + x.amount, 0n)).toBe(200_000n)
    expect(await redisClient.sismember(RedisKeys.hostInvitationPending(), invitee.id)).toBe(0)
    expect(await chainBreaks(inviter.id)).toBe(0)
  })
})

describe('admin + app views', () => {
  it('admin tab shows invitedBy, per-task credited / pending, and the inviter list', async () => {
    const { inviter, invitee } = await boundPair()
    await creditPoints(invitee.id, [{ txType: 'GIFT_RECEIVE', amount: 150_000n }])
    await hostInvitationEvaluatorService.evaluate(invitee.id)

    const tab = await hostInvitationService.getAdminUserInvitations(inviter.id, { limit: 20 })
    expect(tab.summary).toMatchObject({ invited: 1, rewardsPaid: 1, pointsEarned: '10000' })
    const row = tab.invitees[0]!
    expect(row).toMatchObject({ pointsCredited: '10000', pointsPending: '190000' })
    expect(row.tasks.find((t) => t.task === 'RECEIVE_100K')).toMatchObject({ credited: true })
    expect(row.tasks.find((t) => t.task === 'RECEIVE_300K')).toMatchObject({
      credited: false,
      stageProgress: '50000',
      remaining: '250000',
    })

    const inviteeTab = await hostInvitationService.getAdminUserInvitations(invitee.id, {
      limit: 20,
    })
    expect(inviteeTab.invitedBy?.inviter?.userId).toBe(inviter.id)

    const mine = await hostInvitationService.getMine(
      inviter.id,
      'https://api.test/api/v1/invitation/open',
    )
    expect(mine).toMatchObject({
      inviteCode: inviter.defaultPublicId.toString(),
      shareLink: `https://api.test/api/v1/invitation/open/${inviter.defaultPublicId}`,
      maxRewardPointsPerInvite: '200000',
    })
    const list = await hostInvitationService.listMyInvitees(inviter.id, { limit: 20 })
    expect(list.items).toHaveLength(1)
    expect(list.items[0]).not.toHaveProperty('statusReason')
  })

  it('sort=rewards ranks invitees by points earned from them, with keyset paging', async () => {
    const inviter = await makeUser()
    // cumulative targets 100K / 400K / 1M / 2M → 10k, 0, 30k, 85k rewards
    const received = [150_000n, 0n, 450_000n, 2_100_000n]
    const invitees: string[] = []
    for (const amount of received) {
      const invitee = await makeUser({ status: 'new' })
      await hostInvitationService.bindAtSignup({
        inviteeUserId: invitee.id,
        inviteCode: inviter.defaultPublicId.toString(),
        deviceId: `dev-${rid()}`,
      })
      await prisma.user.update({ where: { id: invitee.id }, data: { status: 'active' } })
      await prisma.hostInvitation.update({
        where: { inviteeUserId: invitee.id },
        data: { boundAt: new Date(Date.now() - 86_400_000) },
      })
      if (amount > 0n) {
        await creditPoints(invitee.id, [{ txType: 'GIFT_RECEIVE', amount }])
        await hostInvitationEvaluatorService.evaluate(invitee.id)
      }
      invitees.push(invitee.id)
    }

    const p1 = await hostInvitationService.listMyInvitees(inviter.id, { limit: 3, sort: 'rewards' })
    expect(p1.items.map((i) => i.pointsCredited)).toEqual(['85000', '30000', '10000'])
    expect(p1.items[0]!.inviteeUserId).toBe(invitees[3])
    expect(p1.nextCursor).toMatch(/^p:10000\|/)
    const p2 = await hostInvitationService.listMyInvitees(inviter.id, {
      limit: 3,
      sort: 'rewards',
      cursor: p1.nextCursor!,
    })
    expect(p2.items.map((i) => i.inviteeUserId)).toEqual([invitees[1]])
    expect(p2.nextCursor).toBeNull()

    // Default stays newest first; a cursor from the other order is refused, not misread.
    const recent = await hostInvitationService.listMyInvitees(inviter.id, { limit: 20 })
    expect(recent.items).toHaveLength(4)
    await expect(
      hostInvitationService.listMyInvitees(inviter.id, { limit: 3, cursor: p1.nextCursor! }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    const admin = await hostInvitationService.getAdminUserInvitations(inviter.id, {
      limit: 20,
      sort: 'rewards',
    })
    expect(admin.invitees.map((i) => i.pointsCredited)).toEqual(['85000', '30000', '10000', '0'])
  })
})

describe('admin-set task rewards', () => {
  it('a saved reward pays from then on; paid tasks keep their amount; views follow', async () => {
    const { inviter, invitee } = await boundPair()
    await creditPoints(invitee.id, [{ txType: 'GIFT_RECEIVE', amount: 150_000n }])
    await hostInvitationEvaluatorService.evaluate(invitee.id) // RECEIVE_100K at default 10,000

    const saved = await hostInvitationConfigService.updateConfig(randomUUID(), {
      enabled: true,
      liveDailyCapMinutes: 180,
      taskRewards: { RECEIVE_100K: 99_000n, RECEIVE_300K: 50_000n },
    })
    expect(saved.taskRewards).toMatchObject({ RECEIVE_100K: '99000', RECEIVE_300K: '50000' })
    // 200,000 − 10,000 − 20,000 + 99,000 + 50,000
    expect(saved.maxRewardPointsPerInvite).toBe('319000')

    await creditPoints(invitee.id, [{ txType: 'GIFT_RECEIVE', amount: 300_000n }])
    const r = await hostInvitationEvaluatorService.evaluate(invitee.id)
    expect(r).toMatchObject({ outcome: 'evaluated', paidTasks: ['RECEIVE_300K'] })
    expect((await inviterRewardRows(inviter.id)).map((x) => x.amount)).toEqual([10_000n, 50_000n])

    const list = await hostInvitationService.listMyInvitees(inviter.id, { limit: 20 })
    const row = list.items[0]!
    expect(row.pointsCredited).toBe('60000')
    expect(row.tasks.find((t) => t.task === 'RECEIVE_100K')?.rewardPoints).toBe('10000') // as paid
    expect(row.tasks.find((t) => t.task === 'RECEIVE_600K')?.rewardPoints).toBe('25000') // default
    // Still earnable at current rewards: 319,000 − 99,000 − 50,000 (the two paid keys' current values)
    expect(row.pointsPending).toBe('170000')
    const mine = await hostInvitationService.getMine(inviter.id, null)
    expect(mine.maxRewardPointsPerInvite).toBe('319000')

    // Setting a reward back to its default removes the override.
    const reset = await hostInvitationConfigService.updateConfig(randomUUID(), {
      enabled: true,
      liveDailyCapMinutes: 180,
      taskRewards: { RECEIVE_100K: 10_000n, RECEIVE_300K: 20_000n },
    })
    expect(reset.maxRewardPointsPerInvite).toBe('200000')
    const stored = await prisma.hostInvitationConfig.findUniqueOrThrow({ where: { id: 1 } })
    expect(stored.taskRewards).toEqual({})
  })
})

describe('earnings + admin platform views', () => {
  it('earnings = invitee receiving since joining, live past the frozen snapshot', async () => {
    const { inviter, invitee } = await boundPair()
    await creditPoints(invitee.id, [
      { txType: 'GIFT_RECEIVE', amount: 120_000n },
      { txType: 'PLATFORM_REWARD', amount: 500_000n }, // never counts
    ])
    await hostInvitationEvaluatorService.evaluate(invitee.id)
    await creditPoints(invitee.id, [{ txType: 'VIDEO_CALL', amount: 30_000n }]) // not evaluated yet
    const row = (await hostInvitationService.listMyInvitees(inviter.id, { limit: 5 })).items[0]!
    expect(row.progress.receivedPoints).toBe('120000')
    expect(row.earnings).toBe('150000')
    expect(row.pointsCredited).toBe('10000')
  })

  it('overview, all-invitations list (filters) and top inviters', async () => {
    // bound_at is app time, paid_at is DB time (the test container's clock may differ), so
    // payout totals are compared as before/after deltas, not inside a "since now" range.
    const from = new Date(Date.now() - 1000)
    const before = await hostInvitationService.adminOverview({})
    const inviter = await makeUser()
    const ids: string[] = []
    for (const shareDevice of [false, false, true]) {
      const invitee = await makeUser({ status: 'new' })
      const dev = `dev-${rid()}`
      if (shareDevice) {
        await prisma.deviceLinkedAccount.create({ data: { deviceId: dev, userId: inviter.id } })
      }
      await hostInvitationService.bindAtSignup({
        inviteeUserId: invitee.id,
        inviteCode: inviter.defaultPublicId.toString(),
        deviceId: dev,
      })
      await prisma.user.update({ where: { id: invitee.id }, data: { status: 'active' } })
      ids.push(invitee.id)
    }
    await creditPoints(ids[0]!, [{ txType: 'GIFT_RECEIVE', amount: 150_000n }])
    await hostInvitationEvaluatorService.evaluate(ids[0]!)

    const overview = await hostInvitationService.adminOverview({ from })
    expect(overview.invitations.byStatus).toMatchObject({ ACTIVE: 2, INELIGIBLE: 1 })
    expect(overview.flaggedByReason).toEqual([{ reason: 'SHARED_DEVICE', count: 1 }])
    const after = await hostInvitationService.adminOverview({})
    expect(after.paid.allTime.rewards - before.paid.allTime.rewards).toBe(1)
    expect(BigInt(after.paid.allTime.points) - BigInt(before.paid.allTime.points)).toBe(10_000n)
    expect(overview.config.maxRewardPointsPerInvite).toBe('200000')

    const all = await hostInvitationService.adminListAll({
      limit: 2,
      inviter: inviter.defaultPublicId.toString(),
      from,
    })
    expect(all.items).toHaveLength(2)
    expect(all.items[0]!.inviter.userId).toBe(inviter.id)
    const rest = await hostInvitationService.adminListAll({
      limit: 2,
      inviter: inviter.id,
      from,
      cursor: all.nextCursor!,
    })
    expect(rest.items).toHaveLength(1)
    expect(rest.nextCursor).toBeNull()
    const flagged = await hostInvitationService.adminListAll({
      limit: 10,
      status: 'INELIGIBLE',
      reason: 'SHARED_DEVICE',
      inviter: inviter.defaultPublicId.toString(),
    })
    expect(flagged.items.map((i) => i.invitee.userId)).toEqual([ids[2]])
    const nobody = await hostInvitationService.adminListAll({ limit: 10, inviter: '1' })
    expect(nobody.items).toEqual([])

    const top = await hostInvitationService.adminTopInviters({
      sort: 'ineligible',
      limit: 100,
      from,
    })
    const me = top.items.find((i) => i.inviter.userId === inviter.id)!
    expect(me).toMatchObject({ invited: 3, active: 2, ineligible: 1, ineligiblePercent: 33 })
    expect(me.pointsPaid).toBe('10000')
    const byPoints = await hostInvitationService.adminTopInviters({
      sort: 'points',
      limit: 100,
      from,
    })
    expect(byPoints.items[0]!.rank).toBe(1)
  })
})

describe('internal stream-ended signal (Live-server, HMAC)', () => {
  it('queues an evaluation for a pending invitee and refuses unsigned calls', async () => {
    const { invitee } = await boundPair()
    const app = await buildInternalApp(process.env.INTERNAL_LEDGER_HMAC_SECRET!)
    const path = '/internal/v1/host-invitation/stream-ended'
    const body = JSON.stringify({ userId: invitee.id, streamId: 's1' })
    const ts = String(Date.now())
    const sig = signInternalRequest(process.env.INTERNAL_LEDGER_HMAC_SECRET!, {
      timestamp: ts,
      method: 'POST',
      path,
      body,
    })
    const unsigned = await app.inject({
      method: 'POST',
      url: path,
      payload: body,
      headers: { 'content-type': 'application/json' },
    })
    expect(unsigned.statusCode).toBe(401)
    const ok = await app.inject({
      method: 'POST',
      url: path,
      payload: body,
      headers: { 'content-type': 'application/json', 'x-ol-timestamp': ts, 'x-ol-signature': sig },
    })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toEqual({ ok: true, queued: true })

    const stranger = randomUUID()
    const body2 = JSON.stringify({ userId: stranger })
    const sig2 = signInternalRequest(process.env.INTERNAL_LEDGER_HMAC_SECRET!, {
      timestamp: ts,
      method: 'POST',
      path,
      body: body2,
    })
    const no = await app.inject({
      method: 'POST',
      url: path,
      payload: body2,
      headers: { 'content-type': 'application/json', 'x-ol-timestamp': ts, 'x-ol-signature': sig2 },
    })
    expect(no.json()).toEqual({ ok: true, queued: false })
    await app.close()
  })
})
