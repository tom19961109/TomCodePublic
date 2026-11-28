import { randomBytes, timingSafeEqual } from 'node:crypto'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'

type Command = Record<string, unknown>

function respond(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(data))
}

async function read(request: IncomingMessage): Promise<Command> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of request) {
    bytes += chunk.length
    if (bytes > 96_000) throw new Error('指令內容過長。')
    chunks.push(chunk)
  }
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('指令格式錯誤。')
  return value as Command
}

export async function startCommandBridge(directory: string, execute: (command: Command) => Promise<unknown>) {
  const secret = randomBytes(32).toString('hex')
  const expected = Buffer.from('Bearer ' + secret)
  let port = 0
  const server = createServer({ requestTimeout: 10_000 }, (request, response) => {
    void (async () => {
      const authorization = Buffer.from(request.headers.authorization ?? '')
      if (request.socket.remoteAddress !== '127.0.0.1' || request.headers.host !== '127.0.0.1:' + port ||
          request.headers.origin || authorization.length !== expected.length || !timingSafeEqual(authorization, expected)) {
        respond(response, 403, { error: '無法驗證本機指令來源。' })
        return
      }
      if (request.method !== 'POST' || request.url !== '/v1/command' ||
          request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
        respond(response, 404, { error: '找不到本機指令接口。' })
        return
      }
      try {
        const result = await execute(await read(request))
        respond(response, 200, result)
      } catch (error) {
        respond(response, 400, { error: error instanceof Error ? error.message : 'TomCode 無法執行這個指令。' })
      }
    })().catch(() => response.destroy())
  })
  server.maxConnections = 12
  server.headersTimeout = 5_000
  server.setTimeout(10_000, socket => socket.destroy())
  const descriptor = join(directory, 'command-bridge.json')
  const stage = descriptor + '.' + randomBytes(8).toString('hex') + '.tmp'
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('TomCode 指令接口無法啟動。')
    port = address.port
    writeFileSync(stage, JSON.stringify({ url: 'http://127.0.0.1:' + port + '/v1/command', token: secret }), {
      flag: 'wx', mode: 0o600,
    })
    renameSync(stage, descriptor)
  } catch (error) {
    server.close()
    throw error
  } finally {
    rmSync(stage, { force: true })
  }
  return () => {
    server.close()
    server.closeAllConnections()
    rmSync(descriptor, { force: true })
  }
}
