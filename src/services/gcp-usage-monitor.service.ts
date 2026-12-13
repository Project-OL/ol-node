import * as fs from 'fs'
import * as os from 'os'
import { execSync } from 'child_process'
import { monitorEventLoopDelay } from 'perf_hooks'

type EventLoopDelayMonitor = ReturnType<typeof monitorEventLoopDelay>
import { env } from '../config/env'
import { getMetricServiceClient, gcpProjectId, isGcpInfraMonitorConfigured } from '../config/gcp'
import { rootLogger } from '../utils/rootLogger'

const log = rootLogger.child({ module: 'gcp-usage-monitor' })

/**
 * Started once at process boot, never per collection tick — the histogram accumulates
 * continuously so a read reflects the interval since the last read, not just the
 * instant the collector happens to run. Resetting on read (`.reset()`) matches the
 * "utilization since last hourly check" semantics we want for this monitor.
 */
let eventLoopMonitor: EventLoopDelayMonitor | null = null
/**
 * The histogram records the time between timer ticks, i.e. resolution + real delay, so an
 * idle loop reads ~20 ms. Subtract the resolution to get the actual lag.
 */
const ELD_RESOLUTION_MS = 20
function getEventLoopMonitor(): EventLoopDelayMonitor {
  if (!eventLoopMonitor) {
    eventLoopMonitor = monitorEventLoopDelay({ resolution: ELD_RESOLUTION_MS })
    eventLoopMonitor.enable()
  }
  return eventLoopMonitor
}

export type MetricResult = Record<string, number | null>
type FetchError = { error: string }

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function nsToMs(ns: number): number {
  return Math.round((ns / 1e6) * 100) / 100
}

/** Histogram value (ns, includes the sampling interval) → real event-loop lag in ms. */
export function lagFromHistogramMs(ns: number): number {
  return Math.max(0, Math.round((nsToMs(ns) - ELD_RESOLUTION_MS) * 100) / 100)
}

/**
 * VM's own CPU/memory/disk/event-loop-lag, collected in-process rather than via Cloud
 * Monitoring — the Ops Agent isn't installed on the box, so Cloud Monitoring only has
 * hypervisor-level CPU/network/disk-I/O for this instance, no guest memory/disk-used.
 * Since this collector runs inside the very process being measured, reading `os`/
 * `perf_hooks` directly is both simpler and more accurate than adding an agent.
 */
/** CPU time totals across all cores; busy = everything except idle. */
function cpuTimes(): { busy: number; total: number } {
  let busy = 0
  let total = 0
  for (const c of os.cpus()) {
    const t = c.times
    const sum = t.user + t.nice + t.sys + t.idle + t.irq
    total += sum
    busy += sum - t.idle
  }
  return { busy, total }
}

/**
 * Seeded at module load so the first hourly read already covers a real interval.
 * Each read returns utilization since the previous read (true CPU %), not load average:
 * loadavg counts runnable + I/O-blocked tasks and is not a utilization figure.
 */
let lastCpuTimes = cpuTimes()

export function readCpuUtilizationPct(): number | null {
  const now = cpuTimes()
  const dBusy = now.busy - lastCpuTimes.busy
  const dTotal = now.total - lastCpuTimes.total
  lastCpuTimes = now
  if (dTotal <= 0) return null
  return Math.min(100, Math.max(0, (dBusy / dTotal) * 100))
}

/**
 * Used memory % as the kernel sees pressure: (MemTotal - MemAvailable) / MemTotal.
 * `os.freemem()` is MemFree, which excludes reclaimable page cache, so on a long-running
 * Linux VM it reads near-100% "used" even when plenty is available.
 */
export function parseMemUsedPctFromMeminfo(meminfo: string): number | null {
  const kb = (key: string) => {
    const m = meminfo.match(new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, 'm'))
    return m ? Number(m[1]) : null
  }
  const total = kb('MemTotal')
  const available = kb('MemAvailable')
  if (!total || available === null) return null
  return ((total - available) / total) * 100
}

function readMemUsedPct(): number {
  try {
    const pct = parseMemUsedPctFromMeminfo(fs.readFileSync('/proc/meminfo', 'utf8'))
    if (pct !== null) return pct
  } catch {
    /* non-Linux (local dev) — fall through */
  }
  return ((os.totalmem() - os.freemem()) / os.totalmem()) * 100
}

