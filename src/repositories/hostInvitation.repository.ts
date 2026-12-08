import { Prisma, type HostInvitationStatus } from '@prisma/client'
import { prisma, prismaRead } from '../config/database'
import { HOST_INVITATION_RECEIVING_TX_TYPES } from '../config/host-invitation'

type Db = Prisma.TransactionClient | typeof prisma

export type InviterLookup = {
  id: string
  status: string
  publicId: bigint
  defaultPublicId: bigint
}

const INVITER_SELECT = {
  id: true,
  status: true,
  publicId: true,
  defaultPublicId: true,
} as const

export const hostInvitationRepository = {
  /**
   * Resolve an invite code to a user. Priority: default (permanent) public id, then current
   * public id, then VIP public id, so a code always resolves to one user even if a VIP number
   * equals someone else's default id. Primary DB: the result decides who gets paid.
   */
  async findUserByInviteCode(code: bigint): Promise<InviterLookup | null> {
    const byDefault = await prisma.user.findUnique({
      where: { defaultPublicId: code },
      select: INVITER_SELECT,
    })
    if (byDefault) return byDefault
    const byPublic = await prisma.user.findUnique({
      where: { publicId: code },
      select: INVITER_SELECT,
    })
    if (byPublic) return byPublic
    return prisma.user.findUnique({ where: { currentVipPublicId: code }, select: INVITER_SELECT })
  },

  /**
   * First device id used by BOTH users (any linked account, device registry row, or session,
   * revoked ones included), or null. `extraDeviceIdsForB` adds devices B is using right now
   * that may not be recorded yet (the signup device). This is the same-device rule: it holds
   * however each account was created (phone, email, Google, Apple...).
   */
  async findSharedDevice(
    userA: string,
    userB: string,
    extraDeviceIdsForB: string[] = [],
    db: Db = prisma,
  ): Promise<string | null> {
    const extras = extraDeviceIdsForB.filter((d) => d.trim() !== '')
    const rows = await db.$queryRaw<Array<{ device_id: string }>>`
      WITH a AS (
        SELECT device_id FROM device_linked_accounts WHERE user_id = ${userA}::uuid
        UNION SELECT device_id FROM device_registry WHERE user_id = ${userA}::uuid
        UNION SELECT device_id FROM sessions WHERE user_id = ${userA}::uuid
      ), b AS (
        SELECT device_id FROM device_linked_accounts WHERE user_id = ${userB}::uuid
        UNION SELECT device_id FROM device_registry WHERE user_id = ${userB}::uuid
        UNION SELECT device_id FROM sessions WHERE user_id = ${userB}::uuid
        UNION SELECT unnest(${extras}::text[])
      )
      SELECT a.device_id FROM a INNER JOIN b ON b.device_id = a.device_id
      WHERE btrim(a.device_id) <> ''
      LIMIT 1
    `
    return rows[0]?.device_id ?? null
  },

  /** Another invitee already signed up on this device (one invitation per device). */
  async findOtherInviteeOnDevice(
    deviceId: string,
    inviteeUserId: string,
    db: Db = prisma,
  ): Promise<string | null> {
    const row = await db.hostInvitation.findFirst({
      where: { inviteeDeviceId: deviceId, inviteeUserId: { not: inviteeUserId } },
      select: { inviteeUserId: true },
    })
    return row?.inviteeUserId ?? null
  },

  /**
   * Bind at signup. A user still completing their profile may retry with a different code, so
   * the row is replaced while no reward has been paid (impossible before the profile exists).
   */
  async upsertForSignup(data: {
    inviteeUserId: string
    inviterUserId: string
    inviteCode: string
    status: HostInvitationStatus
    statusReason: string | null
    inviteeDeviceId: string | null
  }) {
    const now = new Date()
    const fields = {
      inviterUserId: data.inviterUserId,
      inviteCode: data.inviteCode,
      status: data.status,
      statusReason: data.statusReason,
      statusChangedAt: data.status === 'ACTIVE' ? null : now,
      inviteeDeviceId: data.inviteeDeviceId,
      boundAt: now,
    }
    return prisma.hostInvitation.upsert({
      where: { inviteeUserId: data.inviteeUserId },
      create: { inviteeUserId: data.inviteeUserId, ...fields },
      update: fields,
    })
  },

  async findByInvitee(inviteeUserId: string, db: Db = prisma) {
    return db.hostInvitation.findUnique({ where: { inviteeUserId } })
  },

  /** Row lock: every payout for one invitee serializes on it. */
  async lockByInvitee(tx: Prisma.TransactionClient, inviteeUserId: string) {
    const rows = await tx.$queryRaw<
      Array<{ status: HostInvitationStatus; inviter_user_id: string }>
    >`
      SELECT status, inviter_user_id FROM host_invitations
      WHERE invitee_user_id = ${inviteeUserId}::uuid
      FOR UPDATE
    `
    return rows[0] ?? null
  },

  async paidRewards(inviteeUserId: string, db: Db = prisma) {
    return db.hostInvitationReward.findMany({
      where: { inviteeUserId },
      select: { task: true, pointsAmount: true, paidAt: true, ledgerEntryId: true },
    })
  },

  async paidRewardsForInvitees(inviteeUserIds: string[]) {
    if (inviteeUserIds.length === 0) return []
    return prismaRead.hostInvitationReward.findMany({
      where: { inviteeUserId: { in: inviteeUserIds } },
      select: {
        inviteeUserId: true,
        task: true,
        pointsAmount: true,
        paidAt: true,
        ledgerEntryId: true,
      },
    })
  },

  /**
   * Camera-on live seconds since `since`, each UTC day capped at `dailyCapSeconds`.
   * VIDEO rooms only: audio party rooms (room_type 'PARTY') never count (product decision
   * 2026-12-08, same filter as every other live-time sum, see utils/live-room-type.ts).
   * Only ended streams count (a running stream counts when it ends). Per stream: the
   * effective (camera-on) seconds Live-server stored at end, falling back to wall-clock when
   * that column was left 0 (same rule as effectiveSecondsForSession). A stream that crosses
   * midnight is split across the days in proportion to its wall-clock time on each.
   * Columns are UTC `timestamp`, so date_trunc('day') is the UTC day.
   */
  async liveSecondsCappedSince(
    userId: string,
    since: Date,
    dailyCapSeconds: number,
    db: Db = prisma,
  ): Promise<bigint> {
    const rows = await db.$queryRaw<Array<{ total: bigint | null }>>`
      WITH s AS (
        SELECT started_at, ended_at,
          CASE WHEN effective_duration_seconds > 0 THEN effective_duration_seconds::numeric
               ELSE EXTRACT(EPOCH FROM (ended_at - started_at)) END AS eff,
          EXTRACT(EPOCH FROM (ended_at - started_at)) AS gross
        FROM live_streams
        WHERE user_id = ${userId}::uuid
          AND room_type = 'VIDEO'
          AND is_live = false
          AND started_at IS NOT NULL
          AND ended_at IS NOT NULL
          AND ended_at > started_at
          AND started_at >= ${since}
      ),
      per_day AS (
        SELECT d.day,
          SUM(
            s.eff * EXTRACT(EPOCH FROM (LEAST(s.ended_at, d.day + interval '1 day')
                                       - GREATEST(s.started_at, d.day))) / s.gross
          ) AS sec
        FROM s
        CROSS JOIN LATERAL generate_series(
          date_trunc('day', s.started_at),
          date_trunc('day', s.ended_at - interval '1 millisecond'),
          interval '1 day'
        ) AS d(day)
        GROUP BY d.day
      )
      SELECT COALESCE(SUM(FLOOR(LEAST(sec, ${dailyCapSeconds}::numeric))), 0)::bigint AS total
      FROM per_day
    `
    return rows[0]?.total ?? 0n
  },

  /**
   * Points the user received since `since`: gift credits from live, lucky, video-call and chat
   * gifts (self-gifts included: coins were spent) plus video-call minute charges. Platform
   * rewards, commissions and transfers are other tx types. Gross credits: refund clawbacks
   * are not subtracted (scope to be decided by product).
   */
  async receivedPointsSince(userId: string, since: Date, db: Db = prisma): Promise<bigint> {
    const types = [...HOST_INVITATION_RECEIVING_TX_TYPES]
    const rows = await db.$queryRaw<Array<{ total: bigint | null }>>`
      SELECT COALESCE(SUM(ple.amount), 0)::bigint AS total
      FROM point_ledger_entries ple
      WHERE ple.wallet_id = (
          SELECT w.id FROM wallets w
          WHERE w.user_id = ${userId}::uuid AND w.currency_type = 'POINT'
        )
        AND ple.direction = 'CREDIT'
        AND ple.tx_type = ANY(${types}::"PointTxType"[])
        AND ple.created_at >= ${since}
    `
    return rows[0]?.total ?? 0n
  },

  async updateSnapshot(
    inviteeUserId: string,
    data: {
      faceVerified: boolean
      liveSecondsCapped: bigint
      receivedPoints: bigint
      rewardsPaidCount?: number
      pointsPaid?: bigint
      status?: HostInvitationStatus
      statusReason?: string | null
    },
    db: Db = prisma,
  ) {
    const now = new Date()
    return db.hostInvitation.update({
      where: { inviteeUserId },
      data: {
        faceVerified: data.faceVerified,
        liveSecondsCapped: data.liveSecondsCapped,
        receivedPoints: data.receivedPoints,
        evaluatedAt: now,
        ...(data.rewardsPaidCount !== undefined ? { rewardsPaidCount: data.rewardsPaidCount } : {}),
        ...(data.pointsPaid !== undefined ? { pointsPaid: data.pointsPaid } : {}),
        ...(data.status !== undefined
          ? { status: data.status, statusReason: data.statusReason ?? null, statusChangedAt: now }
          : {}),
      },
    })
  },

  async setStatus(
    inviteeUserId: string,
    data: { status: HostInvitationStatus; reason: string | null; changedBy: string | null },
    db: Db = prisma,
  ) {
    return db.hostInvitation.update({
      where: { inviteeUserId },
      data: {
        status: data.status,
        statusReason: data.reason,
        statusChangedAt: new Date(),
        statusChangedBy: data.changedBy,
      },
    })
  },

  /** Keyset page of ACTIVE invitee ids (daily sweep). */
  async listActiveInviteeIds(afterId: string | null, limit: number): Promise<string[]> {
    const rows = await prismaRead.hostInvitation.findMany({
      where: {
        status: 'ACTIVE',
        ...(afterId ? { inviteeUserId: { gt: afterId } } : {}),
      },
      orderBy: { inviteeUserId: 'asc' },
      take: limit,
      select: { inviteeUserId: true },
    })
    return rows.map((r) => r.inviteeUserId)
  },

  /**
   * Keyset page of an inviter's invitees (limit + 1 rows, to detect a next page).
   * `recent`: newest signup first, keyed on (bound_at, invitee_user_id).
   * `rewards`: ranked by points paid to the inviter for that invitee, keyed on
   * (points_paid, invitee_user_id). Both use an (inviter_user_id, ...) index.
   */
  async listByInviter(
    inviterUserId: string,
    opts: {
      limit: number
      cursor?:
        | { sort: 'recent'; boundAt: Date; inviteeUserId: string }
        | { sort: 'rewards'; pointsPaid: bigint; inviteeUserId: string }
      sort?: 'recent' | 'rewards'
    },
  ) {
    const sort = opts.sort ?? 'recent'
    const c = opts.cursor
    let after: Prisma.HostInvitationWhereInput = {}
    if (c?.sort === 'recent') {
      after = {
        OR: [
          { boundAt: { lt: c.boundAt } },
          { boundAt: c.boundAt, inviteeUserId: { lt: c.inviteeUserId } },
        ],
      }
    } else if (c?.sort === 'rewards') {
      after = {
        OR: [
          { pointsPaid: { lt: c.pointsPaid } },
          { pointsPaid: c.pointsPaid, inviteeUserId: { lt: c.inviteeUserId } },
        ],
      }
    }
    const orderBy: Prisma.HostInvitationOrderByWithRelationInput[] =
      sort === 'rewards'
        ? [{ pointsPaid: 'desc' }, { inviteeUserId: 'desc' }]
        : [{ boundAt: 'desc' }, { inviteeUserId: 'desc' }]
    return prismaRead.hostInvitation.findMany({
      where: { inviterUserId, ...after },
      orderBy,
      take: opts.limit + 1,
      include: {
        invitee: {
          select: {
            id: true,
            username: true,
            firstName: true,
            lastName: true,
            publicId: true,
            avatarUrl: true,
            status: true,
          },
        },
      },
    })
  },

  async summaryForInviter(inviterUserId: string) {
    const [byStatus, paid] = await Promise.all([
      prismaRead.hostInvitation.groupBy({
        by: ['status'],
        where: { inviterUserId },
        _count: { _all: true },
      }),
      prismaRead.hostInvitationReward.aggregate({
        where: { inviterUserId },
        _sum: { pointsAmount: true },
        _count: { _all: true },
      }),
    ])
    const counts: Record<HostInvitationStatus, number> = {
      ACTIVE: 0,
      COMPLETED: 0,
      INELIGIBLE: 0,
      VOID: 0,
    }
    for (const r of byStatus) counts[r.status] = r._count._all
    return {
      counts,
      total: Object.values(counts).reduce((a, b) => a + b, 0),
      rewardsPaid: paid._count._all,
      pointsEarned: paid._sum.pointsAmount ?? 0n,
    }
  },
}
