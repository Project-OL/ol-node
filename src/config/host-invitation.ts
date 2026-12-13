/**
 * Host Invitation Bonus: the 10 tasks an invited host completes, each paying the INVITER.
 * Spec: "Host Invitation Bonus Structure ($20)", 10,000 points = $1, 200,000 points max per invite.
 *
 * Stages are SEQUENTIAL: each one counts from 0 again after the previous one is reached, so its
 * cumulative target is the sum of every stage up to it. Live: 14 h, then 60 h more, then 180 h
 * more (14 / 74 / 254 h). Receiving: 100K, then 300K more, ... 3M more (100K .. 7M in total).
 *
 * Changing a task's amount or size changes what every unfinished invitation needs, so do it
 * only with product sign-off; task keys are stored in host_invitation_rewards and must not change.
 */

export type HostInvitationTaskKind = 'FACE' | 'LIVE' | 'RECEIVE'

export type HostInvitationTask = {
  /** Stored in host_invitation_rewards.task. Never rename. */
  key: string
  kind: HostInvitationTaskKind
  /** 1 (Face / Live hours) or 2 (Receiving), as in the spec. */
  phase: 1 | 2
  /** Spec row number, 1..10. */
  order: number
  /** App UI text from the spec. */
  label: string
  /** Size of THIS stage (seconds for LIVE, points for RECEIVE, 1 for FACE). */
  stageSize: bigint
  /** Running total that completes this stage (sum of this and every earlier stage of the kind). */
  cumulativeTarget: bigint
  rewardPoints: bigint
}

const HOUR = 3600n

type TaskSeed = Omit<HostInvitationTask, 'cumulativeTarget'>

const SEEDS: TaskSeed[] = [
  {
    key: 'FACE_VERIFIED',
    kind: 'FACE',
    phase: 1,
    order: 1,
    label: 'Invited host completes Face Verification',
    stageSize: 1n,
    // 5,000 since 2026-12-13 (owner's production value; was 10,000)
    rewardPoints: 5_000n,
  },
  {
    key: 'LIVE_14H',
    kind: 'LIVE',
    phase: 1,
    order: 2,
    label: 'Invited host completes 14 hours live',
    stageSize: 14n * HOUR,
    rewardPoints: 10_000n,
  },
  {
    key: 'LIVE_60H',
    kind: 'LIVE',
    phase: 1,
    order: 3,
    label: 'Invited host completes 60 hours live',
    stageSize: 60n * HOUR,
    rewardPoints: 10_000n,
  },
  {
    key: 'LIVE_180H',
    kind: 'LIVE',
    phase: 1,
    order: 4,
    label: 'Invited host completes 180 hours live',
    stageSize: 180n * HOUR,
    rewardPoints: 10_000n,
  },
  {
    key: 'RECEIVE_100K',
    kind: 'RECEIVE',
    phase: 2,
    order: 5,
    label: "Invited host reaches 100K receiving (Doesn't include platform rewards)",
    stageSize: 100_000n,
    rewardPoints: 10_000n,
  },
  {
    key: 'RECEIVE_300K',
    kind: 'RECEIVE',
    phase: 2,
    order: 6,
    label: "Invited host reaches 300K receiving (Doesn't include platform rewards)",
    stageSize: 300_000n,
    rewardPoints: 20_000n,
  },
  {
    key: 'RECEIVE_600K',
    kind: 'RECEIVE',
    phase: 2,
    order: 7,
    label: "Invited host reaches 600K receiving (Doesn't include platform rewards)",
    stageSize: 600_000n,
    rewardPoints: 25_000n,
  },
  {
    key: 'RECEIVE_1M',
    kind: 'RECEIVE',
    phase: 2,
    order: 8,
    label: "Invited host reaches 1M (1,000K) receiving (Doesn't include platform rewards)",
    stageSize: 1_000_000n,
    rewardPoints: 30_000n,
  },
  {
    key: 'RECEIVE_2M',
    kind: 'RECEIVE',
    phase: 2,
    order: 9,
    label: "Invited host reaches 2M (2,000K) receiving (Doesn't include platform rewards)",
    stageSize: 2_000_000n,
    // 40,000 since 2026-12-13 (owner's production value; was 35,000)
    rewardPoints: 40_000n,
  },
  {
    key: 'RECEIVE_3M',
    kind: 'RECEIVE',
    phase: 2,
    order: 10,
    label: "Invited host reaches 3M (3,000K) receiving (Doesn't include platform rewards)",
    stageSize: 3_000_000n,
    rewardPoints: 40_000n,
  },
]

function withCumulative(seeds: TaskSeed[]): HostInvitationTask[] {
  const running = new Map<HostInvitationTaskKind, bigint>()
  return seeds.map((s) => {
    const total = (running.get(s.kind) ?? 0n) + s.stageSize
    running.set(s.kind, total)
    return { ...s, cumulativeTarget: total }
  })
}

export const HOST_INVITATION_TASKS: readonly HostInvitationTask[] = Object.freeze(
  withCumulative(SEEDS),
)

export const HOST_INVITATION_TASK_KEYS = HOST_INVITATION_TASKS.map((t) => t.key)

