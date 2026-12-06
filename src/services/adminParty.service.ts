import { redisClient } from '../config/redis'
import { prismaRead } from '../config/database'
import { AppError } from '../middlewares/errorHandler'
import { auditService } from './audit.service'
import { formatUserName } from '../utils/user-display'
import { utcStartOfDay, addUtcDays } from '../utils/datetime'
import { partySeatTimeRepository, provisionalSeconds } from '../repositories/partySeatTime.repository'

/**
 * Admin view of a live party room (Live-server `src/party` owns the seats):
 *   - read: `party:state:<sid>` (seats, queue), `party:accrual:<sid>` (open timed-seat intervals),
 *     `stream:active:<sid>` (audience) and `party_seat_daily` (today's written seconds)
 *   - act: remove from seat / mute / unmute. Queued as a due `party_admin` deadline in Live-server's
 *     durable-timer ZSET (`live:deadlines` + `live:deadlines:payload`, shared Redis); its sweeper runs
 *     it within ~2 s on any node through the normal seat rules, CAS and LiveKit permission update.
 *     Ending the whole party is the existing `POST /admin/live-streams/:ref/stop`.
 */
export const PARTY_SEAT_COUNT = 12
export const TIMED_SEATS = [2, 3, 4]
const DEADLINES_KEY = 'live:deadlines'
const DEADLINES_PAYLOAD_KEY = 'live:deadlines:payload'
export const PARTY_ADMIN_TIMER = 'party_admin'

type StoredSeat = {
  userId: string
  since?: number
  selfMuted?: boolean
  hostMuted?: boolean
  hostMutedUntil?: number | null
  away?: boolean
  awaySince?: number | null
} | null

type StoredState = { v?: number; hostId: string; seats: StoredSeat[]; queue?: Array<{ userId: string; at?: number }> }

export type AdminPartySeatAction = 'REMOVE' | 'MUTE' | 'UNMUTE'

