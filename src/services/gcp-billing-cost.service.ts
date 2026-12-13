import { env } from '../config/env'
import { getBigQueryClient, isGcpInfraMonitorConfigured } from '../config/gcp'
import { GCP_COST_BY_SERVICE_TTL, RedisKeys, redisClient } from '../config/redis'
import { rootLogger } from '../utils/rootLogger'
import { utcMonthRange } from '../utils/utc-month-range'

const log = rootLogger.child({ module: 'gcp-billing-cost' })

/**
 * `amount` = NET cost (list cost + credits: free-trial/promo credits, sustained/committed
 * use discounts), which is what the invoice and the Console "Cost" column show. `gross`
 * and `credits` (negative) are additive fields for transparency. Currency is the billing
 * account's (INR for offoo-prod), not USD.
 */
export type CostByServiceRow = {
  service: string
  amount: number
  unit: string
  gross: number
  credits: number
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

let cachedTableRef: string | null = null

/**
 * The GCP Billing Export table name has a billing-account-derived suffix
 * (`gcp_billing_export_v1_XXXXXX_XXXXXX_XXXXXX`), and a billing-account switch adds a
 * second table (prod moved accounts on 2026-10-14: the old table ends 10-13, the new one
 * starts 10-14, no overlap). Check one exists, then query the wildcard so a month that
 * spans a switch sums both. Cached for the process lifetime.
 */
async function resolveBillingTableRef(): Promise<string> {
  if (cachedTableRef) return cachedTableRef
  if (!env.GCP_BILLING_BQ_DATASET) {
    throw new Error('GCP_BILLING_BQ_DATASET is not set')
  }
  const bigquery = getBigQueryClient()
  const [tables] = await bigquery.dataset(env.GCP_BILLING_BQ_DATASET).getTables()
  const table = tables.find((t) => t.id?.startsWith('gcp_billing_export_v1_'))
  if (!table) {
    throw new Error(
      `No gcp_billing_export_v1_* table found in dataset "${env.GCP_BILLING_BQ_DATASET}" — has Billing Export to BigQuery been enabled yet? Export tables can take up to ~24h to appear after enabling.`,
    )
  }
  cachedTableRef = `\`${bigquery.projectId}.${env.GCP_BILLING_BQ_DATASET}.gcp_billing_export_v1_*\``
  return cachedTableRef
}

async function fetchCostByService(
  year: number,
  month: number,
): Promise<{
  total: number
  grossTotal: number
  creditsTotal: number
  taxTotal: number
  currency: string
  invoiceMonth: string
  byService: CostByServiceRow[]
}> {
  const bigquery = getBigQueryClient()
  const tableRef = await resolveBillingTableRef()
  // Filter by invoice.month, not a UTC usage window: Google bills by invoice month
  // (Pacific-time days, plus late-arriving adjustments), so this matches the invoice and
  // Console reports. Credits are negative amounts on each line item.
  const invoiceMonth = `${year}${String(month).padStart(2, '0')}`
  const query = `
    SELECT
      -- Tax lines (GST) come through as service "Invoice"; label them for what they are.
      IF(cost_type = 'tax', 'Tax (GST)', service.description) AS service,
      currency,
      SUM(cost) AS gross,
      SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) c), 0)) AS credits
    FROM ${tableRef}
    WHERE invoice.month = @invoiceMonth
    GROUP BY service, currency
  `
  const [rows] = await bigquery.query({ query, params: { invoiceMonth } })
  const round2 = (n: number) => Math.round(n * 100) / 100
  const byService: CostByServiceRow[] = rows
    .map((r: { service: string; gross: number; credits: number; currency: string }) => {
      const gross = Number(r.gross ?? 0)
      const credits = Number(r.credits ?? 0)
      return {
        service: r.service ?? 'Unknown',
        amount: round2(gross + credits),
        unit: r.currency ?? 'USD',
        gross: round2(gross),
        credits: round2(credits),
      }
    })
    .filter((r: CostByServiceRow) => Math.abs(r.gross) >= 0.01 || Math.abs(r.amount) >= 0.01)
    .sort((a: CostByServiceRow, b: CostByServiceRow) => b.amount - a.amount || b.gross - a.gross)
  const sum = (k: 'amount' | 'gross' | 'credits') =>
    round2(byService.reduce((acc, s) => acc + s[k], 0))
  const taxTotal = round2(
    byService.filter((r) => r.service === 'Tax (GST)').reduce((acc, r) => acc + r.amount, 0),
  )
  return {
    total: sum('amount'),
    taxTotal,
    grossTotal: sum('gross'),
    creditsTotal: sum('credits'),
    currency: byService[0]?.unit ?? 'USD',
    invoiceMonth,
    byService,
  }
}

async function buildCostByService(year: number, month: number, from: Date, to: Date) {
  if (!isGcpInfraMonitorConfigured() || !env.GCP_BILLING_BQ_DATASET) {
    return {
      fetchedAt: new Date().toISOString(),
      year,
      month,
      from: from.toISOString(),
      to: to.toISOString(),
      error:
        'GCP billing export not configured yet (GCP_PROJECT_ID / GCP_BILLING_BQ_DATASET). Enable Billing Export to BigQuery in the GCP Console — data appears ~24h after enabling.',
    }
  }
  try {
    const cost = await fetchCostByService(year, month)
    return {
      fetchedAt: new Date().toISOString(),
      year,
      month,
      from: from.toISOString(),
      to: to.toISOString(),
      ...cost,
    }
  } catch (err) {
    log.error({ err }, 'GCP billing export query failed')
    return {
      fetchedAt: new Date().toISOString(),
      year,
      month,
      from: from.toISOString(),
      to: to.toISOString(),
      error: `Billing export query failed: ${errorMessage(err)}. If the export was enabled recently, allow up to ~24h for data to appear.`,
    }
  }
}

export type ResourceCostType =
  | 'COMPUTE_VM'
  | 'CLOUD_SQL'
  | 'MEMORYSTORE_REDIS'
  | 'LOAD_BALANCER'
  | 'CLOUD_NAT'
  | 'GCS_BUCKET'

/**
 * Billing-export lines → resource type. The standard export has no per-resource names, so
 * this is by service/SKU: COMPUTE_VM covers every VM (incl. disks and VM egress), and the
 * Networking service is split into the load balancer (forwarding rules / LB SKUs) and NAT.
 * Tax lines are excluded (they are not a resource's cost).
 */
const RESOURCE_TYPE_SQL = `
  CASE
    WHEN service.description = 'Compute Engine' THEN 'COMPUTE_VM'
    WHEN service.description = 'Cloud SQL' THEN 'CLOUD_SQL'
    WHEN service.description = 'Cloud Memorystore for Redis' THEN 'MEMORYSTORE_REDIS'
    WHEN service.description = 'Cloud Storage' THEN 'GCS_BUCKET'
    WHEN service.description = 'Networking' AND LOWER(sku.description) LIKE '%nat%' THEN 'CLOUD_NAT'
    WHEN service.description = 'Networking' AND (LOWER(sku.description) LIKE '%load balanc%'
      OR LOWER(sku.description) LIKE '%forwarding rule%') THEN 'LOAD_BALANCER'
    ELSE NULL
  END`

export type ActualCostByType = {
  fetchedAt: string
  currency: string
  lastMonth: { invoiceMonth: string; byType: Partial<Record<ResourceCostType, number>> }
  monthToDate: { invoiceMonth: string; byType: Partial<Record<ResourceCostType, number>> }
  error?: string
}

function invoiceMonthOf(d: Date): string {
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

async function fetchActualCostByType(now: Date): Promise<ActualCostByType> {
  const current = invoiceMonthOf(now)
  const prev = invoiceMonthOf(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)))
  const empty: ActualCostByType = {
    fetchedAt: now.toISOString(),
    currency: 'USD',
    lastMonth: { invoiceMonth: prev, byType: {} },
    monthToDate: { invoiceMonth: current, byType: {} },
  }
  if (!isGcpInfraMonitorConfigured() || !env.GCP_BILLING_BQ_DATASET) {
    return { ...empty, error: 'GCP billing export not configured' }
  }
  try {
    const bigquery = getBigQueryClient()
    const tableRef = await resolveBillingTableRef()
    const query = `
      SELECT invoice.month AS invoiceMonth, ${RESOURCE_TYPE_SQL} AS resourceType, currency,
        SUM(cost) + SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) c), 0)) AS net
      FROM ${tableRef}
      WHERE invoice.month IN (@prev, @current) AND cost_type != 'tax'
      GROUP BY invoiceMonth, resourceType, currency
    `
    const [rows] = await bigquery.query({ query, params: { prev, current } })
    const result = empty
    for (const r of rows as Array<{
      invoiceMonth: string
      resourceType: ResourceCostType | null
      currency: string
      net: number
    }>) {
      if (!r.resourceType) continue
      result.currency = r.currency ?? result.currency
      const bucket = r.invoiceMonth === current ? result.monthToDate : result.lastMonth
      bucket.byType[r.resourceType] = Math.round(Number(r.net ?? 0) * 100) / 100
    }
    return result
  } catch (err) {
    log.error({ err }, 'GCP billing export per-type query failed')
    return { ...empty, error: `Billing export query failed: ${errorMessage(err)}` }
  }
}

