import {
  CoinTxType,
  LedgerDirection,
  PointTxType,
  Prisma,
  WalletCurrencyType,
} from '@prisma/client'
import { prismaRead } from '../config/database'
import { POINTS_PER_USD, unitsToUsd } from '../utils/points-currency'
import {
  profitFromCoinToPointSplit,
  profitFromFullCoinSink,
  profitFromWithdrawalFee,
} from '../utils/platform-profit'
import { companyCashService } from './companyCash.service'
import { platformProfitService } from './platform-profit.service'
import { ledgerAccountRoleService, type HouseAccounts } from './ledgerAccountRole.service'
import { treasuryFlowService } from './treasuryFlow.service'
import { AppError } from '../middlewares/errorHandler'
import { ledgerFloatSnapshotRepository } from '../repositories/ledgerFloatSnapshot.repository'

/**
 * Master ledger — unit-based accounting at a fixed 10,000 units = $1.
 *
 * Accounts are either HOUSE (treasury + company agency) or CUSTOMER. House
 * balances are unsold inventory, not liabilities; their outflows are imputed
 * sales. Because consumption moves value out of customer float by exactly the
 * margin retained, the two reports cross-validate:
 *
 *   gross sale units − company payout units = Δ customer float + operating profit
 *
 * Promo grants and reward mints cancel out of that identity (they raise float
 * and lower operating profit equally), so a non-zero delta means a real problem
 * — most often a house account that was never registered, or an admin
 * reallocation with only one of its two legs tagged.
 */

export type LedgerGrain = 'today' | 'yesterday' | 'month' | 'quarter' | 'year' | 'custom'

/** Maximum inclusive span for custom ledger periods (730 days). */
export const MAX_CUSTOM_LEDGER_PERIOD_MS = 730 * 24 * 60 * 60 * 1000

export type LedgerLine = {
  id: string
  label: string
  units: string
  usd: string
}

function line(id: string, label: string, units: bigint): LedgerLine {
  return { id, label, units: units.toString(), usd: unitsToUsd(units) }
}

function dateFilter(from?: Date, to?: Date): Prisma.DateTimeFilter | undefined {
  if (!from && !to) return undefined
  return {
    ...(from ? { gte: from } : {}),
    ...(to ? { lt: to } : {}),
  }
}

function startOfUtcMonth(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, 0, 0, 0, 0))
}

function startOfUtcQuarter(d: Date): Date {
  const q = Math.floor(d.getUTCMonth() / 3) * 3
  return new Date(Date.UTC(d.getUTCFullYear(), q, 1, 0, 0, 0, 0))
}

function startOfUtcYear(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), 0, 1, 0, 0, 0, 0))
}

function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0))
}

/** Reject custom periods longer than {@link MAX_CUSTOM_LEDGER_PERIOD_MS}. */
export function assertCustomLedgerPeriodSpan(from: Date, to: Date): void {
  if (to.getTime() - from.getTime() > MAX_CUSTOM_LEDGER_PERIOD_MS) {
    throw new AppError(400, 'Custom period cannot exceed 730 days (2 years)', 'INVALID_REQUEST')
  }
  if (to.getTime() <= from.getTime()) {
    throw new AppError(400, 'Period end must be after period start', 'INVALID_REQUEST')
  }
}

export function resolveLedgerPeriod(params: {
  from?: Date
  to?: Date
  grain?: LedgerGrain
  now?: Date
}): { from: Date; to: Date; grain: LedgerGrain } {
  const now = params.now ?? new Date()
  const grain = params.grain ?? (params.from || params.to ? 'custom' : 'month')
  if (grain === 'custom' && (params.from || params.to)) {
    const from = params.from ?? new Date(0)
    const to = params.to ?? now
    assertCustomLedgerPeriodSpan(from, to)
    return { from, to, grain }
  }
  if (grain === 'today') {
    const from = startOfUtcDay(now)
    const to = new Date(from.getTime() + 24 * 60 * 60 * 1000)
    return { from, to, grain }
  }
  if (grain === 'yesterday') {
    const to = startOfUtcDay(now)
    const from = new Date(to.getTime() - 24 * 60 * 60 * 1000)
    return { from, to, grain }
  }
  if (grain === 'year') {
    const from = startOfUtcYear(now)
    const to = new Date(Date.UTC(now.getUTCFullYear() + 1, 0, 1))
    return { from, to, grain }
  }
  if (grain === 'quarter') {
    const from = startOfUtcQuarter(now)
    const to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 3, 1))
    return { from, to, grain }
  }
  const from = startOfUtcMonth(now)
  const to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1))
  return { from, to, grain: 'month' }
}

/** Which side of the house/customer split a ledger aggregate should cover. */
type Owner = 'customer' | 'house' | 'any'

/**
 * Admin diamond adjustments. `adminCurrency.service` writes `GAME_ADJUSTMENT` on the
 * DIAMOND wallet; plain `ADJUSTMENT` is matched too so hand-written corrections count.
 */
const ADMIN_DIAMOND_TX = [CoinTxType.ADJUSTMENT, CoinTxType.GAME_ADJUSTMENT]

/**
 * Admin adjustments tagged `metadata.reallocation = true` move existing value between
 * two customers by hand (debit one, credit the other) — e.g. doing an agent's transfer
 * for them. Untagged, the credit reads as a direct admin sale and the debit as a
 * clawback, overstating both cash and operating profit by the amount moved. Tagged legs
 * are left out of both lines; tag both legs, or the reconciliation delta shows the
 * unmatched half.
 */
type Reallocation = 'exclude' | 'only'

/**
 * One grouped bucket of ledger legs. `promo` mirrors `metadata.promotional = true`;
 * `realloc` mirrors `metadata.reallocation = true` (see {@link Reallocation}).
 */
type LedgerTotalsRow = {
  tx_type: string
  direction: string
  currency: string
  is_house: boolean
  promo: boolean
  realloc: boolean
  units: bigint
}

type LedgerTotals = { coin: LedgerTotalsRow[]; point: LedgerTotalsRow[] }

/**
 * Neither ledger table has a `created_at` index, so every separate SUM was a full scan —
 * a dashboard fired ~70 of them concurrently. Instead each (window, house set) is scanned
 * once per table, grouped finely enough that every {@link sumCoin} / {@link sumPoint}
 * becomes an in-memory filter. The promise is shared for a few seconds so the period,
 * stock and redemption-rate readers of one `/ledger/pnl` call reuse each other's scans.
 */
const LEDGER_TOTALS_TTL_MS = 10_000
const ledgerTotalsMemo = new Map<string, { at: number; value: Promise<LedgerTotals> }>()

function ledgerTotals(house: HouseAccounts, from?: Date, to?: Date): Promise<LedgerTotals> {
  const ids = [...house.allIds].sort()
  const key = `${from?.getTime() ?? ''}|${to?.getTime() ?? ''}|${ids.join(',')}`
  const now = Date.now()
  for (const [k, v] of ledgerTotalsMemo) {
    if (now - v.at > LEDGER_TOTALS_TTL_MS) ledgerTotalsMemo.delete(k)
  }
  const hit = ledgerTotalsMemo.get(key)
  if (hit) return hit.value
  const value = loadLedgerTotals(ids, from, to)
  value.catch(() => ledgerTotalsMemo.delete(key))
  ledgerTotalsMemo.set(key, { at: now, value })
  return value
}

