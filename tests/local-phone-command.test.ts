import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { startCommandBridge } from '../src/desktop/command-bridge.ts'
import { localCommand } from '../src/desktop/local-command.ts'
import type { PhoneCommands } from '../src/desktop/local-command.ts'

test('documented PowerShell options reach the authenticated local phone and Codex handlers', { skip: process.platform !== 'win32' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'tomcode-cli-'))
  const directory = join(home, 'TomCode')
  mkdirSync(directory)
  const calls: unknown[][] = []
  const activity = { status: 'running', mode: 'ask', turnId: 'turn', messages: [] }
  const service = {
    busy: true, openThread: async () => activity,
    send: async (...args: unknown[]) => { calls.push(['send', ...args]) },
    steer: async (...args: unknown[]) => { calls.push(['steer', ...args]) },
    setTurnApprovalMode: async (...args: unknown[]) => { calls.push(['mode', ...args]); return true },
    setContinuous: (...args: unknown[]) => { calls.push(['continuous', ...args]); return true },
    quota: async (profile: string) => { calls.push(['quota', profile]); return [] },
    newThread: async (...args: unknown[]) => { calls.push(['newThread', ...args]); return { id: 'new', projectId: 'project' } },
    continueThread: async (...args: unknown[]) => {
      calls.push(['continueThread', ...args]); return { thread: { id: 'next', projectId: 'project' } }
    },
    stop: async (...args: unknown[]) => { calls.push(['stop', ...args]); return true },
  } as unknown as Parameters<typeof localCommand>[2]
  const workspace: Parameters<typeof localCommand>[1] = () => ({ version: 'fixture', threads: [], executable: '',
    profiles: [{ id: 'demo-c', name: 'Fixture', approvalMode: 'auto' }],
    projects: [{ id: 'project', name: 'Fixture project', path: 'local' }],
  })
  const stopped = { addresses: [{ address: '192.168.1.1', name: 'fixture' }], share: { phase: 'off' as const } }
  let pending = true
  let phoneStatus: ReturnType<PhoneCommands['status']> = stopped
  const phone: PhoneCommands = {
    status: () => phoneStatus,
    start: async (thread, address) => {
      calls.push(['phoneStart', thread, address])
      phoneStatus = { ...stopped, share: { phase: 'pending', title: 'Fixture', threadId: thread, address,
        requestId: 'pending-id', link: 'private-link', qr: 'private-qr', peer: 'private-peer' } }
      return phoneStatus
    },
    stop: () => { calls.push(['phoneStop']); return stopped },
    decide: (id, approve) => {
      calls.push(['phoneDecide', id, approve])
      if (id !== 'pending-id' || !pending) return false
      pending = false
      return true
    },
  }
  const close = await startCommandBridge(directory, command => localCommand(command, workspace, service, phone))
  try {
    const file = fileURLToPath(new URL('../scripts/TomCode-Command.ps1', import.meta.url)).replaceAll("'", "''")
    const script = `
      $ErrorActionPreference = 'Stop'
      $client = '${file}'
      if ((& $client health).version -ne 'fixture') { throw 'health failed' }
      if ((& $client list).profiles[0].id -ne 'demo-c') { throw 'list failed' }
      if ((& $client HeLp).schemaVersion -ne 1) { throw 'help failed' }
      if ((& $client capabilities).actions.quota.fields.profileId.required -ne $true) { throw 'capabilities failed' }
      if ($null -ne ( & $client quota -ProfileId demo-c ).fiveHour) { throw 'unknown quota changed' }
      if (( & $client newThread -ProfileId demo-c -ProjectId project ).thread -ne 'new') { throw 'newThread failed' }
      if (( & $client continueThread -Thread thread -ProfileId demo-c -Message 'safe summary' ).thread -ne 'next') { throw 'continueThread failed' }
      $state = & $client status -Thread thread
      if ($state.steerTurnId -ne 'turn') { throw 'status failed' }
      & $client send -Thread thread -Message hello -ApprovalMode auto -Continuous $true | Out-Null
      & $client steer -Thread thread -TurnId $state.steerTurnId -Message follow -RequiredApprovalMode ask | Out-Null
      & $client setApprovalMode -Thread thread -TurnId turn -ApprovalMode ask | Out-Null
      & $client setContinuous -Thread thread -TurnId turn -Continuous $false | Out-Null
      & $client setContinuous -Thread thread -WorkId work -Continuous $true | Out-Null
      & $client stop -Thread thread -TurnId turn | Out-Null
      & $client stop -Thread thread -WorkId work | Out-Null
      $address = (& $client phoneStatus).addresses[0].address
      $share = (& $client phoneStart -Thread thread -Address $address).share
      $statusShare = (& $client phoneStatus).share
      foreach ($result in @($share, $statusShare)) {
        if ($result.requestId -ne 'pending-id' -or $result.link -ne 'private-link' -or $result.qr -ne 'private-qr' -or $result.peer -ne 'private-peer' -or $result.ticket) { throw 'phone response changed' }
      }
      if ((& $client phoneDecide -RequestId wrong-id -Approve $true).accepted) { throw 'used the wrong request id' }
      if (!(& $client phoneDecide -RequestId pending-id -Approve $false).accepted) { throw 'explicit false was lost' }
      if ((& $client phoneDecide -RequestId pending-id -Approve $true).accepted) { throw 'replayed a decision' }
      & $client phoneStop | Out-Null
    `
    const executable = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      env: { ...process.env, LOCALAPPDATA: home }, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], timeout: 35_000,
    })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
    const exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    })
    assert.equal(exitCode, 0, stderr)
    assert.deepEqual(calls, [
      ['quota', 'demo-c'], ['newThread', 'demo-c', 'project'], ['continueThread', 'thread', 'demo-c', 'safe summary'],
      ['send', 'thread', 'hello', 'auto', true],
      ['steer', 'thread', 'turn', 'follow', 'ask'],
      ['mode', 'thread', 'turn', 'ask'],
      ['continuous', 'thread', { turnId: 'turn' }, false],
      ['continuous', 'thread', { workId: 'work' }, true],
      ['stop', 'thread', { turnId: 'turn' }], ['stop', 'thread', { workId: 'work' }],
      ['phoneStart', 'thread', '192.168.1.1'],
      ['phoneDecide', 'wrong-id', true], ['phoneDecide', 'pending-id', false], ['phoneDecide', 'pending-id', true], ['phoneStop'],
    ])
    await assert.rejects(localCommand({ action: 'phoneDecide', requestId: 'pending-id' }, workspace, service, phone), /配對參數/)
    await assert.rejects(localCommand({ action: 'phoneDecide', requestId: 'pending-id', approve: 'true' }, workspace, service, phone), /配對參數/)
  } finally {
    close()
    rmSync(directory, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})
