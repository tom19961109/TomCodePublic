import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { startCommandBridge } from '../src/desktop/command-bridge.ts'
import { localCommand } from '../src/desktop/local-command.ts'
import { buildWorkRulesContext, WorkRulesStore } from '../src/desktop/work-rules.ts'

function mockSettings() {
  const values = new Map<string, string>()
  return {
    setting: (key: string) => values.get(key) ?? '',
    saveSetting(key: string, value: string) { values.set(key, value) },
  }
}

test('work rules load defaults, persist validated edits and reject stale revisions', async () => {
  const settings = mockSettings()
  const store = new WorkRulesStore(settings)
  const initial = store.get()
  assert.equal(initial.revision, 0)
  assert.ok(initial.groups.some(group => group.title === '作品串接'))
  const groups = [{ title: '  Local  ', sections: [{ title: 'Example', items: ['Keep this rule  '] }] }]
  const saved = store.update(initial.revision, groups)
  assert.deepEqual(saved, { revision: 1, groups: [{ title: 'Local', sections: [{ title: 'Example', items: ['Keep this rule'] }] }] })
  assert.deepEqual(new WorkRulesStore(settings).get(), saved)
  for (const malformed of [null, [{ title: '', sections: [] }], [{ title: 'Example', sections: [{ title: 'Bad', items: [true] }] }],
    [{ title: 'Large', sections: [{ title: 'Large', items: Array.from({ length: 20 }, () => '字'.repeat(500)) }] }]]) {
    assert.throws(() => store.update(saved.revision, malformed), /守則/)
  }
  assert.throws(() => store.update(initial.revision, []), /守則已由其他視窗或指令更新/)
  assert.deepEqual(store.get(), saved)
  const context = buildWorkRulesContext(store.get())['tomcode.work-rules']
  assert.equal(context.kind, 'application')
  assert.match(context.value, /Keep this rule/)
  assert.doesNotMatch(buildWorkRulesContext(store.update(saved.revision, []))['tomcode.work-rules'].value, /Keep this rule/)
})

test('local rules commands exchange structured arrays with Windows PowerShell', { skip: process.platform !== 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'tomcode-rules-cli-'))
  const directory = join(root, 'TomCode')
  mkdirSync(directory)
  const store = new WorkRulesStore(mockSettings())
  const workspace = () => { throw new Error('rules must not access account or workspace state') }
  const service = {} as Parameters<typeof localCommand>[2]
  const close = await startCommandBridge(directory, input => localCommand(input, workspace, service, undefined, store))
  try {
    const tool = fileURLToPath(new URL('../scripts/TomCode-Command.ps1', import.meta.url))
    const script = `
      $ErrorActionPreference = 'Stop'
      $tool = '${tool.replace(/'/g, "''")}'
      $rules = & $tool rulesGet
      if ($rules.revision -ne 0 -or !$rules.groups.Count) { throw 'Initial rules missing' }
      $updated = & $tool rulesUpdate -Revision $rules.revision -RulesJson '[{"title":"Tools","sections":[{"title":"Website","items":["Verify links"]}]}]'
      if ($updated.revision -ne 1 -or $updated.groups[0].sections[0].items[0] -ne 'Verify links') { throw 'Replace rules failed' }
      $cleared = & $tool rulesUpdate -Revision $updated.revision -RulesJson '[]'
      if ($cleared.revision -ne 2 -or $cleared.groups.Count -ne 0) { throw 'Clear rules failed' }
    `
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')], { env: { ...process.env, LOCALAPPDATA: root }, windowsHide: true })
    let output = ''
    child.stderr.on('data', chunk => { output += String(chunk) })
    const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve) })
    assert.equal(code, 0, output)
    assert.deepEqual(store.get(), { revision: 2, groups: [] })
  } finally {
    close()
    rmSync(root, { recursive: true, force: true })
  }
})
