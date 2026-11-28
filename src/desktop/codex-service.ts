import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { shell } from 'electron'
import { childEnvironment, codexExecutable, profileHome } from '../profile'
import { identifier, object, RpcClient, RpcResponseError, RpcTimeoutError } from '../rpc-client'
import { canContinue, workspacesOverlap, type Activity, type ActivityEvent, type ApprovalMode, type Conversation, type Message, type ModelChoice, type TurnSettings, type WorkRulesState } from './contracts'
import { gitWorktreeRoot } from './git-worktrees'
import { quotaExceeded, quotaFallbackMs, quotaRetryAt, quotaWindows } from './quota'
import { IndexStore } from './index-store'
import { PhoneShareEndedError, WorkBusyError } from './phone-share'
import { buildWorkRulesContext } from './work-rules'
import version from '../../version.json'

interface Connection { rpc: RpcClient; seen: Set<string> }
interface ContinuousWork { timer?: NodeJS.Timeout; stopping?: boolean }
type WorkTarget = { turnId: string } | { workId: string }

interface Run {
  id: string
  profile: string
  cwd: string
  directory: string
  mode: ApprovalMode
  settings?: TurnSettings
  turnId?: string
  requested?: boolean
  interrupting?: Promise<unknown>
  quotaHit?: boolean
  continuous?: ContinuousWork
  changingReviewer?: boolean
}
interface PendingReview { threadId: string; resolve(value: boolean): void }

const nextWork = '根據這個對話的目標、最近的進度和目前專案狀態，規劃最有價值且可在這一輪完成的下一步。執行該步驟並驗證結果，記下進度和接下來的工作。請在原專案的開發範圍內進行。'
const resumeWork = '額度已可重試。先查閱本對話和目前工作樹，確認上一輪已完成哪些變更，再繼續尚未完成的工作並驗證結果。'

const emptyActivity = (): Activity => ({ status: 'idle', messages: [] })
const short = (value: unknown, limit: number) => typeof value === 'string' ? value.slice(0, limit) : ''
const reviewStatus: Record<string, string> = {
  inProgress: '審查中', approved: '已核准', denied: '已拒絕', timedOut: '審查逾時', aborted: '審查已停止',
}

function endedStatus(status: unknown): 'completed' | 'interrupted' | 'failed' {
  return status === 'completed' || status === 'interrupted' ? status : 'failed'
}

export class CodexService {
  private connections = new Map<string, Promise<Connection>>()
  private activities = new Map<string, Activity>()
  private runs = new Map<string, Run>()
  private reviews = new Map<string, PendingReview>()
  private continuing = new Map<string, string>()
  private loginRequest?: { profile: string; id?: string }

  constructor(
    private readonly index: IndexStore,
    private readonly publish: (event: ActivityEvent) => void,
    private readonly workRules?: () => WorkRulesState,
  ) {}

  private state(id: string) {
    const activity = this.activities.get(id) ?? emptyActivity()
    this.activities.set(id, activity)
    return activity
  }

  private notify(id: string, registeredThread?: Conversation) {
    this.publish({ threadId: id, activity: this.state(id), ...(registeredThread && { registeredThread }) })
  }

  private connect(profile: string) {
    const existing = this.connections.get(profile)
    if (existing) return existing
    const connection = this.open(profile)
    this.connections.set(profile, connection)
    void connection.catch(() => this.connections.delete(profile))
    return connection
  }

  private async open(profile: string) {
    const home = profileHome(profile)
    const env = childEnvironment(home)
    const executable = codexExecutable(env, this.index.setting('executable'))
    const child = spawn(executable, ['app-server', '--stdio', '-c', 'cli_auth_credentials_store="file"'], {
      cwd: home, env, stdio: 'pipe', windowsHide: true,
    })
    const rpc = new RpcClient(child,
      (method, value) => this.event(profile, method, value),
      (method, value) => this.requestReview(profile, method, value),
    )
    void rpc.waitForExit().catch(() => {
      this.connections.delete(profile)
      if (this.loginRequest?.profile === profile) this.loginRequest = undefined
      for (const [id, run] of this.runs) {
        if (run.profile === profile) this.finish(id, 'disconnected', 'Codex App Server 已中斷。請重新連線。')
      }
    })
    try {
      const init = object(await rpc.request('initialize', {
        clientInfo: { name: 'tomcode', title: 'TomCode by TomForge', version: version.version }, capabilities: { experimentalApi: true, requestAttestation: false },
      }))
      if (realpathSync(identifier(init.codexHome)).toLowerCase() !== home.toLowerCase()) throw new Error('設定檔目錄不符。')
      rpc.initialized()
      return { rpc, seen: new Set<string>() }
    } catch (error) {
      await rpc.close()
      throw error
    }
  }