async function loadLedgerTotals(ids: string[], from?: Date, to?: Date): Promise<LedgerTotals> {
  const houseIds =
    ids.length === 0
      ? Prisma.sql`ARRAY[]::uuid[]`
      : Prisma.sql`ARRAY[${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))}]::uuid[]`
  const window = Prisma.sql`
    ${from ? Prisma.sql`AND e.created_at >= ${from}` : Prisma.empty}
    ${to ? Prisma.sql`AND e.created_at < ${to}` : Prisma.empty}`
  const grouped = (table: Prisma.Sql) => Prisma.sql`
    SELECT e.tx_type::text AS tx_type,
           e.direction::text AS direction,
           w.currency_type::text AS currency,
           (w.user_id = ANY(${houseIds})) AS is_house,
           COALESCE(e.metadata -> 'promotional' = 'true'::jsonb, false) AS promo,
           COALESCE(e.metadata -> 'reallocation' = 'true'::jsonb, false) AS realloc,
           SUM(e.amount)::bigint AS units
    FROM ${table} e
    JOIN wallets w ON w.id = e.wallet_id
    WHERE true ${window}
    GROUP BY 1, 2, 3, 4, 5, 6`
  const [coin, point] = await Promise.all([
    prismaRead.$queryRaw<LedgerTotalsRow[]>(grouped(Prisma.sql`coin_ledger_entries`)),
    prismaRead.$queryRaw<LedgerTotalsRow[]>(grouped(Prisma.sql`point_ledger_entries`)),
  ])
  return { coin, point }
}

function pickTotals(
  rows: LedgerTotalsRow[],
  params: {
    direction: LedgerDirection
    txTypes: string[]
    currency?: WalletCurrencyType
    promotionalOnly?: boolean
    reallocation?: Reallocation
    owner: Owner
  },
): bigint {
  let sum = 0n
  for (const r of rows) {
    if (r.direction !== params.direction) continue
    if (!params.txTypes.includes(r.tx_type)) continue
    if (params.currency && r.currency !== params.currency) continue
    if (params.promotionalOnly && !r.promo) continue
    if (params.reallocation === 'exclude' && r.realloc) continue
    if (params.reallocation === 'only' && !r.realloc) continue
    if (params.owner === 'house' && !r.is_house) continue
    if (params.owner === 'customer' && r.is_house) continue
    sum += BigInt(r.units)
  }
  return sum
}

async function sumCoin(params: {
  direction: LedgerDirection
  txTypes: CoinTxType[]
  currency: WalletCurrencyType
  from?: Date
  to?: Date
  promotionalOnly?: boolean
  reallocation?: Reallocation
  owner?: Owner
  house?: HouseAccounts
}): Promise<bigint> {
  // Without a house set the owner filter never applied, so any owner reads as 'any'.
  const owner = params.house ? (params.owner ?? 'any') : 'any'
  const house = params.house ?? (await ledgerAccountRoleService.getHouseAccounts())
  const totals = await ledgerTotals(house, params.from, params.to)
  return pickTotals(totals.coin, { ...params, owner })
}

async function sumPoint(params: {
  direction: LedgerDirection
  txTypes: PointTxType[]
  from?: Date
  to?: Date
  promotionalOnly?: boolean
  reallocation?: Reallocation
  owner?: Owner
  house?: HouseAccounts
}): Promise<bigint> {
  const owner = params.house ? (params.owner ?? 'any') : 'any'
  const house = params.house ?? (await ledgerAccountRoleService.getHouseAccounts())
  const totals = await ledgerTotals(house, params.from, params.to)
  return pickTotals(totals.point, { ...params, owner })
}

/**
 * Agency commission credited to customer agencies for one host tx type.
 *
 * Live-server mints video-call commission with no metadata at all, pointing `ref_id`
 * at the host's point ledger entry. Matching on the `hostTxType` tag alone silently
 * dropped those rows, so the agency cut never reduced video-call revenue and the
 * reconciliation identity broke by exactly that amount. Untagged rows are therefore
 * resolved through `ref_id`, the same fallback {@link sumGiftRelatedAgencyCommission}
 * already applies to gifts — and the two are disjoint, since a row resolves to one
 * host tx type only.
 */
async function sumAgencyCommission(params: {
  hostTxType: PointTxType
  from?: Date
  to?: Date
  house: HouseAccounts
}): Promise<bigint> {
  const ids = [...params.house.allIds]
  const houseClause =
    ids.length > 0
      ? Prisma.sql`AND w.user_id NOT IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})`
      : Prisma.empty
  const rows = await prismaRead.$queryRaw<{ sum: bigint | null }[]>(Prisma.sql`
    SELECT COALESCE(SUM(e.amount), 0)::bigint AS sum
    FROM point_ledger_entries e
    INNER JOIN wallets w ON w.id = e.wallet_id
    WHERE e.tx_type = 'AGENT_COMMISSION'
      AND e.direction = 'CREDIT'
      AND w.currency_type = 'POINT'
      ${params.from ? Prisma.sql`AND e.created_at >= ${params.from}` : Prisma.empty}
      ${params.to ? Prisma.sql`AND e.created_at < ${params.to}` : Prisma.empty}
      ${houseClause}
      AND (
        e.metadata->>'hostTxType' = ${params.hostTxType}
        OR (
          COALESCE(e.metadata->>'hostTxType', '') = ''
          AND EXISTS (
            SELECT 1
            FROM point_ledger_entries h
            WHERE h.id::text = e.ref_id
              AND h.tx_type = ${params.hostTxType}::"PointTxType"
              AND h.direction = 'CREDIT'
          )
        )
      )
  `)
  return rows[0]?.sum ?? 0n
}

type WalletBalRow = {
  currency: string
  is_agent: boolean
  user_id: string
  balance: bigint
}

async function loadWalletBalancesAt(at: Date): Promise<WalletBalRow[]> {
  const coinRows = await prismaRead.$queryRaw<WalletBalRow[]>(Prisma.sql`
    SELECT w.currency_type::text AS currency,
           u.is_agent AS is_agent,
           w.user_id::text AS user_id,
           COALESCE(e.balance_after, 0) AS balance
    FROM wallets w
    JOIN users u ON u.id = w.user_id
    LEFT JOIN LATERAL (
      SELECT balance_after
      FROM coin_ledger_entries
      WHERE wallet_id = w.id AND created_at < ${at}
      ORDER BY created_at DESC, id DESC
      LIMIT 1
    ) e ON true
    WHERE w.currency_type IN ('COIN', 'TRADING_COIN', 'DIAMOND')
  `)
  const pointRows = await prismaRead.$queryRaw<WalletBalRow[]>(Prisma.sql`
    SELECT w.currency_type::text AS currency,
           u.is_agent AS is_agent,
           w.user_id::text AS user_id,
           COALESCE(e.balance_after, 0) AS balance
    FROM wallets w
    JOIN users u ON u.id = w.user_id
    LEFT JOIN LATERAL (
      SELECT balance_after
      FROM point_ledger_entries
      WHERE wallet_id = w.id AND created_at < ${at}
      ORDER BY created_at DESC, id DESC
      LIMIT 1
    ) e ON true
    WHERE w.currency_type = 'POINT'
  `)
  return [...coinRows, ...pointRows]
}

/** All-time credits − debits across every coin and point leg before `at`. */
async function ledgerNetAt(at: Date, house: HouseAccounts): Promise<bigint> {
  const totals = await ledgerTotals(house, undefined, at)
  let net = 0n
  for (const r of [...totals.coin, ...totals.point]) {
    net += r.direction === LedgerDirection.CREDIT ? BigInt(r.units) : -BigInt(r.units)
  }
  return net
}

/** Raw unit buckets at an instant, split house vs customer. */
export type FloatBuckets = {
  customerCoins: bigint
  customerTradingCoins: bigint
  customerHostPoints: bigint
  customerAgencyPoints: bigint
  /** Diamonds a user still holds — redeemable 1:1 back to coins, so a liability. */
  customerDiamonds: bigint
  customerTotal: bigint
  houseCoins: bigint
  houseTradingCoins: bigint
  housePoints: bigint
  /** GAME_HOUSE diamond stock — wagers absorbed plus any admin-seeded inventory. */
  houseDiamonds: bigint
  houseTotal: bigint
  ledgerNet: bigint
  identityDelta: bigint
}

export const ZERO_FLOAT: FloatBuckets = {
  customerCoins: 0n,
  customerTradingCoins: 0n,
  customerHostPoints: 0n,
  customerAgencyPoints: 0n,
  customerDiamonds: 0n,
  customerTotal: 0n,
  houseCoins: 0n,
  houseTradingCoins: 0n,
  housePoints: 0n,
  houseDiamonds: 0n,
  houseTotal: 0n,
  ledgerNet: 0n,
  identityDelta: 0n,
}

