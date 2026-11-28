import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import test from 'node:test'
import { RpcClient } from '../src/rpc-client.ts'

function fixture(source: string, notify: (method: string, params: unknown) => void = () => {}) {
  return new RpcClient(spawn(process.execPath, ['-e', source], { stdio: 'pipe' }), notify)
}

test('handles partial UTF-8, notifications and a server approval request with the same ID', async () => {
  const events: unknown[] = []
  const rpc = fixture(`
    const lines = require('node:readline').createInterface({input: process.stdin})
    lines.on('line', line => {
      const packet = JSON.parse(line)
      if (packet.method === 'probe') {
        console.log(JSON.stringify({id: packet.id, method: 'item/commandExecution/requestApproval', params: {}}))
        console.log(JSON.stringify({method: 'example/unknown', params: 1}))
      } else {
        const bytes = Buffer.from(JSON.stringify({id: packet.id, result: {approval: packet.result, text: '測試'}}) + '\\n')
        const split = bytes.indexOf(Buffer.from('測')) + 1
        process.stdout.write(bytes.subarray(0, split))
        setImmediate(() => process.stdout.write(bytes.subarray(split)))
      }
    })
  `, (method, params) => events.push([method, params]))
  try {
    assert.deepEqual(await rpc.request('probe', {}), { approval: { decision: 'decline' }, text: '測試' })
    assert.deepEqual(events, [['example/unknown', 1]])
  } finally {
    await rpc.close()
  }
})

test('rejects malformed stdout without printing the raw payload', async () => {
  const rpc = fixture("process.stdin.once('data', () => console.log('invalid JSON'))")
  try {
    await assert.rejects(rpc.request('probe', {}), /Invalid App Server protocol data/)
  } finally {
    await rpc.close()
  }
})

test('rejects pending requests on process exit and times out an unresponsive server', async () => {
  const exited = fixture("process.stdin.once('data', () => process.exit(7))")
  const silent = fixture("process.stdin.resume()")
  try {
    await assert.rejects(exited.request('probe', {}), /stopped \(7\)/)
    await assert.rejects(silent.request('probe', {}, 80), /RPC timeout/)
  } finally {
    await Promise.all([exited.close(), silent.close()])
  }
})

test('requires a review decision for one command and refuses unsupported requests', async () => {
  const rpc = new RpcClient(spawn(process.execPath, ['-e', `
    const lines = require('node:readline').createInterface({input: process.stdin})
    const replies = {}
    let requestId
    lines.on('line', line => {
      const packet = JSON.parse(line)
      if (packet.method === 'probe') {
        requestId = packet.id
        console.log(JSON.stringify({id: 'command', method: 'item/commandExecution/requestApproval', params: {command: 'read fixture'}}))
        console.log(JSON.stringify({id: 'unknown', method: 'example/unsupported', params: {}}))
        return
      }
      replies[packet.id] = packet.result ?? packet.error
      if (Object.keys(replies).length === 2) {
        console.log(JSON.stringify({id: requestId, result: replies}))
      }
    })
  `], { stdio: 'pipe' }), () => {}, async (method, input) => {
    assert.equal(method, 'item/commandExecution/requestApproval')
    assert.deepEqual(input, { command: 'read fixture' })
    return true
  })
  try {
    assert.deepEqual(await rpc.request('probe', {}), {
      command: { decision: 'accept' },
      unknown: { code: -32601, message: 'Server request unsupported by TomCode M0.' },
    })
  } finally {
    await rpc.close()
  }
})
