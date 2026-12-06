import { prismaRead } from '../config/database'
import { redisClient } from '../config/redis'

/**
 * Party timed-seat time (Live-server `src/party/partyAccrual.js` writes it):
 *   - closed intervals: `party_seat_daily` (user, UTC day) → seconds
 *   - the interval still open now: Redis `party:user_accrual:<userId>` JSON
 *     `{ sid, id, seat, startedAt, verifiedAt }` (ms). Counted only up to `verifiedAt` (the last time
 *     LiveKit confirmed an unmuted mic), never to "now", so a status read can't over-credit.
 * Live-server splits an interval at 00:00 UTC, so an open interval never spans two reward days;
 * the clamp below is only a guard.
 */
export const partyUserAccrualKey = (userId: string) => `party:user_accrual:${userId}`

export type OpenPartyAccrual = { sid: string; startedAt: number; verifiedAt: number }

export const provisionalSeconds = (
  open: OpenPartyAccrual | null,
  dayStartUtc: Date,
  dayEndUtc: Date,
): number => {
  if (!open || !Number.isFinite(open.startedAt) || !Number.isFinite(open.verifiedAt)) return 0
  const from = Math.max(open.startedAt, dayStartUtc.getTime())
  const to = Math.min(open.verifiedAt, dayEndUtc.getTime())
  return to > from ? Math.floor((to - from) / 1000) : 0
}

const readOpenAccrual = async (userId: string): Promise<OpenPartyAccrual | null> => {
  try {
    const raw = await redisClient.get(partyUserAccrualKey(userId))
    if (!raw) return null
    const v = JSON.parse(raw) as Partial<OpenPartyAccrual>
    if (typeof v.startedAt !== 'number' || typeof v.verifiedAt !== 'number') return null
    return { sid: String(v.sid ?? ''), startedAt: v.startedAt, verifiedAt: v.verifiedAt }
  } catch {
    return null // Redis down: closed time still counts
  }
}

export const partySeatTimeRepository = {
  /** Timed-seat seconds for `userId` on the UTC day starting at `dayStartUtc` (closed + open). */
  async secondsForUserOnDay(userId: string, dayStartUtc: Date): Promise<number> {
    const dayEnd = new Date(dayStartUtc.getTime() + 86_400_000)
    const [row, open] = await Promise.all([
      prismaRead.partySeatDaily.findUnique({
        where: { userId_rewardDay: { userId, rewardDay: dayStartUtc } },
        select: { seconds: true },
      }),
      readOpenAccrual(userId),
    ])
    return (row?.seconds ?? 0) + provisionalSeconds(open, dayStartUtc, dayEnd)
  },

  /** Written seconds per UTC day in [fromDay, toDay) for one user (admin views). */
  async dailyForUserInRange(
    userId: string,
    fromDayUtc: Date,
    toDayUtc: Date,
  ): Promise<Array<{ date: string; seconds: number }>> {
    const rows = await prismaRead.partySeatDaily.findMany({
      where: { userId, rewardDay: { gte: fromDayUtc, lt: toDayUtc } },
      select: { rewardDay: true, seconds: true },
      orderBy: { rewardDay: 'asc' },
    })
    return rows.map((r) => ({ date: r.rewardDay.toISOString().slice(0, 10), seconds: r.seconds }))
  },

  /** Written seconds today for many users (admin party monitor). */
  async dailyForUsers(userIds: string[], dayStartUtc: Date): Promise<Map<string, number>> {
    if (!userIds.length) return new Map()
    const rows = await prismaRead.partySeatDaily.findMany({
      where: { userId: { in: userIds }, rewardDay: dayStartUtc },
      select: { userId: true, seconds: true },
    })
    return new Map(rows.map((r) => [r.userId, r.seconds]))
  },
}