/** Default total per invitee (the spec's $20). The live total follows admin overrides. */
export const HOST_INVITATION_MAX_REWARD_POINTS = HOST_INVITATION_TASKS.reduce(
  (sum, t) => sum + t.rewardPoints,
  0n,
)

/** Per-task reward bounds an admin may set (points; 10,000 = $1). */
export const HOST_INVITATION_REWARD_MIN_POINTS = 1n
export const HOST_INVITATION_REWARD_MAX_POINTS = 10_000_000n

/**
 * The task table with admin reward overrides applied (`host_invitation_config.task_rewards`,
 * task key → points). Unknown keys are ignored; missing keys keep the code default. Only the
 * reward changes: targets, order and keys are fixed. An override applies to payouts made after
 * it is saved; a task already paid keeps the amount it was paid.
 */
export function tasksWithRewards(
  overrides?: Readonly<Record<string, bigint>> | null,
): readonly HostInvitationTask[] {
  if (!overrides || Object.keys(overrides).length === 0) return HOST_INVITATION_TASKS
  return HOST_INVITATION_TASKS.map((t) => {
    const v = overrides[t.key]
    return v !== undefined && v > 0n ? { ...t, rewardPoints: v } : t
  })
}

export function totalRewardPoints(tasks: readonly HostInvitationTask[]): bigint {
  return tasks.reduce((sum, t) => sum + t.rewardPoints, 0n)
}

/** Point ledger tx types that count as "receiving" (paid gifts in live / lucky / video call /
 * chat, and per-minute video-call charges). Platform rewards are separate tx types. */
export const HOST_INVITATION_RECEIVING_TX_TYPES = [
  'GIFT_RECEIVE',
  'LIVESTREAM_GIFT',
  'VIDEO_CALL',
] as const

/** Ledger idempotency key of one task's payout (unique per invitee + task). */
export function hostInvitationRewardIdempotencyKey(inviteeUserId: string, task: string): string {
  return `host-invite:${inviteeUserId}:${task}`
}

/** Progress inputs for one invitee. */
export type HostInvitationProgress = {
  faceVerified: boolean
  liveSecondsCapped: bigint
  receivedPoints: bigint
}

export function progressValueFor(task: HostInvitationTask, p: HostInvitationProgress): bigint {
  if (task.kind === 'FACE') return p.faceVerified ? 1n : 0n
  if (task.kind === 'LIVE') return p.liveSecondsCapped
  return p.receivedPoints
}

export function isTaskReached(task: HostInvitationTask, p: HostInvitationProgress): boolean {
  return progressValueFor(task, p) >= task.cumulativeTarget
}

/** Tasks reached but not yet paid, in spec order. */
export function dueTasks(
  p: HostInvitationProgress,
  paidTaskKeys: ReadonlySet<string>,
  tasks: readonly HostInvitationTask[] = HOST_INVITATION_TASKS,
): HostInvitationTask[] {
  return tasks.filter((t) => !paidTaskKeys.has(t.key) && isTaskReached(t, p))
}

export type HostInvitationTaskView = {
  task: string
  order: number
  phase: 1 | 2
  kind: HostInvitationTaskKind
  label: string
  /** 'seconds' for LIVE, 'points' for RECEIVE, 'boolean' for FACE. */
  unit: 'seconds' | 'points' | 'boolean'
  rewardPoints: string
  stageSize: string
  cumulativeTarget: string
  /** Progress inside THIS stage, 0..stageSize (sequential counting). */
  stageProgress: string
  /** How much more is needed to finish this stage (0 once reached). */
  remaining: string
  progressPercent: number
  achieved: boolean
  credited: boolean
  creditedAt: string | null
  ledgerEntryId: string | null
}

/**
 * Per-task view for the app / admin: stage progress, remaining, credited state.
 * `rewardPoints` = what was actually paid for a credited task, else the current reward.
 */
export function buildTaskViews(
  p: HostInvitationProgress,
  paid: ReadonlyMap<string, { paidAt: Date; ledgerEntryId: string; pointsAmount?: bigint }>,
  tasks: readonly HostInvitationTask[] = HOST_INVITATION_TASKS,
): HostInvitationTaskView[] {
  return tasks.map((t) => {
    const value = progressValueFor(t, p)
    const stageStart = t.cumulativeTarget - t.stageSize
    const raw = value - stageStart
    const stageProgress = raw < 0n ? 0n : raw > t.stageSize ? t.stageSize : raw
    const remaining = t.stageSize - stageProgress
    const paidRow = paid.get(t.key)
    return {
      task: t.key,
      order: t.order,
      phase: t.phase,
      kind: t.kind,
      label: t.label,
      unit: t.kind === 'LIVE' ? 'seconds' : t.kind === 'RECEIVE' ? 'points' : 'boolean',
      rewardPoints: (paidRow?.pointsAmount ?? t.rewardPoints).toString(),
      stageSize: t.stageSize.toString(),
      cumulativeTarget: t.cumulativeTarget.toString(),
      stageProgress: stageProgress.toString(),
      remaining: remaining.toString(),
      progressPercent: Number((stageProgress * 100n) / t.stageSize),
      achieved: value >= t.cumulativeTarget,
      credited: Boolean(paidRow),
      creditedAt: paidRow?.paidAt.toISOString() ?? null,
      ledgerEntryId: paidRow?.ledgerEntryId ?? null,
    }
  })
}
