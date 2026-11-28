import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'

type ObjectValue = Record<string, unknown>
type RequestId = string | number
export type ApprovalReviewer = (method: string, params: unknown) => Promise<boolean>

export class RpcTimeoutError extends Error {
  constructor(method: string) { super('RPC timeout for ' + method + '.') }
}

export class RpcResponseError extends Error {
  readonly payload: unknown

  constructor(method: string, code: unknown, payload: unknown) {
    super('App Server rejected ' + method + ' (RPC code ' + (typeof code === 'number' ? code : 'unknown') + ').')
    this.payload = payload
  }
}

interface Pending {
  method: string
  resolve(value: unknown): void
  reject(error: Error): void
  timer: NodeJS.Timeout
}

export function object(value: unknown): ObjectValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('App Server sent an unexpected JSON value.')
  }
  return value as ObjectValue
}

export function identifier(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('Missing App Server identifier.')
  return value
}

export function approvalResponse(method: string): ObjectValue | undefined {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: 'decline' }
    case 'item/permissions/requestApproval':
      return { permissions: {}, scope: 'turn' }
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return { decision: { denied: { rejection: 'TomCode M0 declined this request.' } } }
  }
}

export class RpcClient {
  private nextId = 1
  private pending = new Map<number, Pending>()
  private failure?: Error
  private child: ChildProcessWithoutNullStreams
  private stopped: Promise<void>

  constructor(
    child: ChildProcessWithoutNullStreams,
    notify: (method: string, params: unknown) => void,
    review?: ApprovalReviewer,
  ) {
    this.child = child
    child.stderr.resume()
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('line', (line) => {
      if (!line.trim() || this.failure) return
      try {
        const message = object(JSON.parse(line))
        const { id, method } = message
        if (typeof method === 'string') {
          if (typeof id === 'number' || typeof id === 'string') {
            void this.handleServerRequest(id, method, message.params, review).catch(() =>
              this.fail(new Error('Unable to respond to App Server request.')),
            )
          } else {
            notify(method, message.params)
          }
        } else if (typeof id === 'number') {
          this.resolveResponse(id, message)
        } else {
          throw new Error('Unrecognized RPC envelope')
        }
      } catch {
        this.fail(new Error('Invalid App Server protocol data on stdout.'))
        child.kill()
      }
    })
    child.on('error', () => this.fail(new Error('Unable to start or control App Server.')))
    child.stdin.on('error', () => this.fail(new Error('App Server stdin disconnected.')))
    lines.on('error', () => this.fail(new Error('App Server stdout disconnected.')))
    this.stopped = new Promise((resolve) => child.once('close', (code, signal) => {
      this.fail(new Error('App Server stopped (' + (signal ?? code ?? 'unknown') + ').'))
      resolve()
    }))
  }

  private send(message: ObjectValue) {
    if (this.failure) throw this.failure
    this.child.stdin.write(JSON.stringify(message) + '\n')
  }

  private fail(error: Error) {
    if (this.failure) return
    this.failure = error
    for (const request of this.pending.values()) {
      clearTimeout(request.timer)
      request.reject(error)
    }
    this.pending.clear()
  }

  private resolveResponse(id: number, message: ObjectValue) {
    const request = this.pending.get(id)
    if (!request) return
    this.pending.delete(id)
    clearTimeout(request.timer)
    if ('error' in message) {
      const error = message.error
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
      request.reject(new RpcResponseError(request.method, code, error))
      return
    }
    if (!('result' in message)) {
      request.reject(new Error('App Server response omitted result.'))
      return
    }
    request.resolve(message.result)
  }

  private async handleServerRequest(id: RequestId, method: string, params: unknown, review?: ApprovalReviewer) {
    let result = approvalResponse(method)
    if (review && method === 'item/commandExecution/requestApproval' &&
        await review(method, params).catch(() => false)) {
      result = { decision: 'accept' }
    }
    this.send(result
      ? { id, result }
      : { id, error: { code: -32601, message: 'Server request unsupported by TomCode M0.' } })
  }

  request(method: string, params: ObjectValue, timeoutMs = 10000): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure)
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new RpcTimeoutError(method))
      }, timeoutMs)
      this.pending.set(id, { method, resolve, reject, timer })
      try {
        this.send({ id, method, params })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  initialized() {
    this.send({ method: 'initialized' })
  }

  async waitForExit() {
    await this.stopped
    throw this.failure
  }

  async close() {
    const force = setTimeout(() => this.child.kill(), 1500)
    try {
      this.child.stdin.end()
      await this.stopped
    } finally {
      clearTimeout(force)
    }
  }
}
