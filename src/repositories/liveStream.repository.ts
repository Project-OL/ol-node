import { prismaRead } from '../config/database'
import { videoRoomsOnly } from '../utils/live-room-type'

const sessionDurationSelect = {
  id: true,
  streamId: true,
  startedAt: true,
  endedAt: true,
  isLive: true,
  effectiveDurationSeconds: true,
} as const

export const liveStreamRepository = {
  /**
   * All video live sessions for `userId` whose `startedAt` falls within `[dayStartUtc, dayEndUtc)`.
   * Party rooms are excluded: they are never live hours (party plan R9).
   */
  async getSessionsForUserOnDate(userId: string, dayStartUtc: Date, dayEndUtc: Date) {
    return prismaRead.liveStream.findMany({
      where: {
        userId,
        ...videoRoomsOnly,
        startedAt: { gte: dayStartUtc, lt: dayEndUtc },
      },
      select: sessionDurationSelect,
    })
  },

  /** Video live sessions for `userId` whose `startedAt` falls within `[rangeStartUtc, rangeEndUtc)` (party rooms excluded). */
  async getSessionsForUserInRange(userId: string, rangeStartUtc: Date, rangeEndUtc: Date) {
    return prismaRead.liveStream.findMany({
      where: {
        userId,
        ...videoRoomsOnly,
        startedAt: { gte: rangeStartUtc, lt: rangeEndUtc },
      },
      select: sessionDurationSelect,
    })
  },
}