  async account(profile: string) {
    const { rpc } = await this.connect(profile)
    const reply = object(await rpc.request('account/read', { refreshToken: false }))
    if (reply.account === null) return { signedIn: false, label: '尚未登入', plan: '' }
    const account = object(reply.account)
    return { signedIn: true, label: short(account.email, 200) || short(account.type, 60), plan: short(account.planType, 60) }
  }

  async models(profile: string): Promise<ModelChoice[]> {
    const { rpc } = await this.connect(profile)
    const models: ModelChoice[] = []
    let cursor: string | null = null
    do {
      const page = object(await rpc.request('model/list', { cursor }))
      if (!Array.isArray(page.data)) throw new Error('無法讀取模型清單。')
      for (const value of page.data) {
        const model = object(value)
        if (model.hidden) continue
        models.push({
          id: identifier(model.model), name: identifier(model.displayName), default: model.isDefault === true,
          defaultEffort: identifier(model.defaultReasoningEffort),
          efforts: (Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : [])
            .map(option => identifier(object(option).reasoningEffort)),
          speeds: (Array.isArray(model.serviceTiers) ? model.serviceTiers : [])
            .map(option => ({ id: identifier(object(option).id), name: identifier(object(option).name) })),
        })
      }
      cursor = typeof page.nextCursor === 'string' ? page.nextCursor : null
    } while (cursor)
    return models
  }

  async quota(profile: string) {
    const { rpc } = await this.connect(profile)
    return quotaWindows(await rpc.request('account/rateLimits/read', {}))
  }

  async login(profile: string) {
    if (this.loginRequest) throw new Error('請完成或取消目前的官方登入。')
    const request = { profile, id: undefined as string | undefined }
    this.loginRequest = request
    try {
      const { rpc } = await this.connect(profile)
      const response = object(await rpc.request('account/login/start', { type: 'chatgpt' }))
      request.id = identifier(response.loginId)
      const url = new URL(identifier(response.authUrl))
      if (url.origin !== 'https://auth.openai.com' || url.username || url.password) {
        throw new Error('Codex 傳回無法辨識的官方登入網址。')
      }
      await shell.openExternal(url.href)
    } catch (error) {
      if (request.id) await this.cancelLogin(profile).catch(() => {})
      if (this.loginRequest === request) this.loginRequest = undefined
      throw error
    }
  }

  async cancelLogin(profile: string) {
    const request = this.loginRequest
    if (!request || request.profile !== profile) return
    if (!request.id) throw new Error('登入正在啟動，請稍候。')
    const { rpc } = await this.connect(profile)
    await rpc.request('account/login/cancel', { loginId: request.id })
    if (this.loginRequest === request) this.loginRequest = undefined
  }

  async newThread(profile: string, projectId: string) {
    const project = this.index.project(projectId)
    const connection = await this.connect(profile)
    const id = await this.startThread(connection, realpathSync(project.path))
    const thread = { id, profileId: profile, projectId, title: '新對話', updatedAt: 0 }
    this.index.addThread(thread)
    connection.seen.add(id)
    this.notify(id, thread)
    return thread
  }

  private async startThread(connection: Connection, cwd: string) {
    const reply = object(await connection.rpc.request('thread/start', {
      cwd, approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'workspace-write',
    }))
    return identifier(object(reply.thread).id)
  }

  async openThread(id: string) {
    const thread = this.index.thread(id)
    if (this.activities.has(id)) return this.state(id)
    const connection = await this.connect(thread.profileId)
    const result = object(await connection.rpc.request('thread/resume', { threadId: id, excludeTurns: false }))
    connection.seen.add(id)
    const history = await this.readHistory(connection, object(result.thread))
    if (!this.activities.has(id)) {
      const messages = [...this.index.carriedMessages(id), ...history.messages]
      this.activities.set(id, { ...history, messages })
    }
    return this.state(id)
  }

