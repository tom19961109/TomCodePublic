import { spawn, spawnSync } from 'node:child_process'
import version from '../version.json' with { type: 'json' }
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { childEnvironment, codexExecutable, profileHome, verifiedVersion } from './profile.ts'
import { identifier, object, RpcClient } from './rpc-client.ts'

const [, , action = 'probe', profile = 'demo-b', ...extra] = process.argv

class Session {
  readonly rpc: RpcClient
  private readonly events = new EventEmitter()

  constructor(path: string, env: NodeJS.ProcessEnv, cwd: string, review = false) {
    const child = spawn(path, ['app-server', '--stdio', '-c', 'cli_auth_credentials_store="file"'], {
      env, cwd, windowsHide: true, stdio: 'pipe',
    })
    let reviewing = false
    this.rpc = new RpcClient(child, (method, params) => this.events.emit('rpc:' + method, params),
      async (_method, value) => {
        const params = object(value)
        const command = params.command
        const at = typeof params.cwd === 'string' ? params.cwd.toLowerCase() : ''
        console.log('\n收到指令授權 ' + JSON.stringify({ command, cwd: params.cwd }))
        if (!review || !process.stdin.isTTY || reviewing || params.networkApprovalContext ||
            at !== cwd.toLowerCase() || typeof command !== 'string') {
          console.log('已拒絕此授權。')
          return false
        }
        reviewing = true
        const terminal = createInterface({ input: process.stdin, output: process.stdout })
        try {
          const answer = await terminal.question('僅核准此指令請輸入 accept，直接按 Enter 拒絕 ', {
            signal: AbortSignal.timeout(45000),
          })
          const accepted = answer.trim() === 'accept'
          console.log(accepted ? '已單次核准。' : '已拒絕此授權。')
          return accepted
        } finally {
          terminal.close()
          reviewing = false
        }
      },
    )
  }

  async initialize(home: string) {
    const reply = object(await this.rpc.request('initialize', {
      clientInfo: { name: 'tomcode_m0', title: 'TomCode by TomForge', version: '0.1.0' },
      capabilities: null,
    }))
    if (realpathSync(identifier(reply.codexHome)).toLowerCase() !== home.toLowerCase()) {
      throw new Error('App Server returned an unexpected Codex home.')
    }
    this.rpc.initialized()
    return object(await this.rpc.request('account/read', { refreshToken: false }))
  }

  async turn(threadId: string, prompt: string, interrupt = false) {
    const finished = new Map<string, string>()
    const deltas = new Set<string>()
    const started = new Set<string>()
    const onStarted = (value: unknown) => {
      const notification = object(value)
      if (notification.threadId === threadId) started.add(identifier(object(notification.turn).id))
    }
    const onCompleted = (value: unknown) => {
      const notification = object(value)
      if (notification.threadId !== threadId) return
      const turn = object(notification.turn)
      finished.set(identifier(turn.id), identifier(turn.status))
    }
    const onDelta = (value: unknown) => {
      const notification = object(value)
      if (notification.threadId === threadId && typeof notification.delta === 'string') {
        deltas.add(identifier(notification.turnId))
        process.stdout.write(notification.delta)
      }
    }
    this.events.on('rpc:turn/started', onStarted)
    this.events.on('rpc:turn/completed', onCompleted)
    this.events.on('rpc:item/agentMessage/delta', onDelta)
    try {
      const reply = object(await this.rpc.request('turn/start', {
        threadId, input: [{ type: 'text', text: prompt, text_elements: [] }],
      }))
      const turnId = identifier(object(reply.turn).id)
      if (interrupt) {
        const deadline = Date.now() + 10000
        while (!started.has(turnId) && !finished.has(turnId) && Date.now() < deadline) {
          await delay(50)
        }
        if (started.has(turnId) && !finished.has(turnId)) {
          await this.rpc.request('turn/interrupt', { threadId, turnId })
        }
      }
      const status = await Promise.race([this.waitForTurn(finished, turnId), this.rpc.waitForExit()])
      console.log('\n任務狀態 ' + status)
      return { status, streamed: deltas.has(turnId) }
    } finally {
      this.events.off('rpc:turn/started', onStarted)
      this.events.off('rpc:turn/completed', onCompleted)
      this.events.off('rpc:item/agentMessage/delta', onDelta)
    }
  }

  private async waitForTurn(finished: Map<string, string>, turnId: string) {
    const deadline = Date.now() + 120000
    while (Date.now() < deadline) {
      const status = finished.get(turnId)
      if (status) return status
      await delay(100, undefined, { ref: false })
    }
    throw new Error('等待 turn/completed 逾時。')
  }
}

function showAccount(info: Record<string, unknown>) {
  if (info.account === null) {
    console.log('獨立設定檔尚未登入。')
    return
  }
  const account = object(info.account)
  console.log('登入方式 ' + identifier(account.type))
  if (account.type === 'chatgpt') {
    console.log('方案 ' + (typeof account.planType === 'string' ? account.planType : '未知'))
  }
}

