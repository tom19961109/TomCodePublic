import type { QuotaWindow } from './contracts.ts'

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export const quotaFallbackMs = 5 * 60 * 60 * 1000
const quotaPollMs = 15 * 60 * 1000

export function quotaRetryAt(windows: QuotaWindow[], now: number, unavailableDelay = quotaPollMs) {
  const exhausted = windows.filter(window => window.id.startsWith('codex/') && window.used >= 100)
  if (!exhausted.length) return undefined
  return Math.max(...exhausted.map(window => {
    if (window.resetsAt === null) return now + unavailableDelay
    const reset = window.resetsAt * 1000
    return reset > now ? reset : now + quotaPollMs
  }))
}

export function quotaExceeded(value: unknown) {
  const error = record(value)
  const data = record(error.data)
  return data.codexErrorInfo === 'usageLimitExceeded' || error.codexErrorInfo === 'usageLimitExceeded' ||
    (typeof error.message === 'string' && /\b(?:usage limit reached|(?:hit|reached) (?:your|the) usage limit)\b/i.test(error.message))
}

function count(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

export function commandQuota(windows: QuotaWindow[] | null) {
  const codex = windows?.filter(window => window.id.startsWith('codex/')) ?? []
  const read = (minutes: number) => {
    const window = codex.find(candidate => candidate.minutes === minutes)
    return window ? { usedPercent: window.used, remainingPercent: 100 - window.used, resetsAt: window.resetsAt } : null
  }
  return { offline: windows === null, fiveHour: read(300), weekly: read(10080) }
}

export function quotaWindows(reply: unknown): QuotaWindow[] {
  const result = record(reply)
  const buckets = new Map<string, unknown>()
  const primary = record(result.rateLimits)
  if (Object.keys(primary).length) buckets.set(String(primary.limitId ?? 'codex'), primary)
  for (const [id, bucket] of Object.entries(record(result.rateLimitsByLimitId))) buckets.set(id, bucket)

  return Array.from(buckets).flatMap(([id, value]) => {
    const bucket = record(value)
    return (['primary', 'secondary'] as const).flatMap(kind => {
      const window = record(bucket[kind])
      const used = count(window.usedPercent)
      if (used === null) return []
      return [{
        id: id + '/' + kind,
        name: typeof bucket.limitName === 'string' && bucket.limitName ? bucket.limitName : id,
        used: Math.min(100, used),
        minutes: count(window.windowDurationMins),
        resetsAt: count(window.resetsAt),
      }]
    })
  })
}
