import { prisma } from '../config/database'
import { redisClient, RedisKeys, WALLET_BALANCE_TTL } from '../config/redis'
import { AppError } from '../middlewares/errorHandler'
import {
  userPaymentMethodRepository,
  type MethodType,
} from '../repositories/userPaymentMethod.repository'
import { withdrawalRepository } from '../repositories/withdrawal.repository'
import { securityPasswordService } from './security-password.service'
import {
  maskPaymentMethodForDisplay,
  maskAccountNumber,
  maskEmail,
  mapPaymentMethodFull,
} from '../utils/payment-method-mask'
import type { BindBankInput } from '../models/paymentMethod.schemas'
import type { PayoutRailPublicDto } from './withdrawalPayoutRailConfig.service'
import {
  railEnabledFor,
  withdrawalPayoutRailConfigService,
} from './withdrawalPayoutRailConfig.service'
import { isUniqueViolation } from '../utils/txRetry'
import { validateBankFields } from '../utils/bank-field-rules'

export { maskAccountNumber, maskEmail, maskPaymentMethodForDisplay }

/**
 * `enabled` is the caller's own state (EPAY differs for agents and users).
 * `minWithdrawalUsd`: EPAY's own minimum, or the payroll minimum for BANK (additive field).
 */
function railFieldsForType(
  methodType: Exclude<MethodType, 'USDT'>,
  rails: PayoutRailPublicDto,
  isAgent: boolean,
  bankMinWithdrawalUsd: number,
): {
  feeRateBp: number
  feePercent: number
  arrivalTime: string
  enabled: boolean
  minWithdrawalUsd: number
} {
  const rail = methodType === 'EPAY' ? rails.epay : rails.bank
  return {
    feeRateBp: rail.feeRateBp,
    feePercent: rail.feePercent,
    arrivalTime: rail.arrivalTime,
    enabled: railEnabledFor(rails, methodType, isAgent),
    minWithdrawalUsd: methodType === 'EPAY' ? rails.epay.minWithdrawalUsd : bankMinWithdrawalUsd,
  }
}

