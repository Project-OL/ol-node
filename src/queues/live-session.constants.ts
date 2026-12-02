export const LIVE_SESSION_QUEUE = 'live-session'

export const LIVE_SESSION_JOBS = {
  SAFETY_NET_SESSION: 'safety-net-session',
  SAFETY_NET_CRON: 'safety-net-cron',
  /** Delayed "X is live now" push to followers + per-creator subscribers (Live-server stream-started webhook). */
  LIVE_OPEN_ALERT: 'live-open-alert',
} as const
