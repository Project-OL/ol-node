/**
 * USDT withdrawals (agents) on a REAL Postgres. Only the Epay HTTP client, the face / PIN
 * checks and outbound queues are stubbed.
 *  - bind: per-network address format check; the method is listed while USDT is on
 *  - payout: create (status 9, frozen) → confirm → SUCCESS → withdrawal WAITING; USDT currency
 *  - a lost confirm is repaired by reconcile (one create, money moves once)
 *  - a lapsed order (status 8) fails cleanly and can be paid again
 *  - automatic payouts keep the USD and USDT balances apart
 */
import { randomBytes } from 'crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  process.env.EPAY_PAYOUT_ENABLED = 'true'
  process.env.EPAY_USDT_ENABLED = 'true'
  process.env.EPAY_USDT_NETWORKS = 'TRC20,ERC20'
})

vi.mock('../../src/repositories/faceVerification.repository', () => ({
  faceVerificationRepository: { isIndexedForUser: vi.fn().mockResolvedValue(true) },
}))
vi.mock('../../src/services/security-password.service', () => ({
  securityPasswordService: { verifyCurrentPassword: vi.fn().mockResolvedValue(undefined) },
}))
vi.mock('../../src/services/withdrawalPayoutRailConfig.service', async () => {
  const actual = await vi.importActual<
    typeof import('../../src/services/withdrawalPayoutRailConfig.service')
  >('../../src/services/withdrawalPayoutRailConfig.service')
  const rails = {
    epay: {
      feeRateBp: 0,
      feePercent: 0,
      arrivalTime: 'x',
      enabled: true,
      enabledForAgents: true,
      enabledForUsers: false,
      minWithdrawalUsd: 1,
    },
    bank: { feeRateBp: 0, feePercent: 0, arrivalTime: 'y', enabled: true },
    bankFields: [],
    updatedAt: new Date().toISOString(),
  }
  return {
    railEnabledFor: actual.railEnabledFor,
    withdrawalPayoutRailConfigService: {
      assertRailEnabled: vi.fn().mockResolvedValue(undefined),
      getPublicConfig: vi.fn(async () => rails),
      isAgentUser: vi.fn(async () => true),
    },
  }
})
vi.mock('../../src/queues/platform-message.queue', () => ({
  enqueuePlatformWithdrawalMessage: vi.fn().mockResolvedValue(undefined),
  enqueuePlatformLedgerMessage: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../src/queues/payroll.queue', () => ({
  payrollSlaQueue: {},
  msUntil: () => 0,
  enqueuePayrollSla: vi.fn(),
  removePayrollSla: vi.fn(),
  enqueuePayrollWaiting: vi.fn(),
  removePayrollWaiting: vi.fn(),
  enqueuePlatformWaiting: vi.fn(),
  removePlatformWaiting: vi.fn(),
}))
vi.mock('../../src/services/payment-attention.service', () => ({
  paymentAttentionService: { alert: vi.fn() },
}))

const createCryptoPayout = vi.fn()
const confirmPayout = vi.fn()
const queryPayout = vi.fn()
const createEpayTransfer = vi.fn()
const getBalance = vi.fn()
vi.mock('../../src/lib/epay/epay-gateway.client', async () => {
  const actual = await vi.importActual<
    typeof import('../../src/lib/epay/epay-gateway.client')
  >('../../src/lib/epay/epay-gateway.client')
  return {
    ...actual,
    isEpayConfigured: () => true,
    epayGateway: {
      createCryptoPayout: (...a: unknown[]) => createCryptoPayout(...a),
      confirmPayout: (...a: unknown[]) => confirmPayout(...a),
      queryPayout: (...a: unknown[]) => queryPayout(...a),
      createEpayTransfer: (...a: unknown[]) => createEpayTransfer(...a),
      getBalance: (...a: unknown[]) => getBalance(...a),
    },
  }
})

