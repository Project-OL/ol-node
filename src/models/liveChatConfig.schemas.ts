import { z } from 'zod'

export const MIN_GLOBAL_MESSAGE_COST_COINS = 1
export const MAX_GLOBAL_MESSAGE_COST_COINS = 1_000_000

export const LiveChatConfigUpdateSchema = z.object({
  globalMessageCostCoins: z
    .number()
    .int()
    .min(MIN_GLOBAL_MESSAGE_COST_COINS)
    .max(MAX_GLOBAL_MESSAGE_COST_COINS),
})

export type LiveChatConfigUpdateInput = z.infer<typeof LiveChatConfigUpdateSchema>
