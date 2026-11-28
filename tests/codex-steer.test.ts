import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildSync } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import type { ActivityEvent, Conversation, Message } from '../src/desktop/contracts'
import type { CodexService as Service } from '../src/desktop/codex-service'

const bundle = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/desktop/codex-service.ts', import.meta.url))],
  write: false, bundle: true, platform: 'node', format: 'cjs', external: ['electron'],
}).outputFiles[0].text
const output = { exports: {} as { CodexService: typeof Service } }
new Function('require', 'module', 'exports', bundle)(createRequire(import.meta.url), output, output.exports)

test('CodexService rechecks the observed run after connect and passes expectedTurnId for valid steering', async () => {
  const service = new output.exports.CodexService({} as ConstructorParameters<typeof Service>[0], () => {})
  const runs = Reflect.get(service, 'runs') as Map<string, unknown>
  const activities = Reflect.get(service, 'activities') as Map<string, unknown>
  const requests: unknown[][] = []
  const connection = { rpc: { async request(...args: unknown[]) { requests.push(args) } } }
  const old = { profile: 'fixture', turnId: 'turn-a' }
  const current = { profile: 'fixture', turnId: 'turn-b' }
  let connected!: (result: typeof connection) => void
  const joining = new Promise<typeof connection>(resolve => { connected = resolve })
  Reflect.set(service, 'connect', () => joining)
  runs.set('shared', old)
  const pending = service.steer('shared', 'turn-a', 'stale', 'ask')
  runs.set('shared', current)
  activities.set('shared', { status: 'running', mode: 'ask', messages: [] })
  connected(connection)
  assert.equal(await pending, false)
  assert.deepEqual(requests, [])

  await service.steer('shared', 'turn-b', 'current', 'ask')
  assert.equal(requests[0][0], 'turn/steer')
  assert.deepEqual(requests[0][1], {
    threadId: 'shared', expectedTurnId: 'turn-b', input: [{ type: 'text', text: 'current', text_elements: [] }],
  })
})

test('handoff locks the source workspace, injects only its summary and indexes a new target thread', async () => {
  const path = mkdtempSync(join(tmpdir(), 'tomcode-handoff-'))
  const source = { id: 'source', profileId: 'origin', projectId: 'project', title: 'Task', updatedAt: Date.now() }
  const indexed: { thread: Conversation; messages: Message[] }[] = []
  const rpcCalls: unknown[][] = []
  const threads = new Map([[source.id, source], ['other', { ...source, id: 'other' }]])
  const index = {
    thread: (id: string) => threads.get(id),
    project: () => ({ path }),
    carriedMessages: () => { throw new Error('Local handoff must not read previously carried messages') },
    addThread: (thread: Conversation, messages: Message[]) => { indexed.push({ thread, messages }); threads.set(thread.id, thread) },
  } as unknown as ConstructorParameters<typeof Service>[0]
  const events: ActivityEvent[] = []
  const service = new output.exports.CodexService(index, event => events.push(event))
  const runs = Reflect.get(service, 'runs') as Map<string, unknown>
  let remoteStatus = 'active'
  const origin = { rpc: { async request(method: string, params: unknown) {
    rpcCalls.push(['origin', method, params])
    if (method === 'thread/read') return { thread: { id: 'source', status: { type: remoteStatus } } }
    throw new Error('unexpected origin request')
  } } }
  const destination = { seen: new Set(), rpc: { async request(method: string, params: unknown) {
    rpcCalls.push(['demo-c', method, params])
    if (method === 'thread/start') return { thread: { id: 'new' } }
    if (method === 'account/read') return { account: { email: 'fixture' } }
    if (method === 'thread/inject_items') return {}
    throw new Error('unexpected destination request')
  } } }
  Reflect.set(service, 'connect', async (profile: string) => profile === 'origin' ? origin : destination)
  try {
    await assert.rejects(service.continueThread('source', 'origin', 'Summary'), /另一個帳號/)
    runs.set('source', { cwd: path })
    await assert.rejects(service.continueThread('source', 'demo-c', 'Summary'), /結束原對話/)
    assert.equal(rpcCalls.length, 0)
    runs.delete('source')
    await assert.rejects(service.continueThread('source', 'demo-c', 'Summary'), /結束原對話/)
    assert.equal(indexed.length, 0)
    assert.equal(service.busy, false)
    runs.set('other', { cwd: path })
    await assert.rejects(service.continueThread('source', 'demo-c', 'Summary'), /工作目錄/)
    runs.delete('other')

    remoteStatus = 'idle'
    let release!: () => void
    let reading!: () => void
    const proceed = new Promise<void>(resolve => { release = resolve })
    const entered = new Promise<void>(resolve => { reading = resolve })
    const request = origin.rpc.request
    origin.rpc.request = async (...args) => { reading(); await proceed; return request(...args) }
    const handoff = service.continueThread('source', 'demo-c', 'Summary')
    await entered
    try {
      await assert.rejects(service.send('other', 'Independent request', 'ask'), /工作目錄/)
    } finally {
      release()
    }
    const outcome = await handoff
    assert.equal(outcome.thread.id, 'new')
    assert.equal(outcome.thread.profileId, 'demo-c')
    assert.equal(outcome.thread.projectId, 'project')
    assert.equal(threads.get('source'), source)
    assert.equal(indexed[0].thread, outcome.thread)
    assert.equal(events.at(-1)?.registeredThread, outcome.thread)
    assert.deepEqual(indexed[0].messages.map(({ role, text }) => ({ role, text })), [{ role: 'user', text: 'Summary' }])
    assert.deepEqual(rpcCalls.filter(([, method]) => method === 'thread/read').at(-1),
      ['origin', 'thread/read', { threadId: 'source', includeTurns: false }])
    assert.deepEqual(rpcCalls.at(-1), ['demo-c', 'thread/inject_items', { threadId: 'new',
      items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Summary' }] }],
    }])
    assert.equal(service.busy, false)
  } finally {
    rmSync(path, { recursive: true, force: true })
  }
})