export function collectVmMetrics(): MetricResult | FetchError {
  try {
    const memUsedPct = readMemUsedPct()
    const cpuPct = readCpuUtilizationPct()

    let diskUsedPct: number | null = null
    try {
      const df = execSync('df -kP /', { encoding: 'utf8' })
      const line = df.trim().split('\n')[1]
      const parts = line?.trim().split(/\s+/)
      const usedPct = parts?.[4]?.replace('%', '')
      diskUsedPct = usedPct ? Number(usedPct) : null
    } catch (err) {
      // Not fatal — e.g. running locally on Windows where `df` doesn't exist.
      log.warn({ err }, 'VM disk usage check failed (non-Linux host or df unavailable)')
    }

    const monitor = getEventLoopMonitor()
    const eventLoopLagMs = lagFromHistogramMs(monitor.mean || 0)
    const eventLoopLagP99Ms = lagFromHistogramMs(monitor.percentile(99) || 0)
    monitor.reset()

    return {
      cpuPct: cpuPct !== null ? Math.round(cpuPct * 100) / 100 : null,
      memPct: Math.round(memUsedPct * 100) / 100,
      diskPct: diskUsedPct,
      eventLoopLagMs: Number.isFinite(eventLoopLagMs) ? eventLoopLagMs : null,
      eventLoopLagP99Ms: Number.isFinite(eventLoopLagP99Ms) ? eventLoopLagP99Ms : null,
    }
  } catch (err) {
    log.error({ err }, 'VM metrics collection failed')
    return { error: errorMessage(err) }
  }
}

async function queryLatestMean(
  filter: string,
  reduce: 'max' | 'sum' = 'max',
): Promise<number | null> {
  const client = await getMetricServiceClient()
  const nowSeconds = Math.floor(Date.now() / 1000)
  const [timeSeries] = await client.listTimeSeries({
    name: client.projectPath(gcpProjectId() as string),
    filter,
    interval: {
      startTime: { seconds: nowSeconds - 3600 },
      endTime: { seconds: nowSeconds },
    },
    aggregation: {
      alignmentPeriod: { seconds: 3600 },
      perSeriesAligner: 'ALIGN_MEAN',
    },
  })
  const toNumber = (v: number | string | { toNumber?: () => number } | null | undefined) => {
    if (v === null || v === undefined) return null
    if (typeof v === 'object') return typeof v.toNumber === 'function' ? v.toNumber() : Number(v)
    return Number(v)
  }
  // One value per series: its newest point (points come newest-first).
  const values = timeSeries
    .map((ts) => (ts.points ?? [])[0])
    .map((p) => toNumber(p?.value?.doubleValue ?? p?.value?.int64Value))
    .filter((v): v is number => v !== null && Number.isFinite(v))
  if (values.length === 0) return null
  // 'max': several series of the same quantity (e.g. Redis primary+replica) — take the
  // worst. 'sum': the series are parts of a whole (e.g. Cloud SQL backends per database).
  return reduce === 'sum' ? values.reduce((a, b) => a + b, 0) : Math.max(...values)
}

/** Cloud SQL: CPU/memory/disk utilization (0-1, converted to %) + current connection count. */
export async function collectCloudSqlMetrics(
  instanceId: string,
): Promise<MetricResult | FetchError> {
  if (!isGcpInfraMonitorConfigured()) return { error: 'GCP_PROJECT_ID not configured' }
  const projectId = gcpProjectId() as string
  const databaseId = `${projectId}:${instanceId}`
  try {
    const [cpuRatio, memRatio, diskRatio, connections] = await Promise.all([
      queryLatestMean(
        `metric.type="cloudsql.googleapis.com/database/cpu/utilization" AND resource.labels.database_id="${databaseId}"`,
      ),
      queryLatestMean(
        `metric.type="cloudsql.googleapis.com/database/memory/utilization" AND resource.labels.database_id="${databaseId}"`,
      ),
      queryLatestMean(
        `metric.type="cloudsql.googleapis.com/database/disk/utilization" AND resource.labels.database_id="${databaseId}"`,
      ),
      queryLatestMean(
        `metric.type="cloudsql.googleapis.com/database/postgresql/num_backends" AND resource.labels.database_id="${databaseId}"`,
        'sum', // one series per database; the instance total is the sum
      ),
    ])
    return {
      cpuPct: cpuRatio !== null ? Math.round(cpuRatio * 10000) / 100 : null,
      memPct: memRatio !== null ? Math.round(memRatio * 10000) / 100 : null,
      diskPct: diskRatio !== null ? Math.round(diskRatio * 10000) / 100 : null,
      connections: connections !== null ? Math.round(connections) : null,
    }
  } catch (err) {
    log.error({ err, instanceId }, 'Cloud SQL metrics fetch failed')
    return { error: errorMessage(err) }
  }
}

/** Memorystore Redis: memory usage ratio (0-1, converted to %) + connected clients. */
export async function collectRedisMetrics(
  instanceName: string,
  region: string,
): Promise<MetricResult | FetchError> {
  if (!isGcpInfraMonitorConfigured()) return { error: 'GCP_PROJECT_ID not configured' }
  const projectId = gcpProjectId() as string
  // Memorystore's `instance_id` resource label is the full path, not the short name —
  // confirmed by querying the Monitoring API directly (the short name alone returns
  // zero time series).
  const resourcePath = `projects/${projectId}/locations/${region}/instances/${instanceName}`
  try {
    const [memRatio, clientsConnected] = await Promise.all([
      queryLatestMean(
        `metric.type="redis.googleapis.com/stats/memory/usage_ratio" AND resource.type="redis_instance" AND resource.labels.instance_id="${resourcePath}"`,
      ),
      queryLatestMean(
        `metric.type="redis.googleapis.com/clients/connected" AND resource.type="redis_instance" AND resource.labels.instance_id="${resourcePath}"`,
      ),
    ])
    return {
      memPct: memRatio !== null ? Math.round(memRatio * 10000) / 100 : null,
      connections: clientsConnected !== null ? Math.round(clientsConnected) : null,
    }
  } catch (err) {
    log.error({ err, instanceName }, 'Redis metrics fetch failed')
    return { error: errorMessage(err) }
  }
}

