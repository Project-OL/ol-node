import type { Prisma } from '@prisma/client'
import { redisClient, RedisKeys, LIVE_CHAT_CONFIG_TTL } from '../config/redis'
import {
  DEFAULT_GLOBAL_MESSAGE_COST_COINS,
  liveChatConfigRepository,
} from '../repositories/liveChatConfig.repository'
import type { LiveChatConfigUpdateInput } from '../models/liveChatConfig.schemas'

export type LiveChatConfigDto = {
  globalMessageCostCoins: number
  updatedAt: string
}

/** What the app may read (no admin metadata). */
export type LiveChatPublicConfigDto = {
  globalMessageCostCoins: number
}

function serialize(row: { globalMessageCostCoins: number; updatedAt: Date }): LiveChatConfigDto {
  return {
    globalMessageCostCoins:
      row.globalMessageCostCoins > 0
        ? row.globalMessageCostCoins
        : DEFAULT_GLOBAL_MESSAGE_COST_COINS,
    updatedAt: row.updatedAt.toISOString(),
  }
}

export const liveChatConfigService = {
  /** Cached read for admin + app display. */
  async getConfig(): Promise<LiveChatConfigDto> {
    const key = RedisKeys.liveChatConfig()
    try {
      const hit = await redisClient.get(key)
      if (hit) return JSON.parse(hit) as LiveChatConfigDto
    } catch {
      /* miss */
    }
    const dto = serialize(await liveChatConfigRepository.getOrCreate())
    try {
      await redisClient.setex(key, LIVE_CHAT_CONFIG_TTL, JSON.stringify(dto))
    } catch {
      /* ignore */
    }
    return dto
  },

  async getPublicConfig(): Promise<LiveChatPublicConfigDto> {
    const { globalMessageCostCoins } = await liveChatConfigService.getConfig()
    return { globalMessageCostCoins }
  },

  /**
   * The price actually charged: read from the row inside the money transaction (never the cache),
   * so an admin change applies to the very next message on every API instance.
   */
  async getGlobalMessageCostInTx(tx: Prisma.TransactionClient): Promise<bigint> {
    const row = await tx.liveChatConfig.findUnique({ where: { id: 1 } })
    const coins =
      row && row.globalMessageCostCoins > 0
        ? row.globalMessageCostCoins
        : DEFAULT_GLOBAL_MESSAGE_COST_COINS
    return BigInt(coins)
  },

  async bustCache() {
    await redisClient.del(RedisKeys.liveChatConfig())
  },

  async updateConfig(
    adminUserId: string,
    input: LiveChatConfigUpdateInput,
  ): Promise<LiveChatConfigDto> {
    const row = await liveChatConfigRepository.update({
      globalMessageCostCoins: input.globalMessageCostCoins,
      updatedByUserId: adminUserId,
    })
    await liveChatConfigService.bustCache()
    return serialize(row)
  },
}