/** Full wallet scan at `at`. Prefer {@link floatAt} so snapshots are reused. */
export async function computeFloatAt(at: Date, house: HouseAccounts): Promise<FloatBuckets> {
  const [rows, ledgerNet] = await Promise.all([loadWalletBalancesAt(at), ledgerNetAt(at, house)])

  const b: FloatBuckets = { ...ZERO_FLOAT, ledgerNet }
  for (const r of rows) {
    const bal = BigInt(r.balance ?? 0)
    const isHouse = house.allIds.has(r.user_id)
    if (r.currency === 'COIN') {
      if (isHouse) b.houseCoins += bal
      else b.customerCoins += bal
    } else if (r.currency === 'TRADING_COIN') {
      if (isHouse) b.houseTradingCoins += bal
      else b.customerTradingCoins += bal
    } else if (r.currency === 'DIAMOND') {
      if (isHouse) b.houseDiamonds += bal
      else b.customerDiamonds += bal
    } else if (r.currency === 'POINT') {
      if (isHouse) b.housePoints += bal
      else if (r.is_agent) b.customerAgencyPoints += bal
      else b.customerHostPoints += bal
    }
  }

  b.customerTotal =
    b.customerCoins +
    b.customerTradingCoins +
    b.customerHostPoints +
    b.customerAgencyPoints +
    b.customerDiamonds
  b.houseTotal = b.houseCoins + b.houseTradingCoins + b.housePoints + b.houseDiamonds
  // Identity spans every wallet: house + customer must equal global credit − debit.
  b.identityDelta = b.customerTotal + b.houseTotal - b.ledgerNet
  return b
}

/**
 * Float at `at`, served from the daily snapshot when one exists for that exact
 * instant. Period starts land on UTC day boundaries so they normally hit the
 * snapshot, leaving only the period end to be scanned live.
 */
export async function floatAt(
  at: Date,
  house: HouseAccounts,
  opts?: { allowSnapshot?: boolean },
): Promise<{ buckets: FloatBuckets; source: 'snapshot' | 'live' }> {
  if (opts?.allowSnapshot !== false) {
    const snap = await ledgerFloatSnapshotRepository.findAt(at)
    if (snap) {
      return {
        source: 'snapshot',
        buckets: {
          customerCoins: snap.customerCoins,
          customerTradingCoins: snap.customerTradingCoins,
          customerHostPoints: snap.customerHostPoints,
          customerAgencyPoints: snap.customerAgencyPoints,
          customerDiamonds: snap.customerDiamonds,
          customerTotal: snap.customerTotal,
          houseCoins: snap.houseCoins,
          houseTradingCoins: snap.houseTradingCoins,
          housePoints: snap.housePoints,
          houseDiamonds: snap.houseDiamonds,
          houseTotal: snap.houseTotal,
          ledgerNet: snap.ledgerNet,
          identityDelta: snap.identityDelta,
        },
      }
    }
  }
  return { source: 'live', buckets: await computeFloatAt(at, house) }
}

/** Company fiat actually paid out, expressed in units. */
async function companyPayoutUnits(from?: Date, to?: Date): Promise<bigint> {
  const rows = await prismaRead.$queryRaw<{ units: bigint | null }[]>(Prisma.sql`
    SELECT COALESCE(
             SUM(COALESCE(units_amount, ROUND(amount_usd * ${POINTS_PER_USD.toString()}::numeric)::bigint)),
             0
           ) AS units
    FROM company_cash_entries
    WHERE direction = 'OUT'
      AND promotional = false
      ${from ? Prisma.sql`AND created_at >= ${from}` : Prisma.empty}
      ${to ? Prisma.sql`AND created_at < ${to}` : Prisma.empty}
  `)
  return BigInt(rows[0]?.units ?? 0)
}

/** Units that left customer accounts back into a house account (sale refunds). */
async function returnsToHouseUnits(house: HouseAccounts, from?: Date, to?: Date): Promise<bigint> {
  if (house.allIds.size === 0) return 0n
  const ids = Prisma.join([...house.allIds].map((id) => Prisma.sql`${id}::uuid`))
  const [coin, point] = await Promise.all([
    prismaRead.$queryRaw<{ units: bigint | null }[]>(Prisma.sql`
      SELECT COALESCE(SUM(t.trading_coins_debited), 0) AS units
      FROM coin_trading_transfers t
      WHERE t.recipient_user_id IN (${ids})
        AND t.sender_agent_user_id NOT IN (${ids})
        AND t.reversed_at IS NULL
        ${from ? Prisma.sql`AND t.created_at >= ${from}` : Prisma.empty}
        ${to ? Prisma.sql`AND t.created_at < ${to}` : Prisma.empty}
    `),
    prismaRead.$queryRaw<{ units: bigint | null }[]>(Prisma.sql`
      SELECT COALESCE(SUM(t.points), 0) AS units
      FROM agent_point_transfers t
      WHERE t.recipient_agent_user_id IN (${ids})
        AND t.sender_agent_user_id NOT IN (${ids})
        ${from ? Prisma.sql`AND t.created_at >= ${from}` : Prisma.empty}
        ${to ? Prisma.sql`AND t.created_at < ${to}` : Prisma.empty}
    `),
  ])
  return BigInt(coin[0]?.units ?? 0) + BigInt(point[0]?.units ?? 0)
}

/**
 * Net diamonds the game house won over a period — the platform's game revenue.
 *
 * Measured from the settlement legs, never from the house balance delta, so seeding the
 * GAME_HOUSE account with admin-minted diamonds never reads as profit:
 *
 *   wagers absorbed − winnings paid out − bets refunded
 *
 * This is the operating counterpart to a wager leaving customer float: float drops by
 * the wager and rises by the payout, and this line moves by the same amounts with the
 * opposite sign, which is what keeps the reconciliation identity closed.
 *
 * Rounds where a house account is itself the player (someone playing from the treasury /
 * game-house login) move diamonds house → house, so they are excluded: the player legs on
 * house wallets are subtracted from the matching house legs. Left in, they made the edge
 * disagree with customer float by the house's own net winnings.
 */
async function gameHouseEdgeUnits(
  house: HouseAccounts,
  from?: Date,
  to?: Date,
): Promise<{ wagers: bigint; payouts: bigint; refunds: bigint; edge: bigint }> {
  if (house.allIds.size === 0) return { wagers: 0n, payouts: 0n, refunds: 0n, edge: 0n }
  const leg = (direction: LedgerDirection, txType: CoinTxType) =>
    sumCoin({
      direction,
      txTypes: [txType],
      currency: WalletCurrencyType.DIAMOND,
      from,
      to,
      owner: 'house',
      house,
    })
  const [wagersIn, payoutsOut, refundsOut, selfWagers, selfWins, selfRefunds] = await Promise.all([
    leg(LedgerDirection.CREDIT, CoinTxType.GAME_WAGER_IN),
    leg(LedgerDirection.DEBIT, CoinTxType.GAME_RESULT_OUT),
    leg(LedgerDirection.DEBIT, CoinTxType.GAME_REFUND_OUT),
    leg(LedgerDirection.DEBIT, CoinTxType.GAME_WAGER_OUT),
    leg(LedgerDirection.CREDIT, CoinTxType.GAME_RESULT_IN),
    leg(LedgerDirection.CREDIT, CoinTxType.GAME_REFUND_IN),
  ])
  const wagers = wagersIn - selfWagers
  const payouts = payoutsOut - selfWins
  const refunds = refundsOut - selfRefunds
  return { wagers, payouts, refunds, edge: wagers - payouts - refunds }
}

/**
 * Point rewards the platform mints. Normal / Royal Host rewards were missing until
 * 2026-09-25, which left the reconciliation short by exactly the host rewards claimed.
 */
const REWARD_POINT_TX = [
  PointTxType.LIVESTREAM_STREAK_REWARD,
  PointTxType.PLATFORM_REWARD,
  PointTxType.NORMAL_HOST_REWARD,
  PointTxType.NORMAL_HOST_BASIC_REWARD,
  PointTxType.HOST_INVITATION_REWARD,
  PointTxType.ROYAL_HOST_REWARD,
]