test('normal and scheduled continuous turns read the latest rules while retaining the original message and approval', async () => {
  const path = mkdtempSync(join(tmpdir(), 'tomcode-turn-rules-'))
  const thread = { id: 'fixture', profileId: 'fixture', projectId: 'fixture', title: 'Task', updatedAt: 0 }
  const index = {
    thread: () => thread,
    project: () => ({ path }),
    touch: () => {},
  } as unknown as ConstructorParameters<typeof Service>[0]
  const requests: Record<string, unknown>[] = []
  let revision = 1
  const service = new output.exports.CodexService(index, () => {}, () => ({
    revision,
    groups: [{ title: 'Project', sections: [{ title: 'Rule', items: ['revision ' + revision] }] }],
  }))
  const completed = new Promise<void>(resolve => {
    Reflect.set(service, 'connect', async () => ({
      seen: new Set([thread.id]),
      rpc: { async request(method: string, body: Record<string, unknown>) {
        assert.equal(method, 'turn/start')
        requests.push(body)
        if (requests.length === 2) resolve()
        return { turn: { id: 'turn-' + requests.length } }
      } },
    }))
  })
  try {
    await service.send(thread.id, 'First task', 'ask', true)
    revision = 2
    const run = (Reflect.get(service, 'runs') as Map<string, unknown>).get(thread.id)
    Reflect.get(service, 'schedule').call(service, thread.id, run, 'Continue task')
    const timeout = setTimeout(() => service.stop(thread.id), 3000)
    try { await Promise.race([completed, new Promise<void>((_, reject) => {
      const deadline = setTimeout(() => reject(new Error('No continuous turn submitted')), 3000)
      deadline.unref()
    })]) } finally { clearTimeout(timeout) }
    assert.equal(requests.length, 2)
    assert.match(JSON.stringify(requests[0].additionalContext), /revision 1/)
    assert.match(JSON.stringify(requests[1].additionalContext), /revision 2/)
    assert.deepEqual(requests[0].input, [{ type: 'text', text: 'First task', text_elements: [] }])
    assert.deepEqual(requests[1].input, [{ type: 'text', text: 'Continue task', text_elements: [] }])
    for (const request of requests) {
      assert.equal(request.approvalPolicy, 'on-request')
      assert.equal(request.approvalsReviewer, 'user')
      assert.deepEqual(request.sandboxPolicy, { type: 'workspaceWrite', networkAccess: false })
    }
  } finally {
    Reflect.get(service, 'finish').call(service, thread.id, 'completed')
    rmSync(path, { recursive: true, force: true })
  }
})
