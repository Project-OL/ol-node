/**
 * USDT pay-in for agents' trading top-ups + admin review decisions, on a REAL Postgres.
 * Only the Epay HTTP client, the agency pause gate and outbound queues are stubbed.
 */
import { randomBytes } from 'crypto'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  process.env.EPAY_USDT_ENABLED = 'true'
  process.env.EPAY_USDT_NETWORKS = 'TRC20,ERC20'
})

vi.mock('../../src/queues/platform-message.queue', () => ({
  enqueuePlatformWithdrawalMessage: vi.fn().mockResolvedValue(undefined),
  enqueuePlatformLedgerMessage: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../src/services/agency.service', () => ({
  agencyService: { enforcePauseGate: vi.fn().mockResolvedValue(undefined) },
}))
const alert = vi.fn()
vi.mock('../../src/services/payment-attention.service', () => ({
  paymentAttentionService: { alert: (...a: unknown[]) => alert(...a) },
}))
const createCryptoPayin = vi.fn()
const queryPayin = vi.fn()
vi.mock('../../src/lib/epay/epay-gateway.client', async () => {
  const actual = await vi.importActual<
    typeof import('../../src/lib/epay/epay-gateway.client')
  >('../../src/lib/epay/epay-gateway.client')
  return {
    ...actual,
    isEpayConfigured: () => true,
    epayGateway: {
      createCryptoPayin: (...a: unknown[]) => createCryptoPayin(...a),
      queryPayin: (...a: unknown[]) => queryPayin(...a),
    },
  }
})

import { prisma } from '../../src/config/database'
import { redisClient } from '../../src/config/redis'
import { coinTradingService } from '../../src/services/coinTrading.service'
import { epayPayinService } from '../../src/services/epay-payin.service'
import { paymentReviewService } from '../../src/services/payment-review.service'

const rid = () => randomBytes(6).toString('hex')

afterAll(async () => {
  await prisma.$disconnect()
  redisClient.disconnect()
})

beforeEach(() => {
  createCryptoPayin.mockReset()
  createCryptoPayin.mockImplementation(async (p: { merchantOrderNo: string; chainName: string }) => ({
    merchantOrderNo: p.merchantOrderNo,
    epayOrderNo: `EP-${rid()}`,
    status: '1',
    depositAddress: 'TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE',
    chainName: p.chainName,
    paymentAmount: '100.2',
    singleMin: '0',
    singleMax: '9999999',
  }))
  queryPayin.mockReset()
  alert.mockReset()
})

async function agentWithPackage() {
  const publicId = BigInt(10_000_000 + Math.floor(Math.random() * 89_999_999))
  const user = await prisma.user.create({
    data: { username: `u_${rid()}`, publicId, defaultPublicId: publicId, country: 'IN', isAgent: true },
  })
  const pkg = await prisma.coinTradingTopupPackage.upsert({
    where: { tradingCoins_priceCents: { tradingCoins: 1_000_000n, priceCents: 10_000 } },
    create: { tradingCoins: 1_000_000n, priceCents: 10_000, coinsPerUsd: 10_000, isActive: true },
    update: { isActive: true },
  })
  return { user, pkg }
}

async function tradingBalance(userId: string) {
  const w = await prisma.wallet.findUnique({
    where: { userId_currencyType: { userId, currencyType: 'TRADING_COIN' } },
  })
  if (!w) return 0n
  const last = await prisma.coinLedgerEntry.findFirst({
    where: { walletId: w.id },
    orderBy: { createdAt: 'desc' },
  })
  return last?.balanceAfter ?? 0n
}

async function usdtOrder() {
  const { user, pkg } = await agentWithPackage()
  const r = await coinTradingService.initiateTopup(user.id, {
    packageId: pkg.id,
    currency: 'USD',
    payCurrency: 'USDT',
    network: 'trc20',
    idempotencyKey: `k-${rid()}`,
  })
  return { user, r }
}