import { prisma } from '../../src/config/database'
import { redisClient } from '../../src/config/redis'
import { userPaymentMethodService } from '../../src/services/userPaymentMethod.service'
import { withdrawalService } from '../../src/services/withdrawal.service'
import { epayPayoutService } from '../../src/services/epay-payout.service'
import { epayAutoPayoutService } from '../../src/services/epay-auto-payout.service'

const rid = () => randomBytes(6).toString('hex')
const TRON = 'TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE'
const DAY = 86_400_000

afterAll(async () => {
  await prisma.$disconnect()
  redisClient.disconnect()
})

beforeAll(async () => {
  await prisma.payrollConfig.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} })
})

beforeEach(async () => {
  for (const m of [createCryptoPayout, confirmPayout, queryPayout, createEpayTransfer, getBalance]) {
    m.mockReset()
  }
  createCryptoPayout.mockImplementation(async (p: { merchantOrderNo: string; amount: string }) => ({
    merchantOrderNo: p.merchantOrderNo,
    epayOrderNo: `EP-${rid()}`,
    status: '9',
    amount: p.amount,
    fee: '1',
  }))
  // Confirm answers are not trusted (unverifiable sign): the outcome comes from the query.
  confirmPayout.mockResolvedValue(undefined)
  queryPayout.mockImplementation(async (no: string) => ({ merchantOrderNo: no, status: '1' }))
  getBalance.mockImplementation(async (cur: string) => ({ currency: cur, balance: '1000000' }))
  await prisma.withdrawal.updateMany({
    where: { status: 'PENDING_PLATFORM' },
    data: { status: 'FAILED', failReason: 'test isolation' },
  })
  await prisma.$executeRaw`UPDATE epay_payout_orders SET created_at = created_at - interval '2 days'`
})

async function agentWithPoints() {
  const publicId = BigInt(10_000_000 + Math.floor(Math.random() * 89_999_999))
  const user = await prisma.user.create({
    data: {
      username: `ua_${rid()}`,
      publicId,
      defaultPublicId: publicId,
      country: 'IN',
      status: 'active',
      isAgent: true,
    },
  })
  const wallet = await prisma.wallet.create({ data: { userId: user.id, currencyType: 'POINT' } })
  await prisma.pointLedgerEntry.create({
    data: {
      walletId: wallet.id,
      direction: 'CREDIT',
      txType: 'ADJUSTMENT',
      amount: 1_000_000_000n,
      balanceAfter: 1_000_000_000n,
      idempotencyKey: `seed-${rid()}`,
    },
  })
  return user
}

async function usdtWithdrawal(usd: number, opts: { addressAgeMs?: number } = {}) {
  const user = await agentWithPoints()
  await userPaymentMethodService.bindUsdt(user.id, { network: 'trc20', address: TRON }, 'pin')
  const method = await prisma.userPaymentMethod.update({
    where: { userId_methodType: { userId: user.id, methodType: 'USDT' } },
    data: { cryptoAddressChangedAt: new Date(Date.now() - (opts.addressAgeMs ?? 3 * DAY)) },
  })
  const created = await withdrawalService.createWithdrawal(user.id, {
    grossPoints: BigInt(usd * 10_000),
    paymentMethodId: method.id,
    idempotencyKey: `k-${rid()}`,
  })
  return { user, withdrawalId: created.withdrawalId }
}

const statusOf = async (id: string) =>
  (await prisma.withdrawal.findUniqueOrThrow({ where: { id } })).status

