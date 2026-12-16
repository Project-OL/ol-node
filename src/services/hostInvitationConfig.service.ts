import type { Prisma } from '@prisma/client'
import { prisma } from '../config/database'
import { redisClient, RedisKeys, HOST_INVITATION_CONFIG_TTL } from '../config/redis'
import {
  HOST_INVITATION_TASKS,
  HOST_INVITATION_TASK_KEYS,
  tasksWithRewards,
  totalRewardPoints,
  type HostInvitationTask,
} from '../config/host-invitation'
import type {
  HostInvitationAppEarningsColumn,
  HostInvitationConfigUpdateInput,
} from '../models/hostInvitation.schemas'

export type HostInvitationConfigDto = {
  enabled: boolean
  liveDailyCapMinutes: number
  /** Effective reward per task key (points, as strings): admin override or code default. */
  taskRewards: Record<string, string>
  /** Code defaults, for the admin form's "reset" hint. */
  defaultTaskRewards: Record<string, string>
  /** Sum of `taskRewards`: the most one invitee can earn the inviter now. */
  maxRewardPointsPerInvite: string
  /**
   * What the app's invitee table "Earning" column (GET /invitation/invitees `earnings`) shows:
   * INVITEE_RECEIVED = the invitee's own receiving since signup, INVITER_REWARD = points paid
   * to the inviter for that invitee. Admin views always get the invitee's receiving.
   */
  appEarningsColumn: HostInvitationAppEarningsColumn
  updatedAt: string
}

function parseAppEarningsColumn(v: unknown): HostInvitationAppEarningsColumn {
  return v === 'INVITER_REWARD' ? 'INVITER_REWARD' : 'INVITEE_RECEIVED'
}

const DEFAULT_REWARDS: Record<string, string> = Object.fromEntries(
  HOST_INVITATION_TASKS.map((t) => [t.key, t.rewardPoints.toString()]),
)

/** Stored JSON → { key: bigint }, keeping only known keys with a positive integer value. */
function parseOverrides(raw: Prisma.JsonValue | null | undefined): Record<string, bigint> {
  const out: Record<string, bigint> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw)) {
    if (!HOST_INVITATION_TASK_KEYS.includes(k)) continue
    const s = typeof v === 'number' || typeof v === 'string' ? String(v) : ''
    if (/^\d{1,12}$/.test(s) && BigInt(s) > 0n) out[k] = BigInt(s)
  }
  return out
}

function toDto(row: {
  enabled: boolean
  liveDailyCapMinutes: number
  taskRewards: Prisma.JsonValue | null
  appEarningsColumn: string
  updatedAt: Date
}): HostInvitationConfigDto {
  const tasks = tasksWithRewards(parseOverrides(row.taskRewards))
  return {
    enabled: row.enabled,
    liveDailyCapMinutes: row.liveDailyCapMinutes,
    taskRewards: Object.fromEntries(tasks.map((t) => [t.key, t.rewardPoints.toString()])),
    defaultTaskRewards: DEFAULT_REWARDS,
    maxRewardPointsPerInvite: totalRewardPoints(tasks).toString(),
    appEarningsColumn: parseAppEarningsColumn(row.appEarningsColumn),
    updatedAt: row.updatedAt.toISOString(),
  }
}

/** The task table with this config's rewards (payout engine, app + admin views). */
export function tasksForConfig(
  dto: Pick<HostInvitationConfigDto, 'taskRewards'> | null | undefined,
): readonly HostInvitationTask[] {
  const map = dto?.taskRewards
  if (!map) return HOST_INVITATION_TASKS
  const overrides: Record<string, bigint> = {}
  for (const [k, v] of Object.entries(map)) {
    if (/^\d{1,12}$/.test(v)) overrides[k] = BigInt(v)
  }
  return tasksWithRewards(overrides)
}

async function writeCache(dto: HostInvitationConfigDto) {
  try {
    await redisClient.setex(
      RedisKeys.hostInvitationConfig(),
      HOST_INVITATION_CONFIG_TTL,
      JSON.stringify(dto),
    )
  } catch {
    /* cache only */
  }
}

/**
 * Column defaults are the defaults: off, 180 live minutes per UTC day, code rewards. A plain
 * read on the hot path (every evaluation); the row is created only if the seed is missing.
 */
async function getOrCreate() {
  const row = await prisma.hostInvitationConfig.findUnique({ where: { id: 1 } })
  if (row) return row
  return prisma.hostInvitationConfig.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} })
}

export const hostInvitationConfigService = {
  async getConfig(): Promise<HostInvitationConfigDto> {
    try {
      const hit = await redisClient.get(RedisKeys.hostInvitationConfig())
      if (hit) {
        const parsed = JSON.parse(hit) as Partial<HostInvitationConfigDto>
        // A cache entry written before task rewards existed is treated as a miss.
        if (parsed.taskRewards) {
          // Entries cached before the column switch existed read as the original meaning.
          return {
            ...(parsed as HostInvitationConfigDto),
            appEarningsColumn: parseAppEarningsColumn(parsed.appEarningsColumn),
          }
        }
      }
    } catch {
      /* miss */
    }
    const dto = toDto(await getOrCreate())
    await writeCache(dto)
    return dto
  },

  /** Uncached read for the payout path: a just-saved switch or reward applies at once. */
  async getConfigFresh(): Promise<HostInvitationConfigDto> {
    return toDto(await getOrCreate())
  },

  async updateConfig(
    adminUserId: string,
    input: HostInvitationConfigUpdateInput,
  ): Promise<HostInvitationConfigDto> {
    const current = await getOrCreate()
    let taskRewards: Prisma.InputJsonValue | undefined
    if (input.taskRewards) {
      // Merge into the stored overrides; a value equal to the code default drops the override.
      const merged = { ...parseOverrides(current.taskRewards), ...input.taskRewards }
      const stored: Record<string, string> = {}
      for (const [k, v] of Object.entries(merged)) {
        if (DEFAULT_REWARDS[k] !== v.toString()) stored[k] = v.toString()
      }
      taskRewards = stored
    }
    const row = await prisma.hostInvitationConfig.update({
      where: { id: 1 },
      data: {
        enabled: input.enabled,
        liveDailyCapMinutes: input.liveDailyCapMinutes,
        ...(input.appEarningsColumn ? { appEarningsColumn: input.appEarningsColumn } : {}),
        ...(taskRewards !== undefined ? { taskRewards } : {}),
        updatedByAdminId: adminUserId,
      },
    })
    try {
      await redisClient.del(RedisKeys.hostInvitationConfig())
    } catch {
      /* ignore */
    }
    const dto = toDto(row)
    await writeCache(dto)
    return dto
  },
}
