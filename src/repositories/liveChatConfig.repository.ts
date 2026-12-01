import type { Prisma } from '@prisma/client'
import { prisma } from '../config/database'

/** Previous hard-coded global message price; used when the singleton row is missing. */
export const DEFAULT_GLOBAL_MESSAGE_COST_COINS = 10_000

type Db = Prisma.TransactionClient | typeof prisma

export const liveChatConfigRepository = {
  async getOrCreate(db: Db = prisma) {
    return db.liveChatConfig.upsert({
      where: { id: 1 },
      create: { id: 1, globalMessageCostCoins: DEFAULT_GLOBAL_MESSAGE_COST_COINS },
      update: {},
    })
  },

  async update(data: Prisma.LiveChatConfigUpdateInput) {
    return prisma.liveChatConfig.upsert({
      where: { id: 1 },
      create: {
        id: 1,
        globalMessageCostCoins:
          typeof data.globalMessageCostCoins === 'number'
            ? data.globalMessageCostCoins
            : DEFAULT_GLOBAL_MESSAGE_COST_COINS,
        updatedByUserId: typeof data.updatedByUserId === 'string' ? data.updatedByUserId : null,
      },
      update: data,
    })
  },
}