export const userPaymentMethodService = {
  async bindEpay(userId: string, body: { epayEmail: string }, securityPassword: string) {
    await securityPasswordService.verifyCurrentPassword(userId, securityPassword)
    await withdrawalPayoutRailConfigService.assertRailEnabled('EPAY', userId)
    const previous = await prisma.userPaymentMethod.findUnique({
      where: { userId_methodType: { userId, methodType: 'EPAY' } },
      select: { epayEmail: true },
    })
    // Native ON CONFLICT upsert on (userId, methodType) is race-safe; the
    // retry-once covers Prisma's emulated-upsert fallback where a parallel
    // first bind can surface P2002 instead of converging to an update.
    try {
      await userPaymentMethodRepository.upsert({
        userId,
        methodType: 'EPAY',
        epayEmail: body.epayEmail,
      })
    } catch (err) {
      if (!isUniqueViolation(err)) throw err
      await userPaymentMethodRepository.upsert({
        userId,
        methodType: 'EPAY',
        epayEmail: body.epayEmail,
      })
    }
    // A new or different Epay email restarts the automatic-payout hold (anti account takeover).
    const changed =
      !previous?.epayEmail ||
      previous.epayEmail.trim().toLowerCase() !== body.epayEmail.trim().toLowerCase()
    if (changed) {
      await prisma.userPaymentMethod.update({
        where: { userId_methodType: { userId, methodType: 'EPAY' } },
        data: { epayEmailChangedAt: new Date() },
      })
    }
    await redisClient.del(RedisKeys.userPaymentMethods(userId))
  },

  /**
   * Bind / replace the USDT withdrawal wallet (agents; part of the EPAY rail). Epay cannot
   * validate addresses and a send to a wrong one is lost, so the format is checked per network
   * here. A new or changed address restarts the automatic-payout hold.
   */
  async bindUsdt(
    userId: string,
    body: { network: string; address: string },
    securityPassword: string,
  ) {
    const { isUsdtEnabled, assertUsdtNetwork, validateUsdtAddress } =
      await import('../lib/epay/epay-usdt')
    if (!isUsdtEnabled()) {
      throw new AppError(503, 'USDT withdrawals are not available right now', 'USDT_DISABLED')
    }
    const network = assertUsdtNetwork(body.network)
    const address = validateUsdtAddress(network, body.address)
    await securityPasswordService.verifyCurrentPassword(userId, securityPassword)
    await withdrawalPayoutRailConfigService.assertRailEnabled('EPAY', userId)

    const previous = await prisma.userPaymentMethod.findUnique({
      where: { userId_methodType: { userId, methodType: 'USDT' } },
      select: { cryptoAddress: true, cryptoNetwork: true },
    })
    const changed = previous?.cryptoAddress !== address || previous?.cryptoNetwork !== network
    const now = new Date()
    await prisma.userPaymentMethod.upsert({
      where: { userId_methodType: { userId, methodType: 'USDT' } },
      create: {
        userId,
        methodType: 'USDT',
        cryptoAddress: address,
        cryptoNetwork: network,
        cryptoAddressChangedAt: now,
        lastUsedAt: now,
      },
      update: {
        cryptoAddress: address,
        cryptoNetwork: network,
        ...(changed && { cryptoAddressChangedAt: now }),
      },
    })
    await redisClient.del(RedisKeys.userPaymentMethods(userId))
  },

  async bindBank(userId: string, body: BindBankInput, securityPassword: string) {
    await withdrawalPayoutRailConfigService.assertRailEnabled('BANK', userId)
    // Field checks run before the PIN so a form mistake never counts as a failed PIN attempt.
    const rules = await withdrawalPayoutRailConfigService.getBankFieldRules()
    const { values, issues } = validateBankFields(body, rules)
    if (issues.length > 0) {
      throw new AppError(400, issues[0].message, 'INVALID_REQUEST', { issues })
    }
    await securityPasswordService.verifyCurrentPassword(userId, securityPassword)
    try {
      await userPaymentMethodRepository.upsertBank(userId, values)
    } catch (err) {
      if (!isUniqueViolation(err)) throw err
      await userPaymentMethodRepository.upsertBank(userId, values)
    }
    await redisClient.del(RedisKeys.userPaymentMethods(userId))
  },

  async unbind(userId: string, methodType: MethodType) {
    const row = await userPaymentMethodRepository.findAllForUser(userId)
    const target = row.find((r) => r.methodType === methodType)
    if (!target) return

    const blocks = await withdrawalRepository.hasPendingWithdrawalUsingMethod(userId, target.id)
    if (blocks) {
      throw new AppError(
        409,
        'Payment method is referenced by an in-progress withdrawal',
        'PAYMENT_METHOD_IN_USE',
      )
    }

    await userPaymentMethodRepository.deleteByUserAndType(userId, methodType)
    await redisClient.del(RedisKeys.userPaymentMethods(userId))
  },

  /**
   * Always returns EPAY then BANK so clients can show display fees / enabled state
   * even when a rail is unbound or admin-disabled.
   */
  async getMyMethods(userId: string) {
    const cacheKey = RedisKeys.userPaymentMethods(userId)
    const { withdrawalService } = await import('./withdrawal.service')
    const [rails, isAgent, payroll] = await Promise.all([
      withdrawalPayoutRailConfigService.getPublicConfig(),
      withdrawalPayoutRailConfigService.isAgentUser(userId),
      withdrawalService.getPayrollConfig(),
    ])
    const cached = await redisClient.get(cacheKey)
    let bound: ReturnType<typeof userPaymentMethodService.serializeOwnerList>
    if (cached) {
      bound = JSON.parse(cached) as ReturnType<typeof userPaymentMethodService.serializeOwnerList>
    } else {
      const rows = await userPaymentMethodRepository.findAllForUser(userId)
      bound = userPaymentMethodService.serializeOwnerList(rows)
      await redisClient.setex(cacheKey, WALLET_BALANCE_TTL, JSON.stringify(bound))
    }

    const byType = new Map(bound.map((m) => [m.methodType, m]))
    const methods = (['EPAY', 'BANK'] as const).map((methodType) => {
      const rail = railFieldsForType(methodType, rails, isAgent, payroll.minWithdrawalUsd)
      const existing = byType.get(methodType)
      if (existing) {
        return { ...existing, bound: true as const, ...rail }
      }
      return {
        id: null,
        methodType,
        bound: false as const,
        lastUsed: null,
        ...rail,
      }
    })

    // USDT (agents, EPAY rail, additive 2026-11-27): listed only while USDT is switched on.
    const { isUsdtEnabled, enabledUsdtNetworks } = await import('../lib/epay/epay-usdt')
    if (isUsdtEnabled()) {
      const epayRail = railFieldsForType('EPAY', rails, isAgent, payroll.minWithdrawalUsd)
      const existing = byType.get('USDT')
      const usdt = {
        ...epayRail,
        /** Networks the user may bind (TRC20 / ERC20 …). */
        networks: enabledUsdtNetworks(),
      }
      methods.push(
        (existing
          ? { ...existing, bound: true as const, ...usdt }
          : {
              id: null,
              methodType: 'USDT' as const,
              bound: false as const,
              lastUsed: null,
              ...usdt,
            }) as (typeof methods)[number],
      )
    }

    return { methods, bankFields: rails.bankFields }
  },

  /** Full unmasked details for the owning user (`GET /payment-methods`). */
  serializeOwnerList(rows: Awaited<ReturnType<typeof userPaymentMethodRepository.findAllForUser>>) {
    return rows.map((r) => {
      const lastUsed = r.lastUsedAt?.toISOString() ?? null
      const full = mapPaymentMethodFull(r)
      if (full.methodType === 'USDT') {
        return {
          id: r.id,
          methodType: 'USDT' as const,
          network: full.network ?? null,
          address: full.address ?? null,
          lastUsed,
        }
      }
      if (full.methodType === 'BANK') {
        return {
          id: r.id,
          methodType: 'BANK' as const,
          firstName: full.firstName ?? null,
          lastName: full.lastName ?? null,
          bankName: full.bankName ?? null,
          branch: full.branch ?? null,
          ifscCode: full.ifscCode ?? null,
          accountNumber: full.accountNumber ?? null,
          upiId: full.upiId ?? null,
          email: full.email ?? null,
          phone: full.phone ?? null,
          lastUsed,
        }
      }
      return {
        id: r.id,
        methodType: 'EPAY' as const,
        epayEmail: full.epayEmail ?? null,
        lastUsed,
      }
    })
  },

  async touchLastUsed(userId: string, paymentMethodId: string) {
    await userPaymentMethodRepository.touchLastUsed(paymentMethodId, userId)
    await redisClient.del(RedisKeys.userPaymentMethods(userId))
  },
}