export const gcpBillingCostService = {
  /**
   * Real net cost per resource type for the last invoice month and month-to-date (billing
   * account currency). Replaces the hand-typed `estimatedMonthlyCostUsd` on the resources
   * table. Cached like cost-by-service.
   */
  async getActualCostByResourceType(params: { forceRefresh?: boolean } = {}) {
    const now = new Date()
    const key = RedisKeys.gcpCostByResourceType(invoiceMonthOf(now))
    if (!params.forceRefresh) {
      try {
        const hit = await redisClient.get(key)
        if (hit) return JSON.parse(hit) as ActualCostByType
      } catch {
        /* miss */
      }
    }
    const result = await fetchActualCostByType(now)
    if (!result.error) {
      try {
        await redisClient.setex(key, GCP_COST_BY_SERVICE_TTL, JSON.stringify(result))
      } catch {
        /* ignore */
      }
    }
    return result
  },

  /**
   * GCP Billing Export (BigQuery) spend by service for a UTC calendar month. Cached
   * (`GCP_COST_BY_SERVICE_TTL`) — same rationale as the AWS Cost Explorer side: this is
   * a billed BigQuery query and the export itself lags, so no benefit to a shorter TTL.
   */
  async getCostByService(params: { year?: number; month?: number; forceRefresh?: boolean }) {
    const { year, month, from, to } = utcMonthRange(params.year, params.month)
    const key = RedisKeys.gcpCostByService(year, month)
    if (!params.forceRefresh) {
      try {
        const hit = await redisClient.get(key)
        if (hit) return JSON.parse(hit) as Awaited<ReturnType<typeof buildCostByService>>
      } catch {
        /* miss */
      }
    }
    const result = await buildCostByService(year, month, from, to)
    try {
      await redisClient.setex(key, GCP_COST_BY_SERVICE_TTL, JSON.stringify(result))
    } catch {
      /* ignore */
    }
    return result
  },
}
