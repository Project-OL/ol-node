import http_ from 'http'
import https from 'https'
import axios, { type AxiosInstance } from 'axios'
import { env } from '../../config/env'
import { AppError } from '../../middlewares/errorHandler'
import { rootLogger as logger } from '../../utils/rootLogger'
import { epayCircuitBreaker } from '../../utils/circuitBreaker'
import { epaySign, verifyEpaySign, type EpaySignParams } from './epay-sign'

/**
 * Real Epay gateway client (https://opendocs.epay.com/gateway/cn/).
 *
 * Every call is `POST <EPAY_API_BASE_URL><path>` with JSON `{ param, sign }`; the response is
 * `{ code, message, data, sign }` where `code === 1` means the request was accepted.
 *
 * Retry policy (deliberate):
 *  - Calls that move money (`createCashierPayin`, `createEpayTransfer`) are sent ONCE. A timeout
 *    there is ambiguous (the order may exist), so the caller must query by merchantOrderNo before
 *    trying again; a blind resend could double-charge or double-pay.
 *  - Read-only calls (queries, balance) retry on network errors / 5xx with backoff.
 * The shared circuit breaker counts only transport failures and 5xx; a well-formed business
 * rejection (`code !== 1`) is a healthy round-trip.
 */

export type EpayKeyKind = 'PAYIN' | 'PAYOUT'

/** Order status codes (https://opendocs.epay.com/gateway/cn/references/orderCode.html). */
export const EPAY_STATUS = {
  GATEWAY_CREATED: '0',
  CONFIRMED: '1',
  CANCELLED: '5',
  FAILED: '6',
  SUCCESS: '7',
  CLOSED: '8',
  FROZEN: '9',
  EXCEPTION: '11',
  CASH_PENDING: '19',
  FAILED_FEE_KEPT: '20',
} as const

const FINAL_FAILURE_STATUSES = new Set<string>(['5', '6', '8', '20'])

/** Business `code`s seen in the sandbox / confirmed by Epay (2026-11-23). 1 = success. */
export const EPAY_CODE = {
  SUCCESS: 1,
  /** "The Order doesn`t exist" (query of an unknown merchantOrderNo). */
  ORDER_NOT_FOUND: 1013,
  /** "The Order has been exist" (create with a merchantOrderNo Epay already has). */
  DUPLICATE_ORDER: 1015,
  /** Merchant balance too low for a payout (Epay, 2026-11-23). */
  INSUFFICIENT_BALANCE: 10015,
  /** Generic "System Error, Please contact Epay team". */
  SYSTEM_ERROR: 5000,
} as const

export function epayCodeOf(err: unknown): number | null {
  if (!(err instanceof EpayRejectedError)) return null
  const n = Number(err.epayCode)
  return Number.isFinite(n) ? n : null
}

export type EpayOutcome = 'SUCCESS' | 'FAILED' | 'PENDING'

/** Only 7 is success; 5/6/8/20 are final failures; everything else (0/1/9/11/19/unknown) waits. */
export function classifyEpayStatus(status: string | number | null | undefined): EpayOutcome {
  const s = status == null ? '' : String(status)
  if (s === EPAY_STATUS.SUCCESS) return 'SUCCESS'
  if (FINAL_FAILURE_STATUSES.has(s)) return 'FAILED'
  return 'PENDING'
}

export interface EpayEnvelope<T> {
  code: number
  message?: string
  sign?: string
  data: T
}

/** Thrown when Epay answered but refused the request (`code !== 1`). */
export class EpayRejectedError extends AppError {
  constructor(
    public readonly path: string,
    public readonly epayCode: unknown,
    public readonly epayMessage: string | undefined,
  ) {
    super(502, 'Epay rejected the request', 'EPAY_REJECTED', {
      path,
      epayCode,
      epayMessage,
    })
    this.name = 'EpayRejectedError'
    // AppError pins its own prototype; restore ours so `instanceof EpayRejectedError` works.
    Object.setPrototypeOf(this, new.target.prototype)
  }
}