/**
 * Reward units minted into customer wallets: login, weekly top-up, platform and VIP
 * coin rewards plus streak / platform / Normal Host (tier + basic) / Royal Host point rewards. The operating P&L expenses these
 * the moment they are credited; the redemption estimate counts them as units issued.
 */
async function rewardMintUnits(house: HouseAccounts, from?: Date, to?: Date): Promise<bigint> {
  const coin = (txType: CoinTxType) =>
    sumCoin({
      direction: LedgerDirection.CREDIT,
      txTypes: [txType],
      currency: WalletCurrencyType.COIN,
      from,
      to,
      owner: 'customer',
      house,
    })
  const parts = await Promise.all([
    coin(CoinTxType.DAILY_LOGIN),
    coin(CoinTxType.WEEKLY_TOPUP),
    coin(CoinTxType.PLATFORM_REWARD),
    coin(CoinTxType.VIP_REWARD),
    sumPoint({
      direction: LedgerDirection.CREDIT,
      txTypes: REWARD_POINT_TX,
      from,
      to,
      owner: 'customer',
      house,
    }),
  ])
  return parts.reduce((a, b) => a + b, 0n)
}

/** Units credited to customers by admin reallocations — memo only, see {@link Reallocation}. */
async function adminReallocationUnits(
  house: HouseAccounts,
  from?: Date,
  to?: Date,
): Promise<bigint> {
  const coin = (currency: WalletCurrencyType, txTypes: CoinTxType[]) =>
    sumCoin({
      direction: LedgerDirection.CREDIT,
      txTypes,
      currency,
      from,
      to,
      reallocation: 'only',
      owner: 'customer',
      house,
    })
  const parts = await Promise.all([
    coin(WalletCurrencyType.COIN, [CoinTxType.ADJUSTMENT]),
    coin(WalletCurrencyType.TRADING_COIN, [CoinTxType.ADJUSTMENT]),
    coin(WalletCurrencyType.DIAMOND, ADMIN_DIAMOND_TX),
    sumPoint({
      direction: LedgerDirection.CREDIT,
      txTypes: [PointTxType.ADJUSTMENT],
      from,
      to,
      reallocation: 'only',
      owner: 'customer',
      house,
    }),
  ])
  return parts.reduce((a, b) => a + b, 0n)
}

/** Trailing window the redemption rate is measured over. */
const REDEMPTION_WINDOW_MS = 365 * 24 * 60 * 60 * 1000