async function checkIsolation(profileA: string, profileB: string, threadId: string) {
  const users: string[] = []
  for (const [index, slug] of [profileA, profileB].entries()) {
    const home = profileHome(slug)
    const env = childEnvironment(home)
    const session = new Session(codexExecutable(env), env, tmpdir())
    try {
      const account = await session.initialize(home)
      if (account.account === null || object(account.account).type !== 'chatgpt') {
        throw new Error('兩個設定檔都需要登入 ChatGPT。')
      }
      users.push(identifier(account.userId))
      const list = object(await session.rpc.request('thread/list', { includedThreadIds: [threadId] }))
      if (!Array.isArray(list.data) || list.data.length !== (index === 0 ? 1 : 0)) {
        throw new Error('測試對話的可見性與設定檔不符。')
      }
    } finally {
      await session.rpc.close()
    }
  }
  if (users[0] === users[1]) throw new Error('請為兩個測試設定檔選擇不同的測試帳號。')
  console.log('已確認不同帳號，且指定對話只存在於建立它的設定檔。')
}

async function main() {
  if (action === '--version') { console.log('TomCode ' + version.version); return }
  if (action === '--help') { console.log('npm run poc -- <probe|login|smoke|interrupt> <profile> [--review]'); return }
  if (action === 'isolation' && extra.length === 2 && profile !== extra[0]) {
    await checkIsolation(profile, extra[0], extra[1])
    return
  }
  const review = action === 'smoke' && extra.length === 1 && extra[0] === '--review'
  if (!['probe', 'login', 'smoke', 'interrupt'].includes(action) || (extra.length && !review)) {
    throw new Error('Usage: npm run poc -- <probe|login|smoke|interrupt> <profile> [--review] or isolation <owner> <other> <thread-id>')
  }
  const home = profileHome(profile)
  const env = childEnvironment(home)
  const path = codexExecutable(env)
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), 'tomcode-fixture-'))
  if (action === 'login') {
    const login = spawnSync(path, ['login', '-c', 'cli_auth_credentials_store="file"'], {
      env, cwd, stdio: 'inherit',
    })
    if (login.status !== 0) throw new Error('官方 Codex CLI 登入未完成。')
    return
  }

  let session = new Session(path, env, cwd, review)
  try {
    const account = await session.initialize(home)
    console.log('Codex ' + verifiedVersion + ' 已完成 stdio 握手，設定檔 ' + profile)
    showAccount(account)
    const list = object(await session.rpc.request('thread/list', { limit: 1 }))
    if (!Array.isArray(list.data)) throw new Error('thread/list 格式不符。')
    console.log('thread/list 通過，回傳 ' + list.data.length + ' 筆。')
    if (action === 'probe') return
    if (account.account === null || object(account.account).type !== 'chatgpt') {
      throw new Error('請先透過官方 CLI 登入此設定檔的 ChatGPT 帳號。')
    }

    if (action === 'interrupt') {
      const start = object(await session.rpc.request('thread/start', {
        cwd, approvalPolicy: 'never', sandbox: 'read-only',
      }))
      const threadId = identifier(object(start.thread).id)
      const result = await session.turn(threadId, '請寫一篇長文說明軟體測試。請只回覆文字。', true)
      if (result.status !== 'interrupted') throw new Error('未收到 interrupted 狀態。')
      return
    }

    const gitEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^GIT_/i.test(key)))
    const init = spawnSync('git.exe', ['init', '--quiet', '--template='], { cwd, env: gitEnv, stdio: 'ignore', timeout: 10000 })
    if (init.status !== 0) throw new Error('無法建立 Git 測試專案。')
    const file = join(cwd, 'probe.txt')
    writeFileSync(file, 'before\n')
    const start = object(await session.rpc.request('thread/start', {
      cwd, approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'workspace-write',
      developerInstructions: '這是 TomCode 測試。所有操作限於此臨時專案，禁止連線、修改專案以外的檔案及索取憑證。',
    }))
    const threadId = identifier(object(start.thread).id)
    const finished = await session.turn(threadId,
      '把這個臨時專案的 probe.txt 唯一一行改為 tomcode-m0-ok，然後用繁體中文簡短回覆。')
    if (finished.status !== 'completed' || !finished.streamed || !/^tomcode-m0-ok\r?\n?$/.test(readFileSync(file, 'utf8'))) {
      throw new Error('未確認串流回覆、完成狀態或測試檔案修改。')
    }
    console.log('已確認測試檔案內容。')
    await session.rpc.close()
    session = new Session(path, env, cwd)
    const restarted = await session.initialize(home)
    const before = identifier(account.userId)
    if (restarted.userId !== before) throw new Error('重啟後帳號識別不一致。')
    const resumed = object(await session.rpc.request('thread/resume', { threadId, excludeTurns: true }))
    if (object(resumed.thread).id !== threadId) throw new Error('重啟後對話識別不一致。')
    console.log('已確認同一帳號及對話可在程序重啟後恢復。測試對話 ID ' + threadId)
    const interrupted = await session.turn(threadId, '請寫一篇長文說明軟體測試。請只回覆文字。', true)
    if (interrupted.status !== 'interrupted') throw new Error('未收到 interrupted 狀態。')
  } finally {
    await session.rpc.close()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'TomCode M0 驗證失敗。')
  process.exitCode = 1
})