export type ThresholdConfig = {
  cpuWarn?: number
  cpuCrit?: number
  memWarn?: number
  memCrit?: number
  diskWarn?: number
  diskCrit?: number
  connectionsWarn?: number
  connectionsCrit?: number
  eventLoopLagWarnMs?: number
  eventLoopLagCritMs?: number
  /**
   * INF-22: low-usage ("consider downgrading") rule. Flags `memLowPct` when memory has stayed at or
   * below this percentage for `memLowDays` days (default 7) of hourly snapshots.
   */
  memLowPct?: number
  memLowDays?: number
}

/** Snapshots per day the low-usage rule needs before it trusts a window (hourly job, some slack). */
export const LOW_USAGE_MIN_SNAPSHOTS_PER_DAY = 20
export const LOW_USAGE_DEFAULT_DAYS = 7

/**
 * INF-22: decide the low-usage flag from the memPct values of the last `memLowDays` days.
 * Pure (the job loads the snapshots), so it is unit-tested directly.
 */
export function evaluateLowUsage(
  memPctSamples: Array<number | null | undefined>,
  thresholds: ThresholdConfig,
): FlagCandidate | null {
  const low = thresholds.memLowPct
  if (low === undefined || low === null) return null
  const days = thresholds.memLowDays ?? LOW_USAGE_DEFAULT_DAYS
  const values = memPctSamples.filter(
    (v): v is number => typeof v === 'number' && Number.isFinite(v),
  )
  if (values.length < days * LOW_USAGE_MIN_SNAPSHOTS_PER_DAY) return null // not enough history yet
  const max = Math.max(...values)
  if (max > low) return null
  return {
    metric: 'memLowPct',
    value: max,
    threshold: low,
    severity: 'WARNING',
    message: `Memory utilization has stayed at or below ${low}% for ${days} days (peak ${max}%). Consider downgrading to save cost.`,
  }
}

export type FlagCandidate = {
  metric: string
  value: number
  threshold: number
  severity: 'WARNING' | 'CRITICAL'
  message: string
}

const METRIC_LABELS: Record<string, string> = {
  cpuPct: 'CPU utilization',
  memPct: 'Memory utilization',
  diskPct: 'Disk utilization',
  connections: 'Connection count',
  eventLoopLagMs: 'Event-loop lag (mean)',
  memLowPct: 'Memory utilization (low)',
}

function evalOne(
  metric: string,
  value: number | null | undefined,
  warn: number | undefined,
  crit: number | undefined,
  unit: string,
): FlagCandidate | null {
  if (value === null || value === undefined) return null
  if (crit !== undefined && value >= crit) {
    return {
      metric,
      value,
      threshold: crit,
      severity: 'CRITICAL',
      message: `${METRIC_LABELS[metric] ?? metric} is ${value}${unit}, at or above the critical threshold (${crit}${unit})`,
    }
  }
  if (warn !== undefined && value >= warn) {
    return {
      metric,
      value,
      threshold: warn,
      severity: 'WARNING',
      message: `${METRIC_LABELS[metric] ?? metric} is ${value}${unit}, at or above the warning threshold (${warn}${unit})`,
    }
  }
  return null
}

/** Evaluate one resource's collected metrics against its configured thresholds. */
export function evaluateThresholds(
  metrics: MetricResult | FetchError,
  thresholds: ThresholdConfig,
): FlagCandidate[] {
  if ('error' in metrics) return []
  const candidates: FlagCandidate[] = []
  const cpu = evalOne('cpuPct', metrics.cpuPct, thresholds.cpuWarn, thresholds.cpuCrit, '%')
  const mem = evalOne('memPct', metrics.memPct, thresholds.memWarn, thresholds.memCrit, '%')
  const disk = evalOne('diskPct', metrics.diskPct, thresholds.diskWarn, thresholds.diskCrit, '%')
  const conn = evalOne(
    'connections',
    metrics.connections,
    thresholds.connectionsWarn,
    thresholds.connectionsCrit,
    '',
  )
  const lag = evalOne(
    'eventLoopLagMs',
    metrics.eventLoopLagMs,
    thresholds.eventLoopLagWarnMs,
    thresholds.eventLoopLagCritMs,
    'ms',
  )
  for (const c of [cpu, mem, disk, conn, lag]) if (c) candidates.push(c)
  return candidates
}

export const gcpUsageMonitorService = {
  collectVmMetrics,
  collectCloudSqlMetrics,
  collectRedisMetrics,
  evaluateThresholds,
  evaluateLowUsage,
  isConfigured: isGcpInfraMonitorConfigured,
  renotifyHours: () => env.GCP_INFRA_ALERT_RENOTIFY_HOURS,
}
