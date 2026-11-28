import assert from 'node:assert/strict'
import { request as httpsRequest } from 'node:https'
import { X509Certificate } from 'node:crypto'
import type { TLSSocket } from 'node:tls'
import { test } from 'node:test'
import { PhoneShare, phoneChatState, privateIpv4 } from '../src/desktop/phone-share.ts'
import type { Activity, PhoneShareState } from '../src/desktop/contracts.ts'

const thread = { id: 'shared-thread', title: 'Fixture only', profileId: 'profile', projectId: 'project', updatedAt: 0 }
const addresses = () => [{ name: 'fixture', address: '127.0.0.1' }]

test('Tailscale and private IPv4 selection excludes neighboring and public addresses', () => {
  for (const ip of ['100.63.255.255', '100.128.0.0', '172.32.0.1', '8.8.8.8', '127.0.0.1', '::1']) assert.equal(privateIpv4(ip), false, ip)
  for (const ip of ['100.64.0.0', '100.127.255.255', '192.168.1.1', '10.0.0.1', '172.31.0.1']) assert.equal(privateIpv4(ip), true, ip)
})

test('phone state uses stable ids, hides sensitive tool status and respects the Android byte limit', () => {
  const messages: Activity['messages'] = Array.from({ length: 30 }, (_, i) => ({
    id: String(i), role: i % 2 === 0 ? 'assistant' : 'user', text: '\u0000'.repeat(8000),
  }))
  messages.push({ id: 'tool', role: 'tool', text: 'private command and path' })
  const approved = phoneChatState({ status: 'approval', messages, turnId: 'hidden', mode: 'ask', error: 'private error' })
  const encoded = JSON.stringify(approved)
  assert.equal(approved.chatProtocol, 2)
  assert.deepEqual(approved.lines, ['等待在 TomCode 視窗核准'])
  assert.equal(approved.turnId, undefined)
  assert.equal(approved.messages.at(-1)?.id, '29')
  assert(!encoded.includes('private'))
  assert(Buffer.byteLength(encoded) <= 96 * 1024)
  assert.equal(phoneChatState({ status: 'running', turnId: 'auto-turn', mode: 'auto', messages: [] }).turnId, undefined)
})