export const masterLedgerService = {
  unitsToUsd,

  async stock(at: Date, houseArg?: HouseAccounts) {
    const house = houseArg ?? (await ledgerAccountRoleService.getHouseAccounts())
    const [{ buckets }, mint, convertedCoinsCreated, houseMinted] = await Promise.all([
      floatAt(at, house, { allowSnapshot: false }),
      platformProfitService.summarizeAdminCurrencySupply({ to: at }),
      sumCoin({
        direction: LedgerDirection.CREDIT,
        txTypes: [CoinTxType.POINT_EXCHANGE_TO_COINS],
        currency: WalletCurrencyType.COIN,
        to: at,
      }),
      house.allIds.size === 0
        ? Promise.resolve(0n)
        : (async () => {
            const [coinC, coinD, tradeC, tradeD, pointC, pointD, diaC, diaD] = await Promise.all([
              sumCoin({
                direction: LedgerDirection.CREDIT,
                txTypes: [CoinTxType.ADJUSTMENT],
                currency: WalletCurrencyType.COIN,
                to: at,
                owner: 'house',
                house,
              }),
              sumCoin({
                direction: LedgerDirection.DEBIT,
                txTypes: [CoinTxType.ADJUSTMENT],
                currency: WalletCurrencyType.COIN,
                to: at,
                owner: 'house',
                house,
              }),
              sumCoin({
                direction: LedgerDirection.CREDIT,
                txTypes: [CoinTxType.ADJUSTMENT],
                currency: WalletCurrencyType.TRADING_COIN,
                to: at,
                owner: 'house',
                house,
              }),
              sumCoin({
                direction: LedgerDirection.DEBIT,
                txTypes: [CoinTxType.ADJUSTMENT],
                currency: WalletCurrencyType.TRADING_COIN,
                to: at,
                owner: 'house',
                house,
              }),
              sumPoint({
                direction: LedgerDirection.CREDIT,
                txTypes: [PointTxType.ADJUSTMENT],
                to: at,
                owner: 'house',
                house,
              }),
              sumPoint({
                direction: LedgerDirection.DEBIT,
                txTypes: [PointTxType.ADJUSTMENT],
                to: at,
                owner: 'house',
                house,
              }),
              // Seeding the GAME_HOUSE with diamonds is house inventory, not revenue —
              // it only shows up here and in netMinted.
              sumCoin({
                direction: LedgerDirection.CREDIT,
                txTypes: ADMIN_DIAMOND_TX,
                currency: WalletCurrencyType.DIAMOND,
                to: at,
                owner: 'house',
                house,
              }),
              sumCoin({
                direction: LedgerDirection.DEBIT,
                txTypes: ADMIN_DIAMOND_TX,
                currency: WalletCurrencyType.DIAMOND,
                to: at,
                owner: 'house',
                house,
              }),
            ])
            return coinC - coinD + tradeC - tradeD + pointC - pointD + diaC - diaD
          })(),
    ])

    const netMinted =
      BigInt(mint.created.coins) +
      BigInt(mint.created.points) +
      BigInt(mint.created.tradingCoins) +
      BigInt(mint.created.diamonds) -
      BigInt(mint.returned.coins) -
      BigInt(mint.returned.points) -
      BigInt(mint.returned.tradingCoins) -
      BigInt(mint.returned.diamonds)

    const outstanding = buckets.customerTotal
    const totalUnits = buckets.customerTotal + buckets.houseTotal
    const destroyedUnits = netMinted - totalUnits

    const customerFloat: LedgerLine[] = [
      line('userCoins', 'User unspent coins', buckets.customerCoins),
      line('agencyTradingCoins', 'Agency trading-coin stock', buckets.customerTradingCoins),
      line('hostPoints', 'Host unconverted points', buckets.customerHostPoints),
      line('agencyPoints', 'Agency points (commission + payroll)', buckets.customerAgencyPoints),
      line('userDiamonds', 'User unspent diamonds', buckets.customerDiamonds),
      line('customerFloatTotal', 'Total customer float (liability)', buckets.customerTotal),
    ]

    const houseInventory: LedgerLine[] = [
      line('houseCoins', 'House personal coins', buckets.houseCoins),
      line('houseTradingCoins', 'House trading-coin inventory', buckets.houseTradingCoins),
      line('housePoints', 'House points (incl. takeover inventory)', buckets.housePoints),
      line('houseDiamonds', 'Game-house diamond inventory', buckets.houseDiamonds),
      line('houseInventoryTotal', 'Total house inventory (not a liability)', buckets.houseTotal),
    ]

    return {
      at: at.toISOString(),
      houseAccountIds: [...house.allIds],
      treasuryAccountIds: [...house.treasuryIds],
      companyAgencyAccountIds: [...house.companyAgencyIds],
      /** Kept for the pre-treasury response shape. */
      companyAgencyUserId: [...house.companyAgencyIds][0] ?? null,
      identityOk: buckets.identityDelta === 0n,
      identityDelta: buckets.identityDelta.toString(),
      customerFloat,
      houseInventory,
      /** Legacy combined view: customer float first, then house inventory. */
      inventory: [
        ...customerFloat,
        ...houseInventory,
        line(
          'convertedCoinsCreated',
          'Host coins created via point conversion (cumulative, memo)',
          convertedCoinsCreated,
        ),
        line('netMinted', 'Net admin issued', netMinted),
      ],
      outstanding: outstanding.toString(),
      outstandingUsd: unitsToUsd(outstanding),
      customerFloatUnits: buckets.customerTotal.toString(),
      customerFloatUsd: unitsToUsd(buckets.customerTotal),
      houseInventoryUnits: buckets.houseTotal.toString(),
      houseInventoryUsd: unitsToUsd(buckets.houseTotal),
      customerDiamondUnits: buckets.customerDiamonds.toString(),
      customerDiamondUsd: unitsToUsd(buckets.customerDiamonds),
      houseDiamondUnits: buckets.houseDiamonds.toString(),
      houseDiamondUsd: unitsToUsd(buckets.houseDiamonds),
      totalUnits: totalUnits.toString(),
      netMinted: netMinted.toString(),
      houseMinted: houseMinted.toString(),
      destroyedUnits: destroyedUnits.toString(),
      ledgerNet: buckets.ledgerNet.toString(),
    }
  },

  /**
   * Imputed cash view: units sold out of house inventory valued at 10,000 = $1,
   * less the fiat the company actually paid out and the units it gave away.
   */
  async imputedCash(from: Date, to: Date, houseArg?: HouseAccounts) {
    const house = houseArg ?? (await ledgerAccountRoleService.getHouseAccounts())

    const [
      treasury,
      epayCoinTopups,
      epayTradingTopups,
      adminCreditsCoin,
      adminCreditsTrading,
      adminCreditsPoint,
      adminCreditsDiamond,
      promoCoins,
      promoTrading,
      promoPoints,
      promoDiamonds,
      payouts,
      returnsToHouse,
    ] = await Promise.all([
      treasuryFlowService.periodTotals({ from, to }),
      sumCoin({
        direction: LedgerDirection.CREDIT,
        txTypes: [CoinTxType.TOPUP],
        currency: WalletCurrencyType.COIN,
        from,
        to,
        owner: 'customer',
        house,
      }),
      sumCoin({
        direction: LedgerDirection.CREDIT,
        txTypes: [CoinTxType.TRADING_TOPUP],
        currency: WalletCurrencyType.TRADING_COIN,
        from,
        to,
        owner: 'customer',
        house,
      }),
      sumCoin({
        direction: LedgerDirection.CREDIT,
        txTypes: [CoinTxType.ADJUSTMENT],
        currency: WalletCurrencyType.COIN,
        from,
        to,
        reallocation: 'exclude',
        owner: 'customer',
        house,
      }),
      sumCoin({
        direction: LedgerDirection.CREDIT,
        txTypes: [CoinTxType.ADJUSTMENT],
        currency: WalletCurrencyType.TRADING_COIN,
        from,
        to,
        reallocation: 'exclude',
        owner: 'customer',
        house,
      }),
      sumPoint({
        direction: LedgerDirection.CREDIT,
        txTypes: [PointTxType.ADJUSTMENT],
        from,
        to,
        reallocation: 'exclude',
        owner: 'customer',
        house,
      }),
      sumCoin({
        direction: LedgerDirection.CREDIT,
        txTypes: ADMIN_DIAMOND_TX,
        currency: WalletCurrencyType.DIAMOND,
        from,
        to,
        reallocation: 'exclude',
        owner: 'customer',
        house,
      }),
      sumCoin({
        direction: LedgerDirection.CREDIT,
        txTypes: [CoinTxType.ADJUSTMENT],
        currency: WalletCurrencyType.COIN,
        from,
        to,
        promotionalOnly: true,
        owner: 'customer',
        house,
      }),
      sumCoin({
        direction: LedgerDirection.CREDIT,
        txTypes: [CoinTxType.ADJUSTMENT],
        currency: WalletCurrencyType.TRADING_COIN,
        from,
        to,
        promotionalOnly: true,
        owner: 'customer',
        house,
      }),
      sumPoint({
        direction: LedgerDirection.CREDIT,
        txTypes: [PointTxType.ADJUSTMENT],
        from,
        to,
        promotionalOnly: true,
        owner: 'customer',
        house,
      }),
      sumCoin({
        direction: LedgerDirection.CREDIT,
        txTypes: ADMIN_DIAMOND_TX,
        currency: WalletCurrencyType.DIAMOND,
        from,
        to,
        promotionalOnly: true,
        owner: 'customer',
        house,
      }),
      companyPayoutUnits(from, to),
      returnsToHouseUnits(house, from, to),
    ])

    const promoAdminMints = promoCoins + promoTrading + promoPoints + promoDiamonds
    // Promotional credits are a cost, so they must not also count as a sale.
    const directAdminSales =
      adminCreditsCoin +
      adminCreditsTrading +
      adminCreditsPoint +
      adminCreditsDiamond -
      promoAdminMints
    const treasuryGiveaway = treasury.promoUnits + treasury.writeOffUnits

    const revenue: LedgerLine[] = [
      line('treasurySales', 'Treasury unit sales (imputed)', treasury.saleUnits),
      line('treasurySaleReversals', 'Treasury sale reversals', -treasury.reversedSaleUnits),
      line('returnsToHouse', 'Units returned to house accounts', -returnsToHouse),
      line('epayCoinTopups', 'Epay personal coin top-ups', epayCoinTopups),
      line('epayTradingTopups', 'Epay trading-coin top-ups', epayTradingTopups),
      line('directAdminSales', 'Direct admin mints to customers', directAdminSales),
    ]

    let grossSaleUnits = 0n
    for (const l of revenue) grossSaleUnits += BigInt(l.units)

    const costs: LedgerLine[] = [
      line('companyPayouts', 'Company fiat payouts (EPAY + takeover)', -payouts),
      line('treasuryGiveaway', 'Treasury promo / write-off grants', -treasuryGiveaway),
      line('promoAdminMints', 'Promotional admin mints', -promoAdminMints),
    ]

    const netMargin = grossSaleUnits - payouts - treasuryGiveaway - promoAdminMints

    return {
      revenue,
      costs,
      grossSaleUnits: grossSaleUnits.toString(),
      grossSaleUsd: unitsToUsd(grossSaleUnits),
      companyPayoutUnits: payouts.toString(),
      companyPayoutUsd: unitsToUsd(payouts),
      netMarginUnits: netMargin.toString(),
      netMarginUsd: unitsToUsd(netMargin),
      saleCount: treasury.saleCount,
      treasuryConfigured: house.treasuryIds.size > 0,
      /** Raw figures the reconciliation identity consumes. */
      _internal: {
        grossSaleUnits,
        payouts,
        treasuryGiveaway,
        promoAdminMints,
      },
    }
  },

  /**
   * Consumption P&L. Revenue is recognised when units are spent, not when they
   * are sold, so this and {@link imputedCash} only agree once customer float is
   * flat.
   */
  async operatingPnl(from: Date, to: Date, houseArg?: HouseAccounts) {
    const house = houseArg ?? (await ledgerAccountRoleService.getHouseAccounts())
    const createdAt = dateFilter(from, to)

    // Gift margin from ledgers (not gift_transactions.coinCost): live combo rows
    // can under-store coinCost while GIFT_SEND / GIFT_RECEIVE stay correct.
    // Agency: tagged hostTxType plus untagged live-server gift commissions.
    const [giftSendCoins, giftRefunds, giftHost, giftAgency] = await Promise.all([
      sumCoin({
        direction: LedgerDirection.DEBIT,
        txTypes: [CoinTxType.GIFT_SEND],
        currency: WalletCurrencyType.COIN,
        from,
        to,
      }),
      sumCoin({
        direction: LedgerDirection.CREDIT,
        txTypes: [CoinTxType.GIFT_REFUND],
        currency: WalletCurrencyType.COIN,
        from,
        to,
      }),
      sumPoint({
        direction: LedgerDirection.CREDIT,
        txTypes: [PointTxType.GIFT_RECEIVE, PointTxType.LIVESTREAM_GIFT],
        from,
        to,
        owner: 'customer',
        house,
      }),
      platformProfitService.sumGiftRelatedAgencyCommission({
        from,
        to,
        toExclusive: true,
        excludeUserIds: [...house.allIds],
      }),
    ])
    const giftCoins = giftSendCoins - giftRefunds
    const gifts = profitFromCoinToPointSplit({
      coinsSpent: giftCoins < 0n ? 0n : giftCoins,
      hostPoints: giftHost,
      agencyCommissionPoints: giftAgency,
    }).rawCoins

    const splitPairs = [
      {
        id: 'videoCalls',
        label: 'Video calls',
        coinType: CoinTxType.VIDEO_CALL,
        pointType: PointTxType.VIDEO_CALL,
      },
      {
        id: 'subscriptions',
        label: 'Subscriptions',
        coinType: CoinTxType.CREATOR_SUBSCRIPTION,
        pointType: PointTxType.SUBSCRIPTION,
      },
      {
        id: 'guardian',
        label: 'Guardian',
        coinType: CoinTxType.GUARDIAN_PURCHASE,
        pointType: PointTxType.GUARDIAN_PURCHASE,
      },
    ] as const

    const splitLines: { id: string; label: string; units: bigint }[] = await Promise.all(
      splitPairs.map(async (p) => {
        const [coins, host, agency] = await Promise.all([
          sumCoin({
            direction: LedgerDirection.DEBIT,
            txTypes: [p.coinType],
            currency: WalletCurrencyType.COIN,
            from,
            to,
          }),
          sumPoint({
            direction: LedgerDirection.CREDIT,
            txTypes: [p.pointType],
            from,
            to,
            owner: 'customer',
            house,
          }),
          sumAgencyCommission({ hostTxType: p.pointType, from, to, house }),
        ])
        return {
          id: p.id,
          label: p.label,
          units: profitFromCoinToPointSplit({
            coinsSpent: coins,
            hostPoints: host,
            agencyCommissionPoints: agency,
          }).rawCoins,
        }
      }),
    )

    const [
      store,
      vipMembership,
      vipRare,
      username,
      globalMessage,
      customGift,
      customRefund,
      pointExchangeOut,
      coinExchangeIn,
      tradingExchangeIn,
      rewardCost,
      promoCoins,
      promoPoints,
      promoTrading,
      coinExpiry,
      forceExitPenalty,
      adminClawbackCoin,
      adminClawbackTrading,
      adminClawbackPoint,
      withdrawalDebits,
      withdrawalCustomerCredits,
      promoDiamonds,
      adminClawbackDiamond,
    ] = await Promise.all([
      prismaRead.userStoreItem.aggregate({
        where: createdAt ? { createdAt } : undefined,
        _sum: { coinsPaid: true },
      }),
      prismaRead.vipMembershipPurchase.aggregate({
        where: createdAt ? { createdAt } : undefined,
        _sum: { coinCost: true },
      }),
      sumCoin({
        direction: LedgerDirection.DEBIT,
        txTypes: [CoinTxType.VIP_PURCHASE],
        currency: WalletCurrencyType.COIN,
        from,
        to,
      }),
      sumCoin({
        direction: LedgerDirection.DEBIT,
        txTypes: [CoinTxType.USERNAME_CHANGE],
        currency: WalletCurrencyType.COIN,
        from,
        to,
      }),
      sumCoin({
        direction: LedgerDirection.DEBIT,
        txTypes: [CoinTxType.GLOBAL_MESSAGE],
        currency: WalletCurrencyType.COIN,
        from,
        to,
      }),
      sumCoin({
        direction: LedgerDirection.DEBIT,
        txTypes: [CoinTxType.CUSTOM_GIFT_REQUEST],
        currency: WalletCurrencyType.COIN,
        from,
        to,
      }),
      sumCoin({
        direction: LedgerDirection.CREDIT,
        txTypes: [CoinTxType.CUSTOM_GIFT_REFUND],
        currency: WalletCurrencyType.COIN,
        from,
        to,
      }),
      sumPoint({
        direction: LedgerDirection.DEBIT,
        txTypes: [PointTxType.TRANSFER_OUT],
        from,
        to,
      }),
      sumCoin({
        direction: LedgerDirection.CREDIT,
        txTypes: [CoinTxType.POINT_EXCHANGE_TO_COINS],
        currency: WalletCurrencyType.COIN,
        from,
        to,
      }),
      sumCoin({
        direction: LedgerDirection.CREDIT,
        txTypes: [CoinTxType.TRADING_EXCHANGE_FROM_POINTS],
        currency: WalletCurrencyType.TRADING_COIN,
        from,
        to,
      }),
      rewardMintUnits(house, from, to),
      sumCoin({
        direction: LedgerDirection.CREDIT,
        txTypes: [CoinTxType.ADJUSTMENT],
        currency: WalletCurrencyType.COIN,
        from,
        to,
        promotionalOnly: true,
        owner: 'customer',
        house,
      }),
      sumPoint({
        direction: LedgerDirection.CREDIT,
        txTypes: [PointTxType.ADJUSTMENT],
        from,
        to,
        promotionalOnly: true,
        owner: 'customer',
        house,
      }),
      sumCoin({
        direction: LedgerDirection.CREDIT,
        txTypes: [CoinTxType.ADJUSTMENT],
        currency: WalletCurrencyType.TRADING_COIN,
        from,
        to,
        promotionalOnly: true,
        owner: 'customer',
        house,
      }),
      sumCoin({
        direction: LedgerDirection.DEBIT,
        txTypes: [CoinTxType.EXPIRE],
        currency: WalletCurrencyType.COIN,
        from,
        to,
        owner: 'customer',
        house,
      }),
      sumPoint({
        direction: LedgerDirection.DEBIT,
        txTypes: [PointTxType.AGENCY_FORCE_EXIT_PENALTY],
        from,
        to,
        owner: 'customer',
        house,
      }),
      sumCoin({
        direction: LedgerDirection.DEBIT,
        txTypes: [CoinTxType.ADJUSTMENT],
        currency: WalletCurrencyType.COIN,
        from,
        to,
        reallocation: 'exclude',
        owner: 'customer',
        house,
      }),
      sumCoin({
        direction: LedgerDirection.DEBIT,
        txTypes: [CoinTxType.ADJUSTMENT],
        currency: WalletCurrencyType.TRADING_COIN,
        from,
        to,
        reallocation: 'exclude',
        owner: 'customer',
        house,
      }),
      sumPoint({
        direction: LedgerDirection.DEBIT,
        txTypes: [PointTxType.ADJUSTMENT],
        from,
        to,
        reallocation: 'exclude',
        owner: 'customer',
        house,
      }),
      // Withdrawal subsystem is measured from the ledger rather than the
      // withdrawals table so refunds, disputes, takeovers and cross-period
      // settlement all net out on their own.
      sumPoint({
        direction: LedgerDirection.DEBIT,
        txTypes: [PointTxType.WITHDRAWAL, PointTxType.WITHDRAWAL_ESCROW_SETTLED],
        from,
        to,
        owner: 'customer',
        house,
      }),
      sumPoint({
        direction: LedgerDirection.CREDIT,
        txTypes: [
          PointTxType.PAYROLL_HOST_PAYOUT,
          PointTxType.PAYROLL_PROCESSING_REWARD,
          PointTxType.PAYROLL_TAKEOVER_INVENTORY,
          PointTxType.WITHDRAWAL_REFUND,
        ],
        from,
        to,
        owner: 'customer',
        house,
      }),
      sumCoin({
        direction: LedgerDirection.CREDIT,
        txTypes: ADMIN_DIAMOND_TX,
        currency: WalletCurrencyType.DIAMOND,
        from,
        to,
        promotionalOnly: true,
        owner: 'customer',
        house,
      }),
      sumCoin({
        direction: LedgerDirection.DEBIT,
        txTypes: ADMIN_DIAMOND_TX,
        currency: WalletCurrencyType.DIAMOND,
        from,
        to,
        reallocation: 'exclude',
        owner: 'customer',
        house,
      }),
    ])

    const payouts = await companyPayoutUnits(from, to)
    const adminReallocated = await adminReallocationUnits(house, from, to)
    const game = await gameHouseEdgeUnits(house, from, to)

    const storeUnits = profitFromFullCoinSink(BigInt(store._sum.coinsPaid ?? 0))
    const conversionSpread = pointExchangeOut - coinExchangeIn - tradingExchangeIn
    const customNet = customGift - customRefund
    const promoAdminMints = promoCoins + promoPoints + promoTrading + promoDiamonds
    const adminClawback =
      adminClawbackCoin + adminClawbackTrading + adminClawbackPoint + adminClawbackDiamond
    // Net float reduction caused by the withdrawal subsystem, minus the fiat the
    // company itself paid (that leg is a cost in the imputed-cash report).
    const withdrawalNet = withdrawalDebits - withdrawalCustomerCredits - payouts

    const treasury = await treasuryFlowService.periodTotals({ from, to })
    const treasuryGiveaway = treasury.promoUnits + treasury.writeOffUnits

    // Fee-snapshot view of the same economics, kept as a memo because the
    // ledger-derived line above is what reconciles.
    const withdrawals = await prismaRead.withdrawal.findMany({
      where: {
        platformFeePoints: { not: null },
        status: { in: ['PAID', 'WAITING'] },
        OR: [{ processedAt: createdAt }, { processedAt: null, requestedAt: createdAt }],
      },
      select: { platformFeePoints: true, agentRewardPoints: true, serviceFeePoints: true },
    })
    let feeShareMemo = 0n
    for (const w of withdrawals) {
      feeShareMemo += profitFromWithdrawalFee({
        platformFeePoints: w.platformFeePoints ?? 0n,
        agentRewardPoints: w.agentRewardPoints ?? 0n,
        serviceFeePoints: w.serviceFeePoints ?? 0n,
      }).rawPoints
    }

    const revenueLines: LedgerLine[] = [
      line('gifts', 'Gifts (net of lucky refunds)', gifts < 0n ? 0n : gifts),
      ...splitLines.map((s) => line(s.id, s.label, s.units < 0n ? 0n : s.units)),
      line('store', 'Store', BigInt(storeUnits.coins)),
      line('vipMembership', 'VIP membership', vipMembership._sum.coinCost ?? 0n),
      line('vipRareId', 'Rare ID', vipRare),
      line('usernameChange', 'Username change', username),
      line('globalMessage', 'Global message', globalMessage),
      line('customGifts', 'Custom gifts (net)', customNet < 0n ? 0n : customNet),
      line(
        'conversionSpread',
        'Point→coin conversion spread',
        conversionSpread < 0n ? 0n : conversionSpread,
      ),
      line('withdrawalNet', 'Withdrawal retention (net of company payouts)', withdrawalNet),
      line('gameHouseEdge', 'Game house edge (diamonds won, net of payouts)', game.edge),
      line('coinExpiry', 'Expired coins', coinExpiry),
      line('forceExitPenalty', 'Agency force-exit penalties', forceExitPenalty),
      line('adminClawback', 'Admin clawbacks from customers', adminClawback),
    ]
    const costLines: LedgerLine[] = [
      line('rewards', 'Platform rewards / login / streak', -rewardCost),
      line('promoAdminMints', 'Promotional admin mints', -promoAdminMints),
      line('treasuryGiveaway', 'Treasury promo / write-off grants', -treasuryGiveaway),
    ]

    let operating = 0n
    for (const l of revenueLines) operating += BigInt(l.units)
    for (const l of costLines) operating += BigInt(l.units)

    return {
      revenue: revenueLines,
      costs: costLines,
      memo: [
        line('withdrawFeeShareMemo', 'Withdrawal fee share (fee-snapshot view)', feeShareMemo),
        line('hostPointsEarned', 'Host points earned from spend', giftHost),
        line('agencyCommission', 'Agency commission minted', giftAgency),
        line('gameWagers', 'Diamonds wagered into the game house', game.wagers),
        line('gameWinPayouts', 'Diamonds paid out as game wins', game.payouts),
        line('gameRefunds', 'Diamonds refunded on cancelled rounds', game.refunds),
        line(
          'adminReallocations',
          'Admin reallocations between customers (excluded from sales and clawbacks)',
          adminReallocated,
        ),
      ],
      operatingProfitUnits: operating.toString(),
      operatingProfitUsd: unitsToUsd(operating),
    }
  },

  /** Non-additive breakdown of where units moved inside customer float. */
  async unitFlowMemo(from: Date, to: Date, house: HouseAccounts) {
    const [
      hostPoints,
      agencyCommission,
      agencyPayroll,
      takeoverInventory,
      withdrawalDebits,
      withdrawalRefunds,
      rewardPoints,
      diamondsBought,
      diamondsRedeemed,
    ] = await Promise.all([
      sumPoint({
        direction: LedgerDirection.CREDIT,
        txTypes: [
          PointTxType.GIFT_RECEIVE,
          PointTxType.LIVESTREAM_GIFT,
          PointTxType.VIDEO_CALL,
          PointTxType.SUBSCRIPTION,
          PointTxType.GUARDIAN_PURCHASE,
        ],
        from,
        to,
        owner: 'customer',
        house,
      }),
      sumPoint({
        direction: LedgerDirection.CREDIT,
        txTypes: [PointTxType.AGENT_COMMISSION],
        from,
        to,
        owner: 'customer',
        house,
      }),
      sumPoint({
        direction: LedgerDirection.CREDIT,
        txTypes: [PointTxType.PAYROLL_HOST_PAYOUT, PointTxType.PAYROLL_PROCESSING_REWARD],
        from,
        to,
        owner: 'customer',
        house,
      }),
      sumPoint({
        direction: LedgerDirection.CREDIT,
        txTypes: [PointTxType.PAYROLL_TAKEOVER_INVENTORY],
        from,
        to,
        owner: 'house',
        house,
      }),
      sumPoint({
        direction: LedgerDirection.DEBIT,
        txTypes: [PointTxType.WITHDRAWAL, PointTxType.WITHDRAWAL_ESCROW_SETTLED],
        from,
        to,
      }),
      sumPoint({
        direction: LedgerDirection.CREDIT,
        txTypes: [PointTxType.WITHDRAWAL_REFUND],
        from,
        to,
      }),
      sumPoint({
        direction: LedgerDirection.CREDIT,
        txTypes: REWARD_POINT_TX,
        from,
        to,
        owner: 'customer',
        house,
      }),
      // Coin↔diamond conversion is 1:1 and float-neutral; shown so the diamond
      // stock on the stock report has a visible origin.
      sumCoin({
        direction: LedgerDirection.CREDIT,
        txTypes: [CoinTxType.DIAMOND_PURCHASE_IN],
        currency: WalletCurrencyType.DIAMOND,
        from,
        to,
        owner: 'customer',
        house,
      }),
      sumCoin({
        direction: LedgerDirection.DEBIT,
        txTypes: [CoinTxType.DIAMOND_REDEEM_OUT],
        currency: WalletCurrencyType.DIAMOND,
        from,
        to,
        owner: 'customer',
        house,
      }),
    ])

    const game = await gameHouseEdgeUnits(house, from, to)

    return [
      line('hostPointsEarned', 'Host points earned from user spend', hostPoints),
      line('agencyCommissionMinted', 'Agency commission points minted', agencyCommission),
      line('agencyPayrollCredits', 'Agency payroll credits (liability transfer)', agencyPayroll),
      line('takeoverInventory', 'Company-agency takeover inventory', takeoverInventory),
      line('withdrawalsSettled', 'Host points withdrawn (gross)', withdrawalDebits),
      line('withdrawalRefunds', 'Withdrawal refunds returned', withdrawalRefunds),
      line('rewardPointsMinted', 'Reward points minted', rewardPoints),
      line('diamondsBought', 'Coins converted into diamonds', diamondsBought),
      line('diamondsRedeemed', 'Diamonds redeemed back to coins', diamondsRedeemed),
      line('gameWagers', 'Diamonds wagered into the game house', game.wagers),
      line('gameWinPayouts', 'Diamonds paid out as game wins', game.payouts),
      line('gameHouseEdge', 'Net game house edge', game.edge),
    ]
  },

  /**
   * Share of units put into customer wallets that later left as company fiat, over the
   * trailing year ending at `windowTo`:
   *
   *   company payouts ÷ (gross sales + rewards + promotional mints + treasury giveaways)
   *
   * Units are fungible, so a withdrawal cannot be traced back to the reward that funded it;
   * one platform-wide rate stands in for "how much of what we issue ever becomes cash".
   * Units still sitting in wallets have not paid out yet, so a fast-growing float pulls the
   * rate down — read it as an estimate, not a measurement.
   */
  async redemptionRate(windowTo: Date, house: HouseAccounts) {
    const windowFrom = new Date(windowTo.getTime() - REDEMPTION_WINDOW_MS)
    const [imputed, rewards] = await Promise.all([
      this.imputedCash(windowFrom, windowTo, house),
      rewardMintUnits(house, windowFrom, windowTo),
    ])
    const { grossSaleUnits, payouts, treasuryGiveaway, promoAdminMints } = imputed._internal
    const issued = grossSaleUnits + rewards + treasuryGiveaway + promoAdminMints
    let rateBp: number | null = null
    if (issued > 0n) {
      const raw = (payouts * 10000n) / issued
      rateBp = Number(raw > 10000n ? 10000n : raw < 0n ? 0n : raw)
    }
    return {
      windowFrom: windowFrom.toISOString(),
      windowTo: windowTo.toISOString(),
      issuedUnits: issued.toString(),
      issuedUsd: unitsToUsd(issued),
      payoutUnits: payouts.toString(),
      payoutUsd: unitsToUsd(payouts),
      rateBp,
    }
  },

  async dashboard(params: {
    from?: Date
    to?: Date
    grain?: LedgerGrain
    at?: Date
    /** Operator override for the expected-profit redemption rate, 0–10000 bp. */
    redemptionRateBp?: number
  }) {
    const period = resolveLedgerPeriod({
      from: params.from,
      to: params.to,
      grain: params.grain,
    })
    const at = params.at ?? period.to
    const house = await ledgerAccountRoleService.getHouseAccounts()
    // Month / quarter / year periods end in the future; the estimate stops at today.
    const now = new Date()
    const rateWindowTo = period.to.getTime() > now.getTime() ? startOfUtcDay(now) : period.to

    const [stock, pnl, imputed, cash, openingFloat, memo, rateEstimate] = await Promise.all([
      this.stock(at, house),
      this.operatingPnl(period.from, period.to, house),
      this.imputedCash(period.from, period.to, house),
      companyCashService.periodCash({ from: period.from, to: period.to }),
      floatAt(period.from, house),
      this.unitFlowMemo(period.from, period.to, house),
      this.redemptionRate(rateWindowTo, house),
    ])

    // gross sales − company payouts = Δ customer float + operating profit
    const closingFloatUnits = BigInt(stock.customerFloatUnits)
    const openingFloatUnits = openingFloat.buckets.customerTotal
    const deltaFloat = closingFloatUnits - openingFloatUnits
    const lhs = imputed._internal.grossSaleUnits - imputed._internal.payouts
    const rhs = deltaFloat + BigInt(pnl.operatingProfitUnits)
    const reconciliationDelta = lhs - rhs

    // Three reads of the same period, differing only in when a unit handed to a customer
    // counts as a cost:
    //   cash      — only when it leaves as company fiat (sales − payouts; equals operating + Δ float)
    //   operating — the moment it is credited (every reward assumed eventually paid out)
    //   expected  — at the redemption rate: operating + Δ float × (1 − rate)
    // rate = 0 gives cash and rate = 1 gives operating, so expected always sits between them.
    const operatingUnits = BigInt(pnl.operatingProfitUnits)
    const cashProfit = lhs
    const override = params.redemptionRateBp
    const rateSource: 'override' | 'estimated' | 'unavailable' =
      override !== undefined
        ? 'override'
        : rateEstimate.rateBp !== null
          ? 'estimated'
          : 'unavailable'
    // No history to estimate from → fall back to the conservative operating figure.
    const rateBp = override ?? rateEstimate.rateBp ?? 10000
    const unredeemedAdjustment = (deltaFloat * BigInt(10000 - rateBp)) / 10000n
    const expectedProfit = operatingUnits + unredeemedAdjustment
    let givenAway = 0n
    for (const l of pnl.costs) givenAway -= BigInt(l.units)

    const profitViews = {
      cashProfitUnits: cashProfit.toString(),
      cashProfitUsd: unitsToUsd(cashProfit),
      operatingProfitUnits: pnl.operatingProfitUnits,
      operatingProfitUsd: pnl.operatingProfitUsd,
      expectedProfitUnits: expectedProfit.toString(),
      expectedProfitUsd: unitsToUsd(expectedProfit),
      /** Rewards, promotional mints and treasury giveaways credited this period. */
      givenAwayUnits: givenAway.toString(),
      givenAwayUsd: unitsToUsd(givenAway),
      deltaCustomerFloatUnits: deltaFloat.toString(),
      deltaCustomerFloatUsd: unitsToUsd(deltaFloat),
      /** Share of Δ float not expected to be paid out; added back onto operating profit. */
      unredeemedAdjustmentUnits: unredeemedAdjustment.toString(),
      unredeemedAdjustmentUsd: unitsToUsd(unredeemedAdjustment),
      redemptionRateBp: rateBp,
      redemptionRateSource: rateSource,
      redemptionEstimate: rateEstimate,
    }

    const { _internal, ...imputedPublic } = imputed

    return {
      period: {
        grain: period.grain,
        from: period.from.toISOString(),
        to: period.to.toISOString(),
      },
      hero: {
        // Legacy key names retained; now carrying the imputed figures.
        capitalInUsd: imputed.grossSaleUsd,
        cashOutUsd: imputed.companyPayoutUsd,
        cashProfitUsd: imputed.netMarginUsd,
        operatingProfitUnits: pnl.operatingProfitUnits,
        operatingProfitUsd: pnl.operatingProfitUsd,
        identityOk: stock.identityOk,
        identityDelta: stock.identityDelta,
        grossSaleUnits: imputed.grossSaleUnits,
        grossSaleUsd: imputed.grossSaleUsd,
        companyPayoutUnits: imputed.companyPayoutUnits,
        companyPayoutUsd: imputed.companyPayoutUsd,
        netImputedMarginUnits: imputed.netMarginUnits,
        netImputedMarginUsd: imputed.netMarginUsd,
        customerFloatUnits: stock.customerFloatUnits,
        customerFloatUsd: stock.customerFloatUsd,
        houseInventoryUnits: stock.houseInventoryUnits,
        houseInventoryUsd: stock.houseInventoryUsd,
        customerDiamondUnits: stock.customerDiamondUnits,
        customerDiamondUsd: stock.customerDiamondUsd,
        houseDiamondUnits: stock.houseDiamondUnits,
        houseDiamondUsd: stock.houseDiamondUsd,
        gameHouseConfigured: house.gameHouseIds.size > 0,
        treasuryConfigured: imputed.treasuryConfigured,
        reconciliationOk: reconciliationDelta === 0n,
        reconciliationDelta: reconciliationDelta.toString(),
      },
      stock,
      pnl,
      imputed: imputedPublic,
      profitViews,
      reconciliation: {
        ok: reconciliationDelta === 0n,
        delta: reconciliationDelta.toString(),
        deltaUsd: unitsToUsd(reconciliationDelta),
        grossSaleUnits: imputed.grossSaleUnits,
        companyPayoutUnits: imputed.companyPayoutUnits,
        openingCustomerFloatUnits: openingFloatUnits.toString(),
        closingCustomerFloatUnits: closingFloatUnits.toString(),
        deltaCustomerFloatUnits: deltaFloat.toString(),
        operatingProfitUnits: pnl.operatingProfitUnits,
        openingFloatSource: openingFloat.source,
      },
      unitFlow: memo,
      /**
       * Recorded fiat journal. Audit-only under pure imputation: revenue now
       * comes from unit flow, so counting these rows too would double count.
       */
      cash: { ...cash, recordedOnly: true as const },
    }
  },
}
