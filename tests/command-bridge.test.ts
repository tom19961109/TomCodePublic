import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startCommandBridge } from '../src/desktop/command-bridge.ts'

test('only authenticated loopback commands reach the TomCode handler', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'tomcode-command-'))
  const calls: Record<string, unknown>[] = []
  const stop = await startCommandBridge(folder, async (input) => {
    calls.push(input)
    return { accepted: true }
  })
  try {
    const { url, token } = JSON.parse(readFileSync(join(folder, 'command-bridge.json'), 'utf8'))
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/v1\/command$/)
    const payload = { action: 'send', thread: 'fixture', message: '第一行\n第二行' }
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }
    const send = (overrides: Record<string, string>) => fetch(url, {
      method: 'POST', headers: { ...headers, ...overrides }, body: JSON.stringify(payload),
    })
    await (await send({ Authorization: 'Bearer ' + '0'.repeat(64) })).body?.cancel()
    await (await send({ Origin: 'https://example.com' })).body?.cancel()
    for (const action of ['help', 'quota', 'newThread', 'continueThread']) {
      const result = await fetch(url, { method: 'POST', headers: { ...headers, Authorization: 'Bearer phone-ticket' },
        body: JSON.stringify({ action }) })
      assert.equal(result.status, 403)
      await result.body?.cancel()
    }
    assert.equal(calls.length, 0)
    assert.deepEqual(await (await send({})).json(), { accepted: true })
    assert.deepEqual(calls, [payload])
  } finally {
    stop()
    rmSync(folder, { recursive: true, force: true })
  }
})