describe('USDT withdrawals (real Postgres)', () => {
  it('bind checks the address format per network and lists the method', async () => {
    const user = await agentWithPoints()
    await expect(
      userPaymentMethodService.bindUsdt(user.id, { network: 'TRC20', address: '0xabc' }, 'pin'),
    ).rejects.toMatchObject({ code: 'INVALID_USDT_ADDRESS' })
    await expect(
      userPaymentMethodService.bindUsdt(user.id, { network: 'SOL', address: TRON }, 'pin'),
    ).rejects.toMatchObject({ code: 'USDT_NETWORK_UNSUPPORTED' })
    await userPaymentMethodService.bindUsdt(user.id, { network: 'trc20', address: TRON }, 'pin')
    const mine = await userPaymentMethodService.getMyMethods(user.id)
    const usdt = mine.methods.find((m) => m.methodType === 'USDT') as Record<string, unknown>
    expect(usdt).toMatchObject({ bound: true, network: 'TRC20', address: TRON, minWithdrawalUsd: 1 })
  })

  it('create (9) → confirm → SUCCESS → withdrawal WAITING, paid in USDT to the address', async () => {
    const { withdrawalId } = await usdtWithdrawal(1000)
    const r = await epayPayoutService.payWithdrawalViaEpay('admin-1', withdrawalId)
    expect(r.status).toBe('SUBMITTED')
    expect(createCryptoPayout).toHaveBeenCalledWith(
      expect.objectContaining({ chainType: 'USDT-TRC20', address: TRON, country: 'IN' }),
    )
    expect(confirmPayout).toHaveBeenCalledTimes(1)
    const row = await prisma.epayPayoutOrder.findFirstOrThrow({ where: { withdrawalId } })
    expect(row).toMatchObject({ payoutKind: 'CRYPTO', currency: 'USDT', status: 'SUBMITTED' })

    queryPayout.mockResolvedValue({ merchantOrderNo: row.merchantOrderNo, status: '7', fee: '1' })
    expect(await epayPayoutService.settlePayout(row.merchantOrderNo, 'callback')).toBe('SUCCESS')
    expect(await statusOf(withdrawalId)).toBe('WAITING')
    const tx = await prisma.paymentTransaction.findFirst({
      where: { externalId: row.merchantOrderNo, kind: 'PAYOUT' },
    })
    expect(tx?.currency).toBe('USDT')
  })

  it('a lost confirm is repaired by reconcile: one create, confirmed again, paid once', async () => {
    const { withdrawalId } = await usdtWithdrawal(1000)
    confirmPayout.mockRejectedValueOnce(Object.assign(new Error('socket hang up'), {}))
    const r = await epayPayoutService.payWithdrawalViaEpay('admin-1', withdrawalId)
    expect(r.status).toBe('UNKNOWN')
    const row = await prisma.epayPayoutOrder.findFirstOrThrow({ where: { withdrawalId } })

    // Epay still has it frozen (9): reconcile confirms; this time it lands.
    queryPayout.mockResolvedValueOnce({ merchantOrderNo: row.merchantOrderNo, status: '9' })
    queryPayout.mockResolvedValueOnce({ merchantOrderNo: row.merchantOrderNo, status: '7' })
    expect(await epayPayoutService.settlePayout(row.merchantOrderNo, 'reconcile')).toBe('SUCCESS')
    expect(createCryptoPayout).toHaveBeenCalledTimes(1)
    expect(confirmPayout).toHaveBeenCalledTimes(2)
    expect(await statusOf(withdrawalId)).toBe('WAITING')
    // A second admin click cannot start another payout.
    await expect(epayPayoutService.payWithdrawalViaEpay('admin-1', withdrawalId)).rejects.toBeTruthy()
  })

  it('a lapsed order (status 8) fails cleanly and can be paid again', async () => {
    const { withdrawalId } = await usdtWithdrawal(1000)
    confirmPayout.mockRejectedValueOnce(new Error('timeout'))
    await epayPayoutService.payWithdrawalViaEpay('admin-1', withdrawalId)
    const row = await prisma.epayPayoutOrder.findFirstOrThrow({ where: { withdrawalId } })
    queryPayout.mockResolvedValueOnce({ merchantOrderNo: row.merchantOrderNo, status: '8' })
    expect(await epayPayoutService.settlePayout(row.merchantOrderNo, 'reconcile')).toBe('FAILED')
    expect(await statusOf(withdrawalId)).toBe('PENDING_PLATFORM')
    const again = await epayPayoutService.payWithdrawalViaEpay('admin-1', withdrawalId)
    expect(again.status).toBe('SUBMITTED')
    expect(createCryptoPayout).toHaveBeenCalledTimes(2)
  })

  it('automatic payouts keep USD and USDT balances apart', async () => {
    await prisma.epayAutoPayoutConfig.upsert({
      where: { id: 1 },
      create: { id: 1, enabled: true },
      update: {
        enabled: true,
        maxSinglePayoutUsd: 5000,
        userDailyCapUsd: 10000,
        platformDailyCapUsd: 50000,
        emailChangeHoldHours: 48,
        minBalanceBufferUsd: 0,
        feeReserveUsd: 1,
      },
    })
    await redisClient.del('epay:auto-payout:low-balance-alerted').catch(() => {})
    getBalance.mockImplementation(async (cur: string) => ({
      currency: cur,
      balance: cur === 'USD' ? '10.00' : '5000.00',
    }))
    // An older USD (Epay email) withdrawal, then a USDT one.
    const usdUser = await agentWithPoints()
    const usdMethod = await prisma.userPaymentMethod.create({
      data: {
        userId: usdUser.id,
        methodType: 'EPAY',
        epayEmail: `${rid()}@example.invalid`,
        epayEmailChangedAt: new Date(Date.now() - 3 * DAY),
      },
    })
    const usdW = await withdrawalService.createWithdrawal(usdUser.id, {
      grossPoints: 10_000_000n,
      paymentMethodId: usdMethod.id,
      idempotencyKey: `k-${rid()}`,
    })
    const usdt = await usdtWithdrawal(1000)

    const run = await epayAutoPayoutService.runOnce()
    expect(run.lowBalance).toEqual(['USD'])
    expect(run.paid.map((p) => [p.withdrawalId, p.currency])).toEqual([[usdt.withdrawalId, 'USDT']])
    expect(run.balances).toMatchObject({ USD: '10.00', USDT: '5000.00' })
    expect(await statusOf(usdW.withdrawalId)).toBe('PENDING_PLATFORM')
    expect(createEpayTransfer).not.toHaveBeenCalled()
    await prisma.epayAutoPayoutConfig.update({ where: { id: 1 }, data: { enabled: false } })
  })

  it("when Epay's balance API does not take USDT, Epay's own 10015 refusal is the check", async () => {
    await prisma.epayAutoPayoutConfig.update({ where: { id: 1 }, data: { enabled: true } })
    await redisClient.del('epay:auto-payout:low-balance-alerted:USDT').catch(() => {})
    const { EpayRejectedError } = await import('../../src/lib/epay/epay-gateway.client')
    getBalance.mockImplementation(async (cur: string) => {
      if (cur === 'USDT') throw new EpayRejectedError('/payoutApi/getBalance', 1004, 'Invalid parameter currency(USD,JPY,HKD,GBP,EUR)')
      return { currency: cur, balance: '1000000' }
    })
    const first = await usdtWithdrawal(1000)
    const second = await usdtWithdrawal(1000)
    // The USDT balance is too low at Epay: the first create is refused with 10015.
    createCryptoPayout.mockRejectedValueOnce(new EpayRejectedError('/payoutApi/createCryptoTransaction', 10015, 'Insufficient balance'))
    const run = await epayAutoPayoutService.runOnce()
    expect(run.balances.USDT).toBe('UNCHECKED')
    expect(run.lowBalance).toEqual(['USDT'])
    expect(createCryptoPayout).toHaveBeenCalledTimes(1) // the younger one waits
    expect(await statusOf(first.withdrawalId)).toBe('PENDING_PLATFORM')
    expect(await statusOf(second.withdrawalId)).toBe('PENDING_PLATFORM')
    await prisma.epayAutoPayoutConfig.update({ where: { id: 1 }, data: { enabled: false } })
  })
})