/**
 * Transport failure. `outcome` says whether Epay could have acted on the request:
 *  - NOT_SENT: the request provably never reached Epay's application (connection refused,
 *    DNS failure, HTTP 4xx rejection e.g. IP not whitelisted, circuit open). Safe to treat as
 *    "nothing happened" and retry with a new order.
 *  - UNKNOWN: it may have been processed (timeout, connection reset mid-request, HTTP 5xx).
 *    Money-moving callers must query before doing anything else.
 */
export type EpayTransportOutcome = 'NOT_SENT' | 'UNKNOWN'

export class EpayUnavailableError extends AppError {
  constructor(
    path: string,
    cause: string,
    public readonly outcome: EpayTransportOutcome = 'UNKNOWN',
  ) {
    super(502, 'Epay gateway error', 'EPAY_GATEWAY_ERROR', { path, cause, outcome })
    this.name = 'EpayUnavailableError'
    Object.setPrototypeOf(this, new.target.prototype)
  }
}

/** Socket-level errors raised before any byte of the request reached the server. */
const NOT_SENT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ERR_INVALID_URL',
])

export function classifyTransportError(err: unknown): EpayTransportOutcome {
  const status = (err as { response?: { status?: number } })?.response?.status
  if (status != null) return status >= 400 && status < 500 ? 'NOT_SENT' : 'UNKNOWN'
  const code = (err as { code?: string })?.code
  return code && NOT_SENT_ERROR_CODES.has(code) ? 'NOT_SENT' : 'UNKNOWN'
}

/** True when a create call failed in a way that guarantees Epay did not act on it. */
export function isDefinitelyNotSent(err: unknown): boolean {
  if (err instanceof EpayUnavailableError) return err.outcome === 'NOT_SENT'
  return err instanceof AppError && err.code === 'EPAY_CIRCUIT_OPEN'
}

export function isEpayConfigured(): boolean {
  return Boolean(
    env.EPAY_ENABLED &&
    env.EPAY_API_BASE_URL &&
    env.EPAY_ACCOUNT &&
    env.EPAY_PAYIN_KEY &&
    env.EPAY_PAYOUT_KEY,
  )
}

function assertConfigured(): void {
  if (!isEpayConfigured()) {
    throw new AppError(503, 'Epay payments are not enabled', 'EPAY_DISABLED')
  }
}

export function epayKey(kind: EpayKeyKind): string {
  const key = kind === 'PAYIN' ? env.EPAY_PAYIN_KEY : env.EPAY_PAYOUT_KEY
  if (!key) throw new AppError(503, 'Epay payments are not enabled', 'EPAY_DISABLED')
  return key
}

let http: AxiosInstance | null = null
function getHttp(): AxiosInstance {
  if (!http) {
    http = axios.create({
      baseURL: env.EPAY_API_BASE_URL,
      timeout: env.EPAY_HTTP_TIMEOUT_MS,
      headers: { 'Content-Type': 'application/json' },
      // Reuse TCP/TLS connections to Epay: saves a full handshake (often 100–300 ms to an
      // overseas gateway) on every call after the first. Capped so a burst can't open
      // hundreds of sockets against a third party.
      httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 30_000 }),
      httpAgent: new http_.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 30_000 }),
    })
  }
  return http
}

/** Test hook: drop the cached axios instance. */
export function __resetEpayHttpForTests(): void {
  http = null
}

function transportStatus(err: unknown): number | undefined {
  return (err as { response?: { status?: number } })?.response?.status
}

