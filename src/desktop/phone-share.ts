import { createHash, randomBytes, randomUUID, timingSafeEqual, X509Certificate } from 'node:crypto'
import { createServer, type Server } from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { generate } from 'selfsigned'
import QRCode from 'qrcode'
import { isActive, type Activity, type Conversation, type PhoneShareState } from './contracts.ts'

const port = 47821
const pairingMs = 5 * 60_000
const shareMs = 60 * 60_000
const maxStateBytes = 96 * 1024
const maxMessageBytes = 8000
const sharedAddress = (first: number, second: number) => first === 100 && second >= 64 && second <= 127
const tailscaleRange = (ip: string) => {
  const [first, second] = ip.split('.').map(Number)
  return sharedAddress(first, second)
}
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest()

export class WorkBusyError extends Error {}
export class PhoneShareEndedError extends Error {}

export function privateIpv4(ip: string) {
  if (!isIPv4(ip)) return false
  const [first, second] = ip.split('.').map(Number)
  return sharedAddress(first, second) || first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)
}

function privateAddresses() {
  const choices = new Map<string, string>()
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    for (const entry of addresses ?? []) {
      if (!entry.internal && privateIpv4(entry.address)) choices.set(entry.address, name)
    }
  }
  return [...choices].map(([address, name]) => ({ address, name }))
}

function reply(response: ServerResponse, code: number, data: unknown) {
  response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(data))
}

async function json(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw new Error('Expected JSON')
  const parts: Buffer[] = []
  let size = 0
  for await (const part of request) {
    size += part.length
    if (size > 50_000) throw new Error('Request too long')
    parts.push(part)
  }
  const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)))
  if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error('Expected object')
  return data as Record<string, unknown>
}

export function phoneTurn(activity: Activity) {
  return activity.status === 'running' && activity.mode === 'ask' ? activity.turnId : undefined
}

export function phoneChatState(activity: Activity) {
  const messages = activity.messages.filter(item => item.role === 'user' || item.role === 'assistant')
  const lines = activity.status === 'approval' ? ['等待在 TomCode 視窗核准']
    : activity.status === 'running' ? ['TomCode 處理中']
    : activity.status === 'quota' ? ['等待額度恢復'] : []
  const state = {
    running: isActive(activity.status), lines, agent: 'TomCode', chatProtocol: 2,
    answer: [...messages].reverse().find(item => item.role === 'assistant')?.text.slice(0, 5000) ?? '',
    error: activity.error || activity.status === 'failed' || activity.status === 'disconnected' ? '請在 TomCode 查看任務狀態。' : '',
    messages: [] as typeof messages, turnId: phoneTurn(activity),
  }
  for (const { id, role, text } of messages.slice(-24).reverse()) {
    state.messages.unshift({ id, role, text: text.slice(0, 8000) })
    if (Buffer.byteLength(JSON.stringify(state)) > maxStateBytes) {
      state.messages.shift()
      break
    }
  }
  return state
}

interface Chat {
  openThread(id: string): Promise<Activity>
  send(id: string, text: string, mode: 'ask', continuous: false, settings: undefined, authorize: () => boolean): Promise<void>
  steer(id: string, turnId: string, text: string, mode: 'ask', authorize: () => boolean): Promise<boolean | void>
}

interface Session {
  server: Server
  thread: Conversation
  state: Exclude<PhoneShareState, { phase: 'off' }>
  expiresAt: number
  code?: Buffer
  ticket?: Buffer
  peer?: string
  timer?: NodeJS.Timeout
}

export class PhoneShare {
  private session?: Session
  private starting?: AbortController

  private readonly chat: Chat
  private readonly publish: (state: PhoneShareState) => void
  private readonly addresses: typeof privateAddresses
  private readonly listenPort: number

  constructor(chat: Chat, publish: (state: PhoneShareState) => void, addresses = privateAddresses, listenPort = port) {
    this.chat = chat
    this.publish = publish
    this.addresses = addresses
    this.listenPort = listenPort
  }