  async continueThread(id: string, profile: string, handoff?: string) {
    const source = this.index.thread(id)
    if (source.profileId === profile) throw new Error('請選擇另一個帳號接續。')
    if (!canContinue(source)) throw new Error('可接續最近 3 天有訊息的對話。')
    if (handoff !== undefined && (!handoff.trim() || handoff.length > 16000)) throw new Error('請輸入 1 至 16,000 字的交接摘要。')
    const cwd = realpathSync(this.index.project(source.projectId).path)
    const workspaceRoot = await gitWorktreeRoot(cwd) ?? cwd
    if (this.runs.has(id) || this.continuing.has(id)) throw new Error('請先結束原對話目前的任務。')
    this.requireWorkspaceIdle(workspaceRoot)
    this.continuing.set(id, workspaceRoot)
    try {
      if (!(await this.account(profile)).signedIn) throw new Error('請先登入要接續對話的帳號。')
      const origin = await this.connect(source.profileId)
      const destination = await this.connect(profile)
      const original = object(object(await origin.rpc.request('thread/read', { threadId: id, includeTurns: handoff === undefined })).thread)
      if (object(original.status).type === 'active') throw new Error('請先結束原對話目前的任務。')
      const messages: Message[] = handoff === undefined
        ? [...this.index.carriedMessages(id), ...(await this.readHistory(origin, original)).messages].filter(item => item.text.trim())
        : [{ id: randomUUID(), role: 'user', text: handoff }]
      if (!messages.length) throw new Error('這個對話還沒有可接續的訊息。')
      const nextId = await this.startThread(destination, cwd)
      await destination.rpc.request('thread/inject_items', {
        threadId: nextId,
        items: messages.map(({ role, text }) => ({
          type: 'message', role,
          content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }],
          ...(role === 'assistant' && { phase: 'final_answer' }),
        })),
      })
      const thread = { ...source, id: nextId, profileId: profile, updatedAt: handoff === undefined ? source.updatedAt : Date.now() }
      const activity: Activity = { status: 'idle', messages }
      this.index.addThread(thread, messages)
      destination.seen.add(thread.id)
      this.activities.set(thread.id, activity)
      this.notify(thread.id, thread)
      return { thread, activity }
    } finally {
      this.continuing.delete(id)
    }
  }

  private async readHistory(connection: Connection, remote: Record<string, unknown>): Promise<Activity> {
    const id = identifier(remote.id)
    const turns: unknown[] = Array.isArray(remote.turns) ? [...remote.turns] : []
    if (remote.historyMode === 'paginated' && turns.length === 0) {
      let cursor: string | null = null
      do {
        const page = object(await connection.rpc.request('thread/turns/list', { threadId: id, cursor, sortDirection: 'asc', itemsView: 'full' }))
        if (Array.isArray(page.data)) turns.push(...page.data)
        cursor = typeof page.nextCursor === 'string' ? page.nextCursor : null
      } while (cursor)
    }
    const messages: Message[] = []
    let lastTurn: Record<string, unknown> | undefined
    for (const turn of turns) {
      lastTurn = object(turn)
      const items = lastTurn.items
      if (!Array.isArray(items)) continue
      for (const value of items) {
        const item = object(value)
        if (item.type === 'agentMessage') messages.push({ id: identifier(item.id), role: 'assistant', text: short(item.text, 100000) })
        if (item.type === 'userMessage' && Array.isArray(item.content)) {
          const text = item.content.filter((part) => object(part).type === 'text').map((part) => short(object(part).text, 16000)).join('\n')
          messages.push({ id: identifier(item.id), role: 'user', text })
        }
      }
    }
    const status = lastTurn?.status === 'inProgress' ? 'disconnected' : lastTurn ? endedStatus(lastTurn.status) : 'idle'
    const error = status === 'disconnected' ? '上次任務未確認完成。已載入可恢復的對話紀錄。'
      : status === 'failed' ? short(object(lastTurn?.error ?? {}).message, 500) || '上次任務未能完成。' : undefined
    return { status, messages, error }
  }

  private requireWorkspaceIdle(root: string) {
    if ([...this.runs.values()].some(run => workspacesOverlap(run.cwd, root)) ||
        [...this.continuing.values()].some(cwd => workspacesOverlap(cwd, root))) {
      throw new WorkBusyError('此工作目錄或與它重疊的目錄已有執行中任務或交接。')
    }
  }

  async send(id: string, prompt: string, mode: ApprovalMode, continuous = false, settings?: TurnSettings, authorize?: () => boolean) {
    const thread = this.index.thread(id)
    if (!prompt.trim() || prompt.length > 16000) throw new Error('請輸入 1 至 16,000 字。')
    const cwd = realpathSync(this.index.project(thread.projectId).path)
    const workspaceRoot = await gitWorktreeRoot(cwd) ?? cwd
    if (authorize && !authorize()) throw new PhoneShareEndedError()
    if (this.runs.has(id) || this.continuing.has(id)) throw new WorkBusyError('此對話已有執行中任務或交接。')
    this.requireWorkspaceIdle(workspaceRoot)
    const run: Run = {
      id: randomUUID(), profile: thread.profileId, cwd: workspaceRoot, directory: cwd, mode, settings,
      ...(continuous ? { continuous: {} } : {}),
    }
    this.runs.set(id, run)
    const activity = this.state(id)
    activity.workId = run.id
    activity.workspaceRoot = workspaceRoot
    activity.continuous = continuous
    await this.startTurn(id, run, prompt, authorize)
    if (this.runs.get(id) !== run && !run.turnId) return
    try { this.index.touch(thread, prompt) }
    catch {
      activity.error = '任務已送出，暫時無法更新本機對話索引。'
      this.notify(id)
    }
  }

  private async startTurn(id: string, run: Run, prompt: string, authorize?: () => boolean) {
    const activity = this.state(id)
    activity.status = 'running'
    activity.mode = run.mode
    activity.error = undefined
    activity.resumesAt = undefined
    run.quotaHit = false
    this.notify(id)
    let starting: Connection | undefined
    try {
      const connection = await this.connect(run.profile)
      if (!connection.seen.has(id)) {
        await connection.rpc.request('thread/resume', { threadId: id, excludeTurns: true })
        connection.seen.add(id)
      }
      if (this.runs.get(id) !== run) return
      if (authorize && !authorize()) {
        this.finish(id, 'interrupted')
        throw new PhoneShareEndedError()
      }
      activity.messages.push({ id: randomUUID(), role: 'user', text: prompt })
      this.notify(id)
      const full = run.mode === 'full'
      starting = connection
      run.requested = true
      const reply = object(await connection.rpc.request('turn/start', {
        ...(run.settings && { model: run.settings.model, effort: run.settings.effort, serviceTierForTurn: run.settings.speed }),
        threadId: id, cwd: run.directory, input: [{ type: 'text', text: prompt, text_elements: [] }],
        ...(this.workRules && { additionalContext: buildWorkRulesContext(this.workRules()) }),
        approvalPolicy: full ? 'never' : 'on-request',
        approvalsReviewer: run.mode === 'auto' ? 'auto_review' : 'user',
        sandboxPolicy: full ? { type: 'dangerFullAccess' } : { type: 'workspaceWrite', networkAccess: false },
      }))
      if (this.runs.get(id) !== run || !run.requested) return
      if (!run.turnId) this.setTurn(id, run, identifier(object(reply.turn).id))
      if (run.continuous?.stopping) await this.interrupt(id, run, connection)
    } catch (error) {
      if (error instanceof PhoneShareEndedError) throw error
      if (this.runs.get(id) !== run || run.turnId) {
        if (run.continuous?.stopping && this.runs.get(id) === run) throw error
        return
      }
      if (starting && error instanceof RpcTimeoutError) await starting.rpc.close()
      if (this.runs.get(id) !== run) return
      if (run.continuous?.stopping) {
        this.finish(id, 'interrupted')
      } else if (run.continuous && error instanceof RpcResponseError && quotaExceeded(error.payload)) {
        this.waitForQuota(id, run, prompt)
      } else {
        this.finish(id, 'failed', '未能開始任務。請核對專案及帳號，再查看 Codex 連線狀態。')
        throw error
      }
    }
  }

  private waitForQuota(id: string, run: Run, prompt: string) {
    const fallback = Date.now() + quotaFallbackMs
    this.schedule(id, run, prompt, fallback)
    const timer = run.continuous?.timer
    void this.quota(run.profile).then(windows => {
      if (this.runs.get(id) !== run || run.continuous?.timer !== timer) return
      const now = Date.now()
      const retryAt = quotaRetryAt(windows, now, quotaFallbackMs)
      if (retryAt) this.schedule(id, run, prompt, retryAt)
    }).catch(() => {})
  }

  private schedule(id: string, run: Run, prompt: string, quotaAt?: number) {
    const continuous = run.continuous!
    clearTimeout(continuous.timer)
    this.clearReview(id)
    run.requested = false
    run.turnId = undefined
    const activity = this.state(id)
    activity.turnId = undefined
    activity.status = quotaAt === undefined ? 'running' : 'quota'
    activity.resumesAt = quotaAt
    activity.error = undefined
    const timer = setTimeout(() => {
      void (async () => {
        if (quotaAt !== undefined) {
          const windows = await this.quota(run.profile).catch(() => [])
          if (this.runs.get(id) !== run || continuous.timer !== timer) return
          const retryAt = quotaRetryAt(windows, Date.now())
          if (retryAt) {
            this.schedule(id, run, prompt, retryAt)
            return
          }
        }
        if (this.runs.get(id) !== run || continuous.timer !== timer) return
        continuous.timer = undefined
        await this.startTurn(id, run, prompt)
      })().catch(() => {
        if (this.runs.get(id) === run) {
          if (run.turnId) {
            activity.error = '未能確認停止。請再按一次停止。'
            this.notify(id)
          } else this.finish(id, 'failed', '未能開始下一輪持續工作。')
        }
      })
    }, quotaAt === undefined ? 1000 : Math.max(1000, quotaAt - Date.now()))
    continuous.timer = timer
    this.notify(id)
  }

  async phoneActivity(id: string) {
    const activity = await this.openThread(id)
    const run = this.runs.get(id)
    return run && run.turnId === activity.turnId && !run.changingReviewer &&
      !run.interrupting && !run.continuous?.stopping ? activity : { ...activity, turnId: undefined }
  }

  async steer(id: string, turnId: string, prompt: string, requiredMode?: ApprovalMode, authorize?: () => boolean) {
    const run = this.runs.get(id)
    if (!run || run.turnId !== turnId) return false
    if (!prompt.trim() || prompt.length > 16000) throw new Error('請輸入 1 至 16,000 字。')
    const { rpc } = await this.connect(run.profile)
    if (this.runs.get(id) !== run || run.turnId !== turnId) return false
    if (authorize && !authorize()) throw new PhoneShareEndedError()
    if (requiredMode && (run.changingReviewer || run.interrupting || run.continuous?.stopping ||
        this.state(id).status !== 'running' || this.state(id).mode !== requiredMode)) return false
    try {
      await rpc.request('turn/steer', {
        threadId: id, expectedTurnId: turnId, input: [{ type: 'text', text: prompt, text_elements: [] }],
      })
    } catch (error) {
      if (this.runs.get(id) !== run || run.turnId !== turnId) return false
      if (error instanceof RpcResponseError && error.payload && typeof error.payload === 'object' &&
          'message' in error.payload && typeof error.payload.message === 'string' &&
          /expected active turn id|no active turn/i.test(error.payload.message)) return false
      throw error
    }
    this.state(id).messages.push({ id: randomUUID(), role: 'user', text: prompt })
    this.notify(id)
  }

  async setTurnApprovalMode(id: string, turnId: string, mode: 'ask' | 'auto') {
    const run = this.runs.get(id)
    if (!run || run.turnId !== turnId) return false
    if (run.mode === 'full') throw new Error('完全存取權須在新任務開始時選擇。')
    if (run.changingReviewer) throw new Error('正在變更本輪核准方式。')
    run.changingReviewer = true
    try {
      const { rpc } = await this.connect(run.profile)
      if (this.runs.get(id) !== run || run.turnId !== turnId) return false
      const result = object(await rpc.request('turn/settings/update', {
        threadId: id, turnId, approvalsReviewer: mode === 'auto' ? 'auto_review' : 'user',
      }))
      if (this.runs.get(id) !== run || run.turnId !== turnId || result.status === 'targetUnavailable') return false
      if (result.status !== 'applied') throw new Error('Codex 未確認核准模式已變更。')
      this.state(id).mode = mode
      this.notify(id)
      return true
    } finally {
      run.changingReviewer = false
    }
  }

  setContinuous(id: string, target: WorkTarget, enabled: boolean) {
    const run = this.runs.get(id)
    if (!run || !this.matchesTarget(run, target)) return false
    if (run.continuous?.stopping) throw new Error('任務正在停止。')
    if (enabled) {
      run.continuous ??= {}
    } else if (run.continuous) {
      const scheduled = run.continuous.timer
      clearTimeout(scheduled)
      run.continuous = undefined
      if (scheduled) {
        this.finish(id, this.state(id).status === 'quota' ? 'interrupted' : 'completed')
        return true
      }
    }
    this.state(id).continuous = enabled
    this.notify(id)
    return true
  }

  private matchesTarget(run: Run, target: WorkTarget) {
    return 'turnId' in target ? run.turnId === target.turnId : run.id === target.workId && !run.turnId
  }

  private setTurn(id: string, run: Run, turnId: string) {
    run.turnId = turnId
    this.state(id).turnId = turnId
    this.notify(id)
  }

  async stop(id: string, target?: WorkTarget) {
    const run = this.runs.get(id)
    if (target && (!run || !this.matchesTarget(run, target))) return false
    if (!run) throw new Error('任務已結束。')
    const turnId = run.turnId
    if (run.continuous) {
      run.continuous.stopping = true
      if (!run.requested) {
        this.finish(id, 'interrupted')
        return
      }
    }
    if (!run.turnId) {
      if (!run.continuous) throw new Error('任務尚未開始。')
      return
    }
    const connection = await this.connect(run.profile)
    if (this.runs.get(id) !== run || run.turnId !== turnId) return false
    await this.interrupt(id, run, connection)
  }

  private async interrupt(id: string, run: Run, connection: Connection) {
    if (this.runs.get(id) !== run || !run.turnId) return
    run.interrupting ??= connection.rpc.request('turn/interrupt', { threadId: id, turnId: run.turnId }).finally(() => {
      run.interrupting = undefined
    })
    await run.interrupting
    if (this.runs.get(id) === run) this.clearReview(id)
  }

  private event(profile: string, method: string, value: unknown) {
    if (!['account/login/completed','error','turn/started','turn/completed','item/agentMessage/delta','item/started','item/completed',
      'item/autoApprovalReview/started','item/autoApprovalReview/completed'].includes(method)) return
    const event = object(value)
    if (method === 'account/login/completed') {
      if (this.loginRequest?.profile === profile && this.loginRequest.id === event.loginId) this.loginRequest = undefined
      return
    }
    if (typeof event.threadId !== 'string') return
    const id = event.threadId
    const run = this.runs.get(id)
    if (!run?.requested || run.profile !== profile) return
    if (method === 'turn/started') {
      if (!run.turnId) this.setTurn(id, run, identifier(object(event.turn).id))
      return
    }
    const turn = method === 'turn/completed' ? object(event.turn) : null
    const eventTurn = turn?.id ?? event.turnId
    if (run.turnId && eventTurn !== run.turnId) return
    const activity = this.state(id)
    if (method === 'error') {
      if (event.willRetry === false && quotaExceeded(event.error)) run.quotaHit = true
      return
    }
    if (turn) {
      try { this.index.markUpdated(id) }
      catch { /* App Server retains the history even if the local index is temporarily unavailable. */ }
      const status = endedStatus(turn.status)
      const error = status === 'failed' ? short(object(turn.error ?? {}).message, 500) || 'Codex 回報任務失敗。' : undefined
      if (run.continuous && !run.continuous.stopping) {
        if (status === 'completed') {
          this.schedule(id, run, nextWork)
          return
        }
        if (status === 'failed' && (run.quotaHit || quotaExceeded(turn.error))) {
          this.waitForQuota(id, run, resumeWork)
          return
        }
      }
      this.finish(id, run.continuous?.stopping ? 'interrupted' : status, run.continuous?.stopping ? undefined : error)
    } else if (method === 'item/agentMessage/delta') {
      const key = identifier(event.itemId)
      const message = activity.messages.find((candidate) => candidate.id === key)
      if (message) message.text += short(event.delta, 100000)
      else activity.messages.push({ id: key, role: 'assistant', text: short(event.delta, 100000) })
      this.notify(id)
    } else if (method.startsWith('item/autoApprovalReview/')) {
      const review = object(event.review)
      const status = typeof review.status === 'string' && Object.hasOwn(reviewStatus, review.status) ? reviewStatus[review.status] : ''
      if (!status) return
      const reason = short(review.rationale, 500)
      this.updateTool(id, `review/${identifier(event.reviewId)}`, `代我核准 · ${status}${reason ? `\n${reason}` : ''}`)
    } else {
      const item = object(event.item)
      if (!['commandExecution','fileChange'].includes(String(item.type))) return
      const label = item.type === 'fileChange' ? '檔案變更' : '終端指令'
      const command = short(item.command, 400)
      const status = method === 'item/completed' ? '已結束' : '執行中'
      this.updateTool(id, identifier(item.id), [label, status, command].filter(Boolean).join(' · '))
    }
  }

  private updateTool(id: string, key: string, text: string) {
    const activity = this.state(id)
    const message = activity.messages.find((candidate) => candidate.id === key)
    if (message) message.text = text
    else activity.messages.push({ id: key, role: 'tool', text })
    this.notify(id)
  }

  private requestReview(profile: string, method: string, value: unknown): Promise<boolean> {
    if (method !== 'item/commandExecution/requestApproval') return Promise.resolve(false)
    const params = object(value)
    const id = identifier(params.threadId)
    const run = this.runs.get(id)
    if (!run?.turnId || run.profile !== profile || run.turnId !== params.turnId || this.state(id).approval ||
        (params.kind != null && params.kind !== 'command')) {
      return Promise.resolve(false)
    }
    const cwd = short(params.cwd, 1024)
    let title = '核准終端指令'
    let detail = short(params.command, 4000)
    if (params.networkApprovalContext != null) {
      const network = object(params.networkApprovalContext)
      const host = short(network.host, 512)
      const protocol = short(network.protocol, 16)
      if (!host || host !== network.host || !['http', 'https', 'socks5Tcp', 'socks5Udp'].includes(protocol)) return Promise.resolve(false)
      title = '核准網路存取'
      detail = `${protocol} · ${host}`
    } else if (!detail || detail !== params.command || !cwd || cwd !== params.cwd) {
      return Promise.resolve(false)
    }
    const activity = this.state(id)
    const approval = { id: randomUUID(), title, detail, cwd, reason: short(params.reason, 500) }
    activity.status = 'approval'
    activity.approval = approval
    return new Promise((resolve) => {
      this.reviews.set(approval.id, { threadId: id, resolve })
      this.notify(id)
    })
  }

  review(threadId: string, approvalId: string, accept: boolean) {
    const pending = this.reviews.get(approvalId)
    if (!pending || pending.threadId !== threadId) throw new Error('此授權已結束。')
    this.reviews.delete(approvalId)
    const activity = this.state(threadId)
    activity.approval = undefined
    activity.status = 'running'
    pending.resolve(accept)
    this.notify(threadId)
  }

  private clearReview(id: string) {
    const approval = this.state(id).approval
    if (approval) this.review(id, approval.id, false)
  }

  private finish(id: string, status: Activity['status'], error?: string) {
    this.clearReview(id)
    clearTimeout(this.runs.get(id)?.continuous?.timer)
    this.runs.delete(id)
    const activity = this.state(id)
    activity.status = status
    activity.turnId = undefined
    activity.workId = undefined
    activity.mode = undefined
    activity.workspaceRoot = undefined
    activity.continuous = undefined
    activity.resumesAt = undefined
    activity.error = error
    this.notify(id)
  }

  get busy() { return this.runs.size > 0 || this.continuing.size > 0 || Boolean(this.loginRequest) }

  async close() {
    for (const id of this.runs.keys()) this.finish(id, 'interrupted')
    await Promise.allSettled([...this.connections.values()].map(async (connection) => (await connection).rpc.close()))
  }
}
