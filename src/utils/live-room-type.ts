/**
 * `live_streams.room_type` (migration 20261206100000). Party rooms (docs/context/PARTY_ROOM_PLAN.md)
 * share the table with video live streams but are never video live hours: every reader that turns
 * live_streams into live time, earnings windows or host stats filters `room_type = 'VIDEO'`.
 * Raw SQL uses the literal: `ls.room_type = 'VIDEO'`.
 */
export const LIVE_ROOM_TYPE = {
  VIDEO: 'VIDEO',
  PARTY: 'PARTY',
} as const

export type LiveRoomType = (typeof LIVE_ROOM_TYPE)[keyof typeof LIVE_ROOM_TYPE]

/** Prisma `where` fragment for video live streams only. */
export const videoRoomsOnly = { roomType: LIVE_ROOM_TYPE.VIDEO } as const