async function call<T>(
  path: string,
  param: EpaySignParams,
  kind: EpayKeyKind,
  opts: {
    retries: number
    /**
     * Do not verify the response signature. ONLY for calls whose answer we never act on: the
     * caller must read the outcome from a signed query instead (USDT confirm: its response is
     * signed in a way that matches no variant, sandbox 2026-11-29).
     */
    unsignedResponse?: boolean
  },
): Promise<T> {
  assertConfigured()
  if (epayCircuitBreaker.shouldSkip()) {
    throw new AppError(502, 'Epay gateway temporarily unavailable', 'EPAY_CIRCUIT_OPEN')
  }
  const fullParam: EpaySignParams = {
    epayAccount: env.EPAY_ACCOUNT,
    version: env.EPAY_API_VERSION,
    ...param,
  }
  const body = { param: fullParam, sign: epaySign(fullParam, epayKey(kind)) }
  const orderNo = typeof param.merchantOrderNo === 'string' ? param.merchantOrderNo : undefined

  let lastErr: unknown
  for (let attempt = 0; attempt <= opts.retries; attempt++) {
    try {
      const res = await getHttp().post<EpayEnvelope<T>>(path, body)
      epayCircuitBreaker.recordSuccess()
      const envelope = res.data
      if (!envelope || Number(envelope.code) !== 1) {
        logger.warn(
          {
            epayPath: path,
            merchantOrderNo: orderNo,
            epayCode: envelope?.code,
            epayMessage: envelope?.message,
          },
          'epay: request rejected',
        )
        throw new EpayRejectedError(path, envelope?.code, envelope?.message)
      }
      // Epay signs successful responses over the `data` object with the same scheme as
      // requests (verified in the sandbox 2026-11-23). A mismatch means we can't trust what we
      // read, so treat it like a lost reply: callers query before acting on money.
      if (
        !opts.unsignedResponse &&
        envelope.sign &&
        envelope.data &&
        typeof envelope.data === 'object' &&
        !verifyEpaySign(
          { ...(envelope.data as EpaySignParams), sign: envelope.sign },
          epayKey(kind),
        )
      ) {
        logger.error({ epayPath: path, merchantOrderNo: orderNo }, 'epay: response sign mismatch')
        throw new EpayUnavailableError(path, 'response signature mismatch', 'UNKNOWN')
      }
      return envelope.data
    } catch (err) {
      if (err instanceof EpayRejectedError) throw err
      if (err instanceof EpayUnavailableError) throw err
      lastErr = err
      const status = transportStatus(err)
      // 4xx from the HTTP layer is not transient: stop retrying.
      if ((status != null && status < 500) || attempt === opts.retries) break
      await new Promise((resolve) => setTimeout(resolve, Math.pow(2, attempt) * 300))
    }
  }
  epayCircuitBreaker.recordFailure()
  const cause = lastErr instanceof Error ? lastErr.message : String(lastErr)
  const outcome = classifyTransportError(lastErr)
  logger.error(
    { epayPath: path, merchantOrderNo: orderNo, cause, outcome },
    'epay: transport failure',
  )
  throw new EpayUnavailableError(path, cause, outcome)
}

// ── Response shapes (kept loose: Epay says "trust the live response, not the doc") ──

export interface EpayOrderData {
  merchantOrderNo?: string
  epayOrderNo?: string
  status?: string
  amount?: string
  currency?: string
  fee?: string
  paymentAmount?: string
  paymentCurrency?: string
  receiveAmount?: string
  receiveCurrency?: string
  [key: string]: unknown
}

export interface EpayCashierData extends EpayOrderData {
  epayUrl?: string
}

export interface EpayTransferData extends EpayOrderData {
  receiveEpayAccount?: string
}

export interface EpayCryptoPayinData extends EpayOrderData {
  depositAddress: string
  chainName: string
  singleMin: string | null
  singleMax: string | null
}

/** Epay sends some nested objects as JSON strings (`fields`, `refundOrder`). */
export function parseJsonObject(v: unknown): Record<string, unknown> | null {
  if (v == null || v === '') return null
  if (typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
  if (typeof v === 'string') {
    try {
      const p: unknown = JSON.parse(v)
      return p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : null
    } catch {
      return null
    }
  }
  return null
}

/**
 * On-chain txid from a pay-in query / callback. Epay says it is returned but has not named
 * the field yet, so the likely spellings are tried in order.
 */
export function epayTxidOf(data: Record<string, unknown> | null | undefined): string | null {
  if (!data) return null
  for (const k of ['txid', 'txId', 'txID', 'hash', 'txHash', 'transactionHash', 'blockHash']) {
    const v = data[k]
    if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 128)
  }
  return null
}

