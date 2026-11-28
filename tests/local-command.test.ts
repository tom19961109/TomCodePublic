import assert from 'node:assert/strict'
import { test } from 'node:test'
import { commandCapabilities } from '../src/desktop/command-spec.ts'
import { localCommand } from '../src/desktop/local-command.ts'

const workspace = () => ({ version: 'fixture', threads: [], projects: [], profiles: [], executable: '' })

test('local commands preserve defaults and allow an explicit automatic reviewer with continuous work', async () => {
  const calls: unknown[][] = []
  const service = { send: async (...args: unknown[]) => { calls.push(args) } } as Parameters<typeof localCommand>[2]
  const command = { action: 'send', thread: 'thread', message: 'working' }
  await localCommand(command, workspace, service)
  await localCommand({ ...command, approvalMode: 'auto', continuous: true }, workspace, service)
  await assert.rejects(localCommand({ ...command, approvalMode: 'full' }, workspace, service), /代我核准/)
  await assert.rejects(localCommand({ ...command, continuous: 'true' }, workspace, service), /布林值/)
  assert.deepEqual(calls, [['thread', 'working', 'ask', false], ['thread', 'working', 'auto', true]])
})

test('local commands require the turn observed by the caller', async () => {
  const calls: unknown[][] = []
  const service = {
    openThread: async () => ({ status: 'running', mode: 'ask' }),
    steer: async (...args: unknown[]) => { calls.push(args); return false },
    setTurnApprovalMode: async (...args: unknown[]) => { calls.push(args); return true },
    setContinuous: (...args: unknown[]) => { calls.push(args); return true },
    stop: async (...args: unknown[]) => { calls.push(args); return true },
  } as unknown as Parameters<typeof localCommand>[2]
  const command = { thread: 'thread', turnId: 'turn-a' }
  assert.deepEqual(await localCommand({ ...command, action: 'steer', message: 'old' }, workspace, service), { status: 'stale_turn' })
  await assert.rejects(localCommand({ ...command, turnId: undefined, action: 'steer' }, workspace, service), /參數格式/)
  await localCommand({ ...command, action: 'setApprovalMode', approvalMode: 'auto' }, workspace, service)
  await localCommand({ ...command, action: 'setContinuous', continuous: false }, workspace, service)
  await localCommand({ thread: 'thread', workId: 'work-a', action: 'stop' }, workspace, service)
  assert.deepEqual(calls, [
    ['thread', 'turn-a', 'old', undefined], ['thread', 'turn-a', 'auto'],
    ['thread', { turnId: 'turn-a' }, false], ['thread', { workId: 'work-a' }],
  ])
})

test('discovery is static and listing preserves compatibility without leaking account settings or project paths', async () => {
  const service = {} as Parameters<typeof localCommand>[2]
  const current: ReturnType<Parameters<typeof localCommand>[1]> = {
    ...workspace(),
    profiles: [{ id: 'demo-c', name: 'Test account', approvalMode: 'full' }],
    projects: [{ id: 'project', name: 'Test project', path: 'private folder' }],
    threads: [{ id: 'old', title: 'Work', projectId: 'project', profileId: 'demo-c', updatedAt: 1 }],
  }
  const observe = () => { throw new Error('Help must not read local runtime state') }
  assert.deepEqual(await localCommand({ action: 'help' }, observe, service), commandCapabilities)
  assert.deepEqual(await localCommand({ action: 'capabilities' }, observe, service), commandCapabilities)
  assert.equal(commandCapabilities.schemaVersion, 1)
  assert.equal(commandCapabilities.actions.send.fields.approvalMode.default, 'ask')
  assert.deepEqual(commandCapabilities.actions.send.fields.approvalMode.enum, ['ask', 'auto'])
  assert.equal(commandCapabilities.actions.continueThread.fields.message.required, true)
  const json = JSON.stringify(commandCapabilities)
  assert.doesNotMatch(json, /demo-c|private folder|Test account|127\.0\.0\.1/)
  assert.deepEqual(await localCommand({ action: 'list' }, () => current, service), {
    version: 'fixture', profiles: [{ id: 'demo-c', name: 'Test account' }],
    projects: [{ id: 'project', name: 'Test project' }],
    threads: [{ id: 'old', title: 'Work', projectId: 'project', profileId: 'demo-c', project: 'Test project' }],
  })
  await assert.rejects(localCommand({ action: '__proto__' }, observe, service), /未知/)
})

test('new thread, handoff and quota address only registered profiles and projects', async () => {
  const current: ReturnType<Parameters<typeof localCommand>[1]> = {
    ...workspace(),
    profiles: [{ id: 'demo-c', name: 'Test account', approvalMode: 'ask' }],
    projects: [{ id: 'project', name: 'Test project', path: 'private folder' }],
  }
  const calls: unknown[][] = []
  const newThread = { id: 'new', projectId: 'project' }
  let offline = false
  const service = {
    quota: async (profile: string) => {
      calls.push(['quota', profile])
      if (offline) throw new Error('offline')
      return [{ id: 'codex/primary', used: 100, minutes: 300, resetsAt: null },
        { id: 'other/secondary', used: 0, minutes: 10080, resetsAt: 100 }]
    },
    newThread: async (...args: unknown[]) => { calls.push(['new', ...args]); return newThread },
    continueThread: async (...args: unknown[]) => {
      calls.push(['continue', ...args])
      return { thread: newThread, activity: { messages: 'unreturned' } }
    },
  } as unknown as Parameters<typeof localCommand>[2]
  const run = (input: Record<string, unknown>) => localCommand(input, () => current, service)
  const profileId = 'demo-c'
  await assert.rejects(run({ action: 'newThread', profileId: 'unknown', projectId: 'project' }), /找不到帳號/)
  await assert.rejects(run({ action: 'newThread', profileId, projectId: '../bad' }), /找不到專案/)
  await assert.rejects(run({ action: 'continueThread', profileId, thread: 'old' }), /參數格式/)
  await assert.rejects(run({ action: 'quota', profileId: 'unknown' }), /找不到帳號/)
  assert.deepEqual(calls, [])
  assert.deepEqual(await run({ action: 'newThread', profileId, projectId: 'project' }),
    { thread: 'new', profileId, projectId: 'project' })
  assert.deepEqual(await run({ action: 'continueThread', profileId, thread: 'old', message: 'Safe summary' }),
    { thread: 'new', sourceThread: 'old', profileId, projectId: 'project' })
  assert.deepEqual(await run({ action: 'quota', profileId }), {
    profileId, offline: false, fiveHour: { usedPercent: 100, remainingPercent: 0, resetsAt: null }, weekly: null,
  })
  offline = true
  assert.deepEqual(await run({ action: 'quota', profileId }), { profileId, offline: true, fiveHour: null, weekly: null })
  assert.deepEqual(calls, [['new', profileId, 'project'], ['continue', 'old', profileId, 'Safe summary'],
    ['quota', profileId], ['quota', profileId]])
})