const parseJson = <T>(raw: string | null | undefined): T | null => {
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

async function resolveLiveParty(streamRef: string) {
  const stream = await prismaRead.liveStream.findFirst({
    where: { isLive: true, OR: [{ id: streamRef }, { streamId: streamRef }] },
    orderBy: { startedAt: 'desc' },
    select: { id: true, streamId: true, userId: true, title: true, startedAt: true, roomType: true },
  })
  if (!stream) throw new AppError(404, 'No active live stream found for this reference', 'LIVE_STREAM_NOT_FOUND')
  if (stream.roomType !== 'PARTY') throw new AppError(400, 'This live stream is not a party room', 'NOT_PARTY')
  return stream
}

async function readState(sid: string): Promise<StoredState | null> {
  return parseJson<StoredState>(await redisClient.get(`party:state:${sid}`))
}

export const adminPartyService = {
  async getParty(streamRef: string) {
    const stream = await resolveLiveParty(streamRef)
    const sid = stream.streamId
    const now = new Date()
    const dayStart = utcStartOfDay(now)
    const dayEnd = addUtcDays(dayStart, 1)

    const [state, openRaw, audienceCount] = await Promise.all([
      readState(sid),
      redisClient.hgetall(`party:accrual:${sid}`).catch(() => ({}) as Record<string, string>),
      redisClient.scard(`stream:active:${sid}`).catch(() => 0),
    ])
    const seatsRaw: StoredSeat[] = state?.seats ?? []
    const userIds = [
      ...new Set([stream.userId, ...seatsRaw.filter(Boolean).map((s) => s!.userId), ...(state?.queue ?? []).map((q) => q.userId)]),
    ]
    const [users, written] = await Promise.all([
      prismaRead.user.findMany({
        where: { id: { in: userIds } },
        select: { id: true, publicId: true, username: true, firstName: true, lastName: true, avatarUrl: true, gender: true },
      }),
      partySeatTimeRepository.dailyForUsers(
        seatsRaw.filter(Boolean).map((s) => s!.userId),
        dayStart,
      ),
    ])
    const byId = new Map(users.map((u) => [u.id, u]))
    const brief = (id: string) => {
      const u = byId.get(id)
      return u
        ? { userId: u.id, publicId: u.publicId.toString(), name: formatUserName(u), username: u.username, avatarUrl: u.avatarUrl, gender: u.gender }
        : { userId: id, publicId: null, name: null, username: null, avatarUrl: null, gender: null }
    }

    const seats = Array.from({ length: PARTY_SEAT_COUNT }, (_, i) => {
      const seat = i + 1
      const s = seatsRaw[i] ?? null
      const timed = TIMED_SEATS.includes(seat)
      if (!s) return { seat, timed, isHost: seat === 1, empty: true }
      const open = parseJson<{ startedAt: number; verifiedAt: number }>(openRaw?.[s.userId])
      const openSeconds = open ? provisionalSeconds({ sid, ...open }, dayStart, dayEnd) : 0
      return {
        seat,
        timed,
        isHost: seat === 1,
        empty: false,
        user: brief(s.userId),
        since: s.since ? new Date(s.since).toISOString() : null,
        selfMuted: Boolean(s.selfMuted),
        hostMuted: Boolean(s.hostMuted),
        hostMutedUntil: s.hostMutedUntil ? new Date(s.hostMutedUntil).toISOString() : null,
        away: Boolean(s.away),
        // Timed-seat counter: counting now (open interval) + today's credited seconds.
        counting: Boolean(open),
        partySecondsToday: (written.get(s.userId) ?? 0) + openSeconds,
      }
    })

    return {
      stream: {
        id: stream.id,
        streamId: sid,
        title: stream.title,
        startedAt: stream.startedAt?.toISOString() ?? null,
        host: brief(stream.userId),
      },
      hasSeatState: Boolean(state),
      seatVersion: state?.v ?? null,
      seats,
      requests: (state?.queue ?? []).map((q) => ({ ...brief(q.userId), requestedAt: q.at ? new Date(q.at).toISOString() : null })),
      audienceCount: Number(audienceCount) || 0,
      generatedAt: now.toISOString(),
    }
  },

  /** Remove a seated user, or mute / unmute them (host mute, 30-min auto unmute in Live-server). */
  async queueSeatAction(params: {
    streamRef: string
    targetUserId: string
    action: AdminPartySeatAction
    adminUserId: string
    reason?: string
  }) {
    const stream = await resolveLiveParty(params.streamRef)
    const sid = stream.streamId
    const state = await readState(sid)
    if (!state) throw new AppError(409, 'Party seat state is not available', 'PARTY_STATE_MISSING')
    const seatIndex = state.seats.findIndex((s) => s?.userId === params.targetUserId)
    if (seatIndex < 0) throw new AppError(400, 'User is not on a seat', 'NOT_SEATED')
    if (seatIndex === 0 && params.action === 'REMOVE') {
      throw new AppError(400, 'The host seat can not be emptied; stop the party instead', 'SEAT_RESERVED')
    }

    const member = `${PARTY_ADMIN_TIMER}|${sid}:${params.targetUserId}:${Date.now()}`
    const payload = { streamId: sid, targetUserId: params.targetUserId, action: params.action, adminId: params.adminUserId }
    // Due now (score in the past): Live-server's sweeper claims it with ZREM (exactly once) and runs it.
    await redisClient
      .multi()
      .zadd(DEADLINES_KEY, Date.now() - 2000, member)
      .hset(DEADLINES_PAYLOAD_KEY, member, JSON.stringify(payload))
      .exec()

    auditService.logAdmin({
      adminUserId: params.adminUserId,
      targetUserId: params.targetUserId,
      actionType: 'ADMIN_PARTY_SEAT_ACTION',
      actionStatus: 'success',
      actionDetails: { streamId: sid, action: params.action, seat: seatIndex + 1, reason: params.reason ?? null },
    })

    return {
      ok: true as const,
      status: 'QUEUED' as const,
      streamId: sid,
      seat: seatIndex + 1,
      action: params.action,
      message: 'Queued. Live-server applies it within a few seconds; refresh the room to see it.',
    }
  },
}