  status() {
    return { addresses: this.addresses(), share: this.session?.state ?? { phase: 'off' as const } }
  }

  async start(thread: Conversation, address: unknown) {
    if (typeof address !== 'string' || !this.addresses().some(entry => entry.address === address)) {
      throw new Error('請選擇本機的私人 IPv4 位址。')
    }
    if (this.starting || this.session) throw new Error('請先結束目前的手機分享。')
    const startup = new AbortController()
    this.starting = startup
    try {
      const identity = await generate([{ name: 'commonName', value: address }], {
        algorithm: 'sha256',
        notBeforeDate: new Date(Date.now() - 60_000),
        notAfterDate: new Date(Date.now() + 2 * shareMs),
        extensions: [
          { name: 'basicConstraints', cA: false },
          { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
          { name: 'extKeyUsage', serverAuth: true },
          { name: 'subjectAltName', altNames: [{ type: 7, ip: address }] },
        ],
      })
      const fingerprint = hash(new X509Certificate(identity.cert).raw).toString('hex')
      const code = randomBytes(24).toString('base64url')
      const server = createServer({
        cert: identity.cert, key: identity.private, minVersion: 'TLSv1.2',
        handshakeTimeout: 5000,
      }, (request, response) => {
        void this.handle(session, request, response).catch(() => {
          if (!response.headersSent && !response.destroyed) reply(response, 503, { status: 'unavailable' })
        })
      })
      server.maxConnections = 16
      server.headersTimeout = 5_000
      server.requestTimeout = 10_000
      server.setTimeout(15_000, socket => socket.destroy())
      const session: Session = {
        server, thread, code: hash(code), expiresAt: Date.now() + pairingMs,
        state: { phase: 'waiting', threadId: thread.id, title: thread.title, address },
      }
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen({ port: this.listenPort, host: address, signal: startup.signal }, () => {
            server.removeListener('error', reject)
            resolve()
          })
          startup.signal.addEventListener('abort', () => reject(new Error('分享已結束。')), { once: true })
          if (startup.signal.aborted) reject(new Error('分享已結束。'))
        })
        server.on('error', () => { if (this.session === session) this.stop() })
        const bound = server.address()
        if (!bound || typeof bound === 'string') throw new Error('無法啟動手機分享。')
        const link = `tomremote://${address}:${bound.port}/${fingerprint}/${code}`
        const qr = await QRCode.toDataURL(link, { width: 288, margin: 4, errorCorrectionLevel: 'M' })
        if (startup.signal.aborted) throw new Error('分享已結束。')
        session.state = { ...session.state, link, qr }
        this.session = session
        this.expire(session, pairingMs)
        this.publish(session.state)
        return this.status()
      } catch (error) {
        server.close()
        server.closeAllConnections()
        if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') throw new Error('連接埠 47821 已使用。請先結束其他 TomRemote 分享。')
        throw error
      }
    } finally {
      if (this.starting === startup) this.starting = undefined
    }
  }

  stop() {
    this.starting?.abort()
    const session = this.session
    this.session = undefined
    if (session) {
      clearTimeout(session.timer)
      session.server.close()
      session.server.closeAllConnections()
    }
    this.publish({ phase: 'off' })
    return this.status()
  }

  decide(requestId: string, allow: boolean) {
    const session = this.session
    if (!session || this.phase(session) !== 'pending' || session.state.requestId !== requestId) return false
    this.transition(session, allow ? 'approved' : 'denied')
    if (allow) this.expire(session, shareMs)
    return true
  }

  private expire(session: Session, duration: number) {
    clearTimeout(session.timer)
    session.expiresAt = Date.now() + duration
    session.timer = setTimeout(() => this.transition(session, 'denied'), duration)
    session.timer.unref()
  }

  private transition(session: Session, phase: 'approved' | 'denied') {
    if (this.session !== session) return
    session.code = undefined
    if (phase === 'denied') {
      clearTimeout(session.timer)
      session.expiresAt = 0
    }
    const { threadId, title, address } = session.state
    session.state = { phase, threadId, title, address }
    this.publish(session.state)
  }

  private phase(session: Session) {
    if (this.session !== session || Date.now() >= session.expiresAt) return 'denied'
    return session.state.phase
  }

  private ticketMatches(session: Session, request: IncomingMessage) {
    const auth = request.headers.authorization
    return Boolean(session.peer === request.socket.remoteAddress && session.ticket &&
      typeof auth === 'string' && /^Bearer [a-zA-Z0-9_-]{43}$/.test(auth) &&
      timingSafeEqual(session.ticket, hash(auth.slice(7))))
  }

  private async handle(session: Session, request: IncomingMessage, response: ServerResponse) {
    const bound = session.server.address()
    const peer = request.socket.remoteAddress
    const denied = () => reply(response, 403, { status: 'denied' })
    if (!bound || typeof bound === 'string' || request.headers.host !== `${session.state.address}:${bound.port}` ||
        request.headers.origin !== undefined || !peer || !(peer === session.state.address ||
        (privateIpv4(peer) && tailscaleRange(peer) === tailscaleRange(session.state.address)))) return denied()
    const route = request.method + ' ' + request.url
    if (route === 'POST /v1/pair') {
      const body = await json(request).catch(() => null)
      if (!body || Object.keys(body).length !== 1 || this.phase(session) !== 'waiting' || !session.code ||
          typeof body.code !== 'string' || !/^[a-zA-Z0-9_-]{32}$/.test(body.code) ||
          !timingSafeEqual(session.code, hash(body.code))) return denied()
      const ticket = randomBytes(32).toString('base64url')
      session.code = undefined
      session.ticket = hash(ticket)
      session.peer = peer
      const { threadId, title, address } = session.state
      session.state = { phase: 'pending', threadId, title, address, requestId: randomUUID(), peer }
      this.publish(session.state)
      return reply(response, 200, { ticket })
    }
    if (!this.ticketMatches(session, request)) return denied()
    if (route === 'GET /v1/status') {
      const phase = this.phase(session)
      return reply(response, 200, { status: phase === 'waiting' ? 'denied' : phase, mode: 'codex' })
    }
    if (route === 'POST /v1/disconnect') {
      this.transition(session, 'denied')
      return reply(response, 200, { status: 'disconnected' })
    }
    const authorized = () => this.phase(session) === 'approved'
    if (!authorized()) return denied()
    if (route === 'GET /v1/chat/state') {
      const activity = await this.chat.openThread(session.thread.id)
      return authorized() ? reply(response, 200, phoneChatState(activity)) : denied()
    }
    if (route !== 'POST /v1/chat/send') return reply(response, 404, { status: 'unknown_route' })
    const body = await json(request).catch(() => null)
    if (!authorized()) return denied()
    if (!body || Object.keys(body).some(key => key !== 'text' && key !== 'turnId') ||
        typeof body.text !== 'string' || !body.text.trim() || Buffer.byteLength(body.text) > maxMessageBytes ||
        (Object.hasOwn(body, 'turnId') && (typeof body.turnId !== 'string' || !body.turnId.trim() || body.turnId.length > 128))) {
      return reply(response, 400, { status: 'invalid_request' })
    }
    try {
      const id = session.thread.id
      if (typeof body.turnId === 'string') {
        if (await this.chat.steer(id, body.turnId, body.text, 'ask', authorized) === false) {
          return authorized() ? reply(response, 200, { status: 'stale_turn' }) : denied()
        }
      } else {
        const activity = await this.chat.openThread(id)
        if (!authorized()) return denied()
        if (isActive(activity.status)) return reply(response, 200, { status: 'busy' })
        await this.chat.send(id, body.text, 'ask', false, undefined, authorized)
      }
      return reply(response, 200, { status: 'accepted' })
    } catch (error) {
      if (error instanceof WorkBusyError) return reply(response, 200, { status: 'busy' })
      if (error instanceof PhoneShareEndedError) return denied()
      throw error
    }
  }
}