test('HTTPS pins its certificate and limits pairing and commands to the selected conversation', async () => {
  let activity: Activity = { status: 'running', mode: 'ask', turnId: 'turn-a', messages: [] }
  const actions: unknown[][] = []
  let releaseRead: (() => void) | undefined
  let enteredRead: (() => void) | undefined
  const events: PhoneShareState[] = []
  const phone = new PhoneShare({
    async openThread(id) {
      assert.equal(id, thread.id)
      if (enteredRead) {
        enteredRead()
        await new Promise<void>(resolve => { releaseRead = resolve })
      }
      return activity
    },
    async send(id, text, mode, continuous, settings, authorize) {
      assert(authorize())
      actions.push(['send', id, text, mode, continuous, settings])
    },
    async steer(id, turn, text, mode, authorize) {
      assert(authorize())
      if (activity.status !== 'running' || activity.mode !== 'ask' || turn !== activity.turnId) return false
      actions.push(['steer', id, turn, text, mode])
      return true
    },
  }, state => events.push(state), addresses, 0)
  try {
    await assert.rejects(phone.start(thread, '8.8.8.8'), /IPv4/)
    const { share } = await phone.start(thread, '127.0.0.1')
    assert(share.phase === 'waiting' && share.link && share.qr?.startsWith('data:image/png;base64,'))
    const parsed = new URL(share.link)
    const [, pin, code] = parsed.pathname.split('/')
    assert.match(pin, /^[a-f0-9]{64}$/)
    assert.match(code, /^[a-zA-Z0-9_-]{32}$/)
    let ticket = ''
    function call(path: string, body?: object, headers: Record<string, string> = {}) {
      return new Promise<{ code: number; data: Record<string, unknown> }>((resolve, reject) => {
        const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
        const req = httpsRequest({
          hostname: parsed.hostname, port: parsed.port, path, method: bytes ? 'POST' : 'GET',
          rejectUnauthorized: false, agent: false,
          headers: { ...(bytes && { 'Content-Type': 'application/json', 'Content-Length': String(bytes.length) }),
            ...(ticket && { Authorization: 'Bearer ' + ticket }), ...headers },
        }, res => {
          const cert = new X509Certificate((res.socket as TLSSocket).getPeerCertificate().raw)
          assert.equal(cert.checkIP(parsed.hostname), parsed.hostname)
          assert.equal(cert.fingerprint256.replaceAll(':', '').toLowerCase(), pin)
          const parts: Buffer[] = []
          res.on('data', part => parts.push(part))
          res.on('error', reject)
          res.on('end', () => resolve({ code: res.statusCode!, data: JSON.parse(Buffer.concat(parts).toString('utf8')) }))
        })
        req.on('error', reject)
        req.end(bytes)
      })
    }
    assert.equal((await call('/v1/chat/state')).code, 403)
    assert.equal((await call('/v1/pair', { code }, { Origin: 'https://example.test' })).code, 403)
    const pair = await call('/v1/pair', { code })
    assert.equal(pair.code, 200)
    ticket = String(pair.data.ticket)
    assert.equal((await call('/v1/pair', { code })).code, 403)
    assert.deepEqual((await call('/v1/status')).data, { status: 'pending', mode: 'codex' })
    assert.equal((await call('/v1/chat/send', { text: 'blocked' })).code, 403)
    assert.equal((await call('/v1/chat/state')).code, 403)
    const pending = events.at(-1)
    assert(pending?.phase === 'pending' && pending.requestId)
    assert.equal(phone.decide('another-request', true), false)
    assert(phone.decide(pending.requestId, true))
    assert.equal(phone.decide(pending.requestId, false), false)
    assert.equal((await call('/v1/status')).data.status, 'approved')
    assert.equal((await call('/v1/chat/state')).data.turnId, 'turn-a')
    assert.equal((await call('/v1/command', { action: 'phoneDecide', requestId: pending.requestId, approve: true })).code, 404)
    assert.equal((await call('/v1/input', { type: 'paste' })).code, 404)
    assert.equal((await call('/v1/frame')).code, 404)
    assert.equal((await call('/v1/chat/send', { text: 'other', thread: 'private-other' })).code, 400)
    assert.equal((await call('/v1/chat/send', { text: 'other', approvalMode: 'full' })).code, 400)
    assert.equal((await call('/v1/chat/send', { text: 'new' })).data.status, 'busy')
    activity = { ...activity, turnId: 'turn-b' }
    assert.equal((await call('/v1/chat/send', { text: 'old', turnId: 'turn-a' })).data.status, 'stale_turn')
    assert.deepEqual(actions, [])
    assert.equal((await call('/v1/chat/send', { text: 'current', turnId: 'turn-b' })).data.status, 'accepted')
    activity = { status: 'idle', messages: [] }
    assert.equal((await call('/v1/chat/send', { text: 'fresh' })).data.status, 'accepted')
    assert.deepEqual(actions, [
      ['steer', thread.id, 'turn-b', 'current', 'ask'],
      ['send', thread.id, 'fresh', 'ask', false, undefined],
    ])
    const blocked = new Promise<void>(resolve => { enteredRead = resolve })
    const inFlight = call('/v1/chat/state')
    await blocked
    assert.equal((await call('/v1/disconnect', {})).data.status, 'disconnected')
    releaseRead?.()
    assert.equal((await inFlight).code, 403)
    assert.equal((await call('/v1/status')).data.status, 'denied')
    assert.equal((await call('/v1/chat/state')).code, 403)
    phone.stop()
    await assert.rejects(call('/v1/status'))
  } finally {
    phone.stop()
  }
})