describe('USDT pay-in (real Postgres)', () => {
  it('returns a deposit address and credits once on status 7, keeping the txid', async () => {
    const { user, r } = await usdtOrder()
    expect(r.paymentUrl).toBeNull()
    expect(r.payCurrency).toBe('USDT')
    expect(r.usdt).toMatchObject({
      network: 'TRC20',
      depositAddress: 'TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE',
      payAmount: '100.2',
    })
    expect(createCryptoPayin).toHaveBeenCalledWith(
      expect.objectContaining({ amountUsdt: '100.00', chainName: 'USDT-TRC20' }),
    )
    queryPayin.mockResolvedValue({
      merchantOrderNo: r.merchantOrderNo,
      status: '7',
      amount: '100.00',
      currency: 'USDT',
      receiveCurrency: 'USDT',
      paymentAmount: '100.2',
      txid: '9f1c0ffee',
    })
    const [a, b] = await Promise.all([
      epayPayinService.settlePayin(r.merchantOrderNo!, 'callback'),
      epayPayinService.settlePayin(r.merchantOrderNo!, 'reconcile'),
    ])
    expect([a, b].filter((x) => x === 'CREDITED')).toHaveLength(1)
    expect(await tradingBalance(user.id)).toBe(1_000_000n)
    const o = await prisma.coinTradingTopupOrder.findUniqueOrThrow({ where: { id: r.orderId } })
    expect(o).toMatchObject({
      status: 'COMPLETED',
      txid: '9f1c0ffee',
      payCurrency: 'USDT',
      currency: 'USDT',
      paidCurrency: 'USDT',
    })
  })

  it('an unsupported network is refused before anything is created', async () => {
    const { user, pkg } = await agentWithPackage()
    await expect(
      coinTradingService.initiateTopup(user.id, {
        packageId: pkg.id,
        currency: 'USD',
        payCurrency: 'USDT',
        network: 'SOLANA',
      }),
    ).rejects.toMatchObject({ code: 'USDT_NETWORK_UNSUPPORTED' })
    expect(createCryptoPayin).not.toHaveBeenCalled()
  })

  it('status 11 (wrong amount) → REVIEW; CREDIT_PAID waits for Epay, then credits pro rata once', async () => {
    const { user, r } = await usdtOrder()
    queryPayin.mockResolvedValue({
      merchantOrderNo: r.merchantOrderNo,
      status: '11',
      amount: '100.00',
      receiveAmount: '95.00',
      paymentAmount: '95.2',
      paymentCurrency: 'USDT',
    })
    expect(await epayPayinService.settlePayin(r.merchantOrderNo!, 'callback')).toBe('REVIEW')
    expect(alert).toHaveBeenCalledWith('PAYMENT_REVIEW_NEEDED', user.id, expect.stringContaining('EPAY_EXCEPTION'))

    const d = await paymentReviewService.decideTradingTopup({
      orderId: r.orderId,
      decision: 'CREDIT_PAID',
      adminUserId: 'admin-1',
      adminRole: 'SUPER_ADMIN',
    })
    expect(d).toMatchObject({ status: 'REVIEW', waitingForEpay: true, units: '950000' })
    expect(await tradingBalance(user.id)).toBe(0n)

    // The admin confirms it in the Epay client → status 7.
    queryPayin.mockResolvedValue({ merchantOrderNo: r.merchantOrderNo, status: '7', amount: '100.00' })
    const results = await Promise.all([
      epayPayinService.settlePayin(r.merchantOrderNo!, 'callback'),
      epayPayinService.settlePayin(r.merchantOrderNo!, 'reconcile'),
    ])
    expect(results.filter((x) => x === 'CREDITED')).toHaveLength(1)
    expect(await tradingBalance(user.id)).toBe(950_000n)
    const cash = await prisma.companyCashEntry.findMany({
      where: { ledgerRefId: r.merchantOrderNo!, reason: 'AGENCY_TRADING_PURCHASE' },
    })
    expect(cash.map((c) => c.amountUsd.toFixed(2))).toEqual(['95.00'])
  })

  it('REJECT closes a held order with no credit', async () => {
    const { user, r } = await usdtOrder()
    queryPayin.mockResolvedValue({ merchantOrderNo: r.merchantOrderNo, status: '11', receiveAmount: '50.00' })
    await epayPayinService.settlePayin(r.merchantOrderNo!, 'callback')
    const d = await paymentReviewService.decideTradingTopup({
      orderId: r.orderId,
      decision: 'REJECT',
      note: 'asked Epay to return it',
      adminUserId: 'admin-1',
      adminRole: 'SUPER_ADMIN',
    })
    expect(d.status).toBe('FAILED')
    expect(await tradingBalance(user.id)).toBe(0n)
  })

  it('an unpaid USDT order expires on its own window; a late payment is credited manually by a super admin only', async () => {
    const { user, r } = await usdtOrder()
    await prisma.coinTradingTopupOrder.update({
      where: { id: r.orderId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    })
    queryPayin.mockResolvedValue({ merchantOrderNo: r.merchantOrderNo, status: '1' })
    expect(await epayPayinService.settlePayin(r.merchantOrderNo!, 'reconcile')).toBe('EXPIRED')

    await expect(
      paymentReviewService.decideTradingTopup({
        orderId: r.orderId,
        decision: 'CREDIT_MANUAL',
        paidUsd: '100.00',
        note: 'Epay adjusted it',
        adminUserId: 'admin-2',
        adminRole: 'FINANCE',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })

    const d = await paymentReviewService.decideTradingTopup({
      orderId: r.orderId,
      decision: 'CREDIT_MANUAL',
      paidUsd: '100.00',
      note: 'Epay account manager adjusted the late payment (ticket 123)',
      adminUserId: 'admin-1',
      adminRole: 'SUPER_ADMIN',
    })
    expect(d.status).toBe('COMPLETED')
    expect(await tradingBalance(user.id)).toBe(1_000_000n)
    await expect(
      paymentReviewService.decideTradingTopup({
        orderId: r.orderId,
        decision: 'CREDIT_MANUAL',
        paidUsd: '100.00',
        note: 'again',
        adminUserId: 'admin-1',
        adminRole: 'SUPER_ADMIN',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' })
    expect(await tradingBalance(user.id)).toBe(1_000_000n)
  })
})