export const EPAY_STATUS_FROZEN = '9'
export const EPAY_STATUS_EXCEPTION = '11'

export const epayGateway = {
  /**
   * Pay-in through the hosted cashier (`/gateway/sendTransaction`). The payer finishes on
   * `epayUrl`. Sent once, never auto-retried.
   */
  async createCashierPayin(input: {
    merchantOrderNo: string
    amount: string
    currency: string
    remark?: string
    language?: string
  }): Promise<EpayCashierData & { epayUrl: string }> {
    const data = await call<EpayCashierData>(
      '/gateway/sendTransaction',
      {
        merchantName: env.EPAY_MERCHANT_NAME,
        merchantOrderNo: input.merchantOrderNo,
        amount: input.amount,
        currency: input.currency,
        notifyUrl: env.EPAY_NOTIFY_URL,
        successUrl: env.EPAY_SUCCESS_URL,
        failUrl: env.EPAY_FAIL_URL,
        channelCode: env.EPAY_PAYIN_CHANNEL_CODE,
        checkOutType: env.EPAY_PAYIN_CHECKOUT_TYPE,
        remark: input.remark,
        language: input.language,
      },
      'PAYIN',
      { retries: 0 },
    )
    if (!data?.epayUrl) {
      throw new EpayRejectedError('/gateway/sendTransaction', 'NO_EPAY_URL', 'epayUrl missing')
    }
    return data as EpayCashierData & { epayUrl: string }
  },

  /**
   * USDT pay-in (`/payinApi/sendCryptoTransaction`): Epay returns a deposit address the payer
   * sends USDT to. Business rule (2026-11-27): we keep a SEPARATE USDT balance, so a USDT
   * pay-in settles in USDT (`receiveCurrency` USDT, no conversion fee) and funds the USDT
   * payouts. `amount` is the order amount in USDT (packs are priced 1 USDT = 1 USD); the USDT
   * to send comes back as `paymentAmount` when Epay states it (it may add its fee).
   * `data.fields` is a JSON STRING holding `address`, `chainName`, `singleMin`, `singleMax`.
   * Sent once, never auto-retried.
   */
  async createCryptoPayin(input: {
    merchantOrderNo: string
    amountUsdt: string
    chainName: string
    remark?: string
  }): Promise<EpayCryptoPayinData> {
    const data = await call<EpayOrderData & { fields?: unknown }>(
      '/payinApi/sendCryptoTransaction',
      {
        merchantName: env.EPAY_MERCHANT_NAME,
        merchantOrderNo: input.merchantOrderNo,
        amount: input.amountUsdt,
        paymentCurrency: 'USDT',
        receiveCurrency: 'USDT',
        chainName: input.chainName,
        notifyUrl: env.EPAY_NOTIFY_URL,
        remark: input.remark,
        language: 'EN',
      },
      'PAYIN',
      { retries: 0 },
    )
    const fields = parseJsonObject(data?.fields)
    const address = typeof fields?.address === 'string' ? fields.address.trim() : ''
    if (!address) {
      throw new EpayRejectedError(
        '/payinApi/sendCryptoTransaction',
        'NO_DEPOSIT_ADDRESS',
        'deposit address missing',
      )
    }
    return {
      ...data,
      depositAddress: address,
      chainName: typeof fields?.chainName === 'string' ? fields.chainName : input.chainName,
      singleMin: fields?.singleMin != null ? String(fields.singleMin) : null,
      singleMax: fields?.singleMax != null ? String(fields.singleMax) : null,
    }
  },

  /**
   * USDT payout to an external wallet (`/payoutApi/createCryptoTransaction`). Epay answers
   * status 9 (funds frozen, waiting for our confirm; lapses after ~10 min) — the caller then
   * calls `confirmPayout`. Sent once, never auto-retried.
   */
  async createCryptoPayout(input: {
    merchantOrderNo: string
    amount: string
    chainType: string
    address: string
    country?: string
  }): Promise<EpayOrderData> {
    return call<EpayOrderData>(
      '/payoutApi/createCryptoTransaction',
      {
        merchantOrderNo: input.merchantOrderNo,
        category: 'CRYPTO',
        transactionType: 'C2C',
        amount: input.amount,
        currency: 'USDT',
        notifyUrl: env.EPAY_NOTIFY_URL,
        receiverInfo: {
          chainType: input.chainType,
          address: input.address,
          // Required (sandbox 2026-11-29: missing → 1004); ISO-3166 alpha-2 ("IN"; "IND" is refused).
          country: (input.country ?? 'IN').toUpperCase().slice(0, 2),
        },
      },
      'PAYOUT',
      { retries: 0 },
    )
  },

  /**
   * Release a status-9 (frozen) payout to the chain. Resolves when Epay ACCEPTED the confirm
   * (code 1); the returned data is NOT trusted (its signature cannot be verified), so the caller
   * reads the outcome from `queryPayout`. Epay refuses a second confirm (10001).
   */
  async confirmPayout(merchantOrderNo: string): Promise<void> {
    await call<unknown>('/payoutApi/confirmTransaction', { merchantOrderNo }, 'PAYOUT', {
      retries: 0,
      unsignedResponse: true,
    })
  },

  /** Cancel a status-9 payout (funds released back to our balance). */
  async cancelPayout(merchantOrderNo: string): Promise<EpayOrderData> {
    return call<EpayOrderData>('/payoutApi/cancelTransaction', { merchantOrderNo }, 'PAYOUT', {
      retries: 0,
    })
  },

  async queryPayin(merchantOrderNo: string): Promise<EpayOrderData> {
    return call<EpayOrderData>('/payinApi/queryTransaction', { merchantOrderNo }, 'PAYIN', {
      retries: 2,
    })
  },

  /**
   * Payout from our Epay balance to another Epay account (`/payoutApi/createEpayTransaction`).
   * Sent once, never auto-retried: on any error the caller must `queryPayout` first.
   */
  async createEpayTransfer(input: {
    merchantOrderNo: string
    amount: string
    currency: string
    receiveEpayAccount: string
    remark?: string
  }): Promise<EpayTransferData> {
    return call<EpayTransferData>(
      '/payoutApi/createEpayTransaction',
      {
        merchantName: env.EPAY_MERCHANT_NAME,
        merchantOrderNo: input.merchantOrderNo,
        amount: input.amount,
        currency: input.currency,
        receiveEpayAccount: input.receiveEpayAccount,
        notifyUrl: env.EPAY_NOTIFY_URL,
        remark: input.remark,
      },
      'PAYOUT',
      { retries: 0 },
    )
  },

  async queryPayout(merchantOrderNo: string): Promise<EpayOrderData> {
    return call<EpayOrderData>('/payoutApi/queryTransaction', { merchantOrderNo }, 'PAYOUT', {
      retries: 2,
    })
  },

  /**
   * Available (cash) balance of our merchant account in one currency. Epay requires
   * `currency` (without it: code 5000) and returns `[{ currency, balance }]`.
   */
  async getBalance(currency = 'USD'): Promise<{ currency: string; balance: string } | null> {
    const data = await call<Array<{ currency?: string; balance?: string }> | null>(
      '/payoutApi/getBalance',
      { currency },
      'PAYOUT',
      { retries: 2 },
    )
    const row = Array.isArray(data)
      ? data.find((r) => String(r?.currency).toUpperCase() === currency.toUpperCase())
      : null
    return row?.balance != null ? { currency, balance: String(row.balance) } : null
  },
}

/**
 * Parse an Epay async notification body (POST application/x-www-form-urlencoded) into flat
 * string fields. Duplicate keys keep the last value.
 */
export function parseEpayCallbackBody(raw: string | Buffer): Record<string, string> {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw
  const out: Record<string, string> = {}
  for (const [k, v] of new URLSearchParams(text)) out[k] = v
  return out
}

/** Verify a callback's `sign` with the key for the order's direction. */
export function verifyEpayCallback(fields: Record<string, string>, kind: EpayKeyKind): boolean {
  if (!isEpayConfigured()) return false
  return verifyEpaySign(fields, epayKey(kind))
}
