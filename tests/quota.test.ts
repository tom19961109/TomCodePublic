import assert from 'node:assert/strict'
import test from 'node:test'
import { quotaExceeded, quotaFallbackMs, quotaRetryAt, quotaWindows } from '../src/desktop/quota.ts'

test('quota keeps both account windows when the limit map has other pools', () => {
  const result = quotaWindows({
    rateLimits: {
      primary: { usedPercent: 23.5, windowDurationMins: 300, resetsAt: 1800000000 },
      secondary: { usedPercent: 0, windowDurationMins: 10080 },
    },
    rateLimitsByLimitId: {
      other: { limitName: 'Separate pool', primary: { usedPercent: 120 } },
    },
  })
  assert.deepEqual(result, [
    { id: 'codex/primary', name: 'codex', used: 23.5, minutes: 300, resetsAt: 1800000000 },
    { id: 'codex/secondary', name: 'codex', used: 0, minutes: 10080, resetsAt: null },
    { id: 'other/primary', name: 'Separate pool', used: 100, minutes: null, resetsAt: null },
  ])
})

test('quota prefers the keyed account snapshot and skips unavailable percentages', () => {
  assert.deepEqual(quotaWindows({
    rateLimits: { primary: { usedPercent: 10 } },
    rateLimitsByLimitId: { codex: { primary: { usedPercent: null }, secondary: { usedPercent: 30 } } },
  }).map(window => [window.id, window.used]), [['codex/secondary', 30]])
  assert.deepEqual(quotaWindows(undefined), [])
})

test('continuous work waits for all exhausted account windows and honors the five-hour fallback', () => {
  const now = 1800000000000
  const windows = quotaWindows({ rateLimits: {
    primary: { usedPercent: 100, resetsAt: 1800000100 },
    secondary: { usedPercent: 100, resetsAt: 1800000200 },
  } })
  assert.equal(quotaRetryAt(windows, now), 1800000200000)
  assert.equal(quotaRetryAt(windows, 1800000200000), 1800001100000)
  assert.equal(quotaRetryAt([{ ...windows[0], resetsAt: null }], now, quotaFallbackMs), now + 18000000)
  assert.equal(quotaRetryAt(windows.map(window => ({ ...window, used: 99 })), now), undefined)
})

test('only usage exhaustion triggers the quota wait', () => {
  assert.equal(quotaExceeded({ codexErrorInfo: 'usageLimitExceeded' }), true)
  assert.equal(quotaExceeded({ data: { codexErrorInfo: 'usageLimitExceeded' } }), true)
  assert.equal(quotaExceeded({ message: 'You have hit your usage limit' }), true)
  assert.equal(quotaExceeded({ codexErrorInfo: 'unauthorized' }), false)
})
