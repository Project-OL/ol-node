import { prisma } from '../config/database'
import { redisClient, RedisKeys, HOST_INVITATION_CONFIG_TTL } from '../config/redis'
import type { HostInvitationConfigUpdateInput } from '../models/hostInvitation.schemas'

export type HostInvitationConfigDto = {
  enabled: boolean
  liveDailyCapMinutes: number
  updatedAt: string
}

function toDto(row: { enabled: boolean; liveDailyCapMinutes: number; updatedAt: Date }) {
  return {
    enabled: row.enabled,
    liveDailyCapMinutes: row.liveDailyCapMinutes,
    updatedAt: row.updatedAt.toISOString(),
  }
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
 * Column defaults are the defaults: off, 180 live minutes per UTC day. A plain read on the hot
 * path (every evaluation); the row is created only if the migration's seed is missing.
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
      if (hit) return JSON.parse(hit) as HostInvitationConfigDto
    } catch {
      /* miss */
    }
    const dto = toDto(await getOrCreate())
    await writeCache(dto)
    return dto
  },

  /** Uncached read for the payout path: a just-disabled switch must stop payouts at once. */
  async getConfigFresh(): Promise<HostInvitationConfigDto> {
    return toDto(await getOrCreate())
  },

  async updateConfig(
    adminUserId: string,
    input: HostInvitationConfigUpdateInput,
  ): Promise<HostInvitationConfigDto> {
    await getOrCreate()
    const row = await prisma.hostInvitationConfig.update({
      where: { id: 1 },
      data: {
        enabled: input.enabled,
        liveDailyCapMinutes: input.liveDailyCapMinutes,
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
