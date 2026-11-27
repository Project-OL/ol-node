import { prisma } from '../config/database'
import { WalletCurrencyType, Prisma } from '@prisma/client'
import { isUniqueViolation } from '../utils/txRetry'

export const walletRepository = {
  async getOrCreate(
    userId: string,
    currencyType: WalletCurrencyType,
    db: Prisma.TransactionClient | typeof prisma = prisma,
  ) {
    try {
      return await db.wallet.upsert({
        where: { userId_currencyType: { userId, currencyType } },
        create: { userId, currencyType },
        update: {},
      })
    } catch (err) {
      // Prisma emulates this upsert (compound unique key): two first-time callers can race and
      // the loser gets P2002 although the wallet now exists. Read it back. (Inside a caller's
      // transaction the read fails too, as before: that transaction is retried by its caller.)
      if (isUniqueViolation(err)) {
        return db.wallet.findUniqueOrThrow({
          where: { userId_currencyType: { userId, currencyType } },
        })
      }
      throw err
    }
  },

  async lockForUpdate(tx: Prisma.TransactionClient, walletId: string) {
    // `wallets.id` is UUID; Prisma binds tagged-template params as text — cast for PG.
    const rows = await tx.$queryRaw<{ version: bigint }[]>`
      SELECT version FROM wallets WHERE id = ${walletId}::uuid FOR UPDATE
    `
    return rows[0] ?? null
  },

  async bumpVersion(tx: Prisma.TransactionClient, walletId: string) {
    return tx.wallet.update({
      where: { id: walletId },
      data: { version: { increment: 1 } },
    })
  },
}
