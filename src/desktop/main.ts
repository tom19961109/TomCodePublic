import { app, BrowserWindow, clipboard, dialog, ipcMain } from 'electron'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { realpathSync } from 'node:fs'
import { childEnvironment, codexExecutable, detectCodexExecutable, profileHome } from '../profile'
import { CodexService } from './codex-service'
import { startCommandBridge } from './command-bridge'
import type { ApprovalMode, QuotaWindow, TurnSettings } from './contracts'
import { createGitWorktree, gitWorktreeRoot, inspectGit } from './git-worktrees'
import { IndexStore } from './index-store'
import { WorkRulesStore } from './work-rules'
import { localApprovalMode, localCommand } from './local-command'
import { PhoneShare } from './phone-share'

const renderer = join(__dirname, 'renderer', 'index.html')
const rendererUrl = pathToFileURL(renderer).href
let window: BrowserWindow
let stopping = false

function text(value: unknown, length = 128) {
  if (typeof value !== 'string' || !value.trim() || value.length > length) throw new Error('參數格式不符。')
  return value
}

function approvalMode(value: unknown): ApprovalMode {
  if (value !== 'ask' && value !== 'auto' && value !== 'full') throw new Error('請選擇有效的核准模式。')
  return value
}

function turnSettings(value: unknown): TurnSettings | undefined {
  if (value == null) return
  if (typeof value !== 'object' || !('model' in value) || !('effort' in value) || !('speed' in value)) {
    throw new Error('模型設定格式不符。')
  }
  return { model: text(value.model), effort: text(value.effort), speed: text(value.speed) }
}

app.setName('TomCode')
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!window || window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    window.focus()
  })
  void app.whenReady().then(start).catch((error: unknown) => {
    dialog.showErrorBox('TomCode 無法開啟', error instanceof Error ? error.message : '請重試。')
    app.quit()
  })
}

async function start() {
  const base = process.env.LOCALAPPDATA
  if (!base || process.platform !== 'win32') throw new Error('此版本需要 Windows。')
  const index = new IndexStore(join(base, 'TomCode'))
  const workRules = new WorkRulesStore(index)
  const workspace = () => index.workspace(detectCodexExecutable())
  if (!workspace().profiles.length) profileHome('personal')
  const prune = setInterval(() => index.pruneTemporary(), 60_000)
  prune.unref()
  const codex = new CodexService(index, (event) => {
    if (window && !window.isDestroyed()) window.webContents.send('tomcode:activity', event)
  }, () => workRules.get())
  const phone = new PhoneShare({
    openThread: (id) => codex.phoneActivity(id),
    send: (...params) => codex.send(...params),
    steer: (...params) => codex.steer(...params),
  }, (state) => {
    if (window && !window.isDestroyed()) window.webContents.send('tomcode:phoneState', state)
  })
  const phoneCommands = {
    start: (id: string, address: string) => phone.start(index.thread(id), address),
    status: () => phone.status(),
    stop: () => phone.stop(),
    decide: (requestId: string, approve: boolean) => phone.decide(requestId, approve),
  }
  let closeCommandBridge: (() => void) | undefined
  if (!process.argv.includes('--disable-command-bridge')) {
    try {
      closeCommandBridge = await startCommandBridge(join(base, 'TomCode'), async (command) => {
        if (stopping) throw new Error('TomCode 正在關閉。')
        return localCommand(command, workspace, codex, phoneCommands, workRules)
      })
    } catch {
      console.warn('TomCode 本機指令接口未啟動。')
    }
  }

  window = new BrowserWindow({
    width: 1320, height: 860, minWidth: 360, minHeight: 520, title: 'TomCode',
    backgroundColor: '#11151c', autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false,
    },
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))

  function register(name: string, handler: (...args: unknown[]) => unknown) {
    ipcMain.handle('tomcode:' + name, async (event, ...args: unknown[]) => {
      if (event.sender !== window.webContents || event.senderFrame?.url !== rendererUrl ||
          event.senderFrame !== window.webContents.mainFrame) throw new Error('無法驗證視窗來源。')
      return handler(...args)
    })
  }

  register('workspace', workspace)
  register('rulesGet', () => workRules.get())
  register('rulesUpdate', (revision, groups) => workRules.update(revision, groups))
  register('phoneStatus', phoneCommands.status)
  register('phoneStart', (id, address) => phoneCommands.start(text(id), text(address, 15)))
  register('phoneStop', phoneCommands.stop)
  register('phoneDecide', (request, approve) => {
    if (typeof approve !== 'boolean') throw new Error('配對參數不符。')
    return phoneCommands.decide(text(request), approve)
  })
  register('setTurnApprovalMode', (id, turn, mode) =>
    codex.setTurnApprovalMode(text(id), text(turn), localApprovalMode(mode)))
  register('copyText', (message) => {
    if (typeof message !== 'string') throw new Error('複製內容格式不符。')
    clipboard.writeText(message)
  })
  register('readSession', () => index.setting('rendererSession'))
  register('saveSession', (session) => {
    if (typeof session !== 'string') throw new Error('工作階段資料格式不符。')
    index.saveSetting('rendererSession', session)
  })
  register('account', (id) => codex.account(text(id, 40)))
  function knownProfile(id: unknown) {
    const profile = text(id, 40)
    if (!workspace().profiles.some((item) => item.id === profile)) throw new Error('找不到帳號設定檔。')
    return profile
  }
  register('quota', async (id) => {
    const profile = knownProfile(id)
    const key = 'quota:' + profile
    let windows: QuotaWindow[]
    try {
      windows = await codex.quota(profile)
    } catch {
      return { snapshot: index.temporary<QuotaWindow[]>(key), offline: true }
    }
    return { snapshot: index.saveTemporary(key, windows), offline: false }
  })
  register('setApprovalMode', (id, mode) => {
    index.saveSetting('approvalMode:' + knownProfile(id), approvalMode(mode))
  })
  register('models', (id) => codex.models(knownProfile(id)))
  register('login', (id) => codex.login(text(id, 40)))
  register('cancelLogin', (id) => codex.cancelLogin(text(id, 40)))
  register('newProfile', (id) => { profileHome(text(id, 40)); return workspace() })
  register('renameProfile', (id, name) => {
    const profileId = knownProfile(id)
    index.saveSetting('profileName:' + profileId, text(name, 60).trim())
    return workspace()
  })
  register('chooseExecutable', async () => {
    if (codex.busy) throw new Error('請先停止目前任務。')
    const chosen = await dialog.showOpenDialog(window, { title: '選擇官方 codex.exe', properties: ['openFile'], filters: [{ name: 'Windows 執行檔', extensions: ['exe'] }] })
    if (!chosen.canceled && chosen.filePaths[0]) {
      const path = realpathSync(chosen.filePaths[0])
      if (!path.toLowerCase().endsWith('\\codex.exe')) throw new Error('請選擇官方 codex.exe。')
      codexExecutable(childEnvironment(profileHome(workspace().profiles[0].id)), path)
      await codex.close()
      index.saveSetting('executable', path)
    }
    return workspace()
  })
  register('chooseProject', async () => {
    const chosen = await dialog.showOpenDialog(window, { title: '選擇專案資料夾', properties: ['openDirectory'] })
    if (!chosen.canceled && chosen.filePaths[0]) index.addProject(realpathSync(chosen.filePaths[0]))
    return workspace()
  })
  register('gitWorkspace', (id) => inspectGit(index.project(text(id)).path))
  register('createWorktree', async (id, name, base) => {
    const source = index.project(text(id)).path
    const slug = text(name, 40)
    const reference = text(base, 512)
    const root = await gitWorktreeRoot(source)
    if (!root) throw new Error('這個專案沒有可用的 Git 儲存庫。')
    const chosen = await dialog.showOpenDialog(window, {
      title: '選擇放置 Git 工作樹的父資料夾', properties: ['openDirectory'], defaultPath: dirname(root),
    })
    if (chosen.canceled || !chosen.filePaths[0]) return null
    const path = await createGitWorktree(source, chosen.filePaths[0], slug, reference)
    index.addProject(path)
    const updated = workspace()
    const project = updated.projects.find(item => item.path.toLowerCase() === path.toLowerCase())
    if (!project) throw new Error('工作樹已建立，請使用加入專案選擇其資料夾。')
    return { workspace: updated, projectId: project.id }
  })
  register('newThread', (profile, project) => codex.newThread(text(profile, 40), text(project)))
  register('openThread', (id) => codex.openThread(text(id)))
  register('continueThread', (id, profile) => codex.continueThread(text(id), knownProfile(profile)))
  register('send', async (id, prompt, mode, continuous = false, settings) => {
    const threadId = text(id)
    const message = text(prompt, 16000)
    const selectedMode = approvalMode(mode)
    const selectedSettings = turnSettings(settings)
    if (typeof continuous !== 'boolean') throw new Error('工作模式格式不符。')
    if (selectedMode === 'full') {
      const thread = index.thread(threadId)
      const project = index.project(thread.projectId)
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning',
        message: continuous ? '以完全存取權開始持續工作？' : '以完全存取權執行這個任務？',
        detail: `工作目錄 ${project.path}\nCodex 可存取 Windows 使用者有權限讀寫的檔案，也可使用網路。${continuous ? '這項授權涵蓋持續工作的每一輪，按停止即可結束。' : '執行時不會逐次要求核准。'}`,
        buttons: ['取消', '以完全存取權執行'], cancelId: 0, defaultId: 0,
      })
      if (response !== 1) return false
    }
    await codex.send(threadId, message, selectedMode, continuous, selectedSettings)
    return true
  })
  register('steer', async (id, turn, prompt) => {
    if (await codex.steer(text(id), text(turn), text(prompt, 16000)) === false) {
      throw new Error('任務已結束，指引仍保留在輸入框。')
    }
  })
  register('stop', (id) => codex.stop(text(id)))
  register('review', (id, approval, accept) => {
    if (typeof accept !== 'boolean') throw new Error('授權格式不符。')
    return codex.review(text(id), text(approval), accept)
  })

  window.on('close', (event) => {
    if (stopping) return
    event.preventDefault()
    void (async () => {
      if (codex.busy) {
        const { response } = await dialog.showMessageBox(window, {
          type: 'warning', message: '仍有任務執行中', detail: '離開 TomCode 會關閉 Codex App Server。',
          buttons: ['取消', '停止並離開'], cancelId: 0, defaultId: 0,
        })
        if (response === 0) return
      }
      stopping = true
      phone.stop()
      closeCommandBridge?.()
      await codex.close()
      window.destroy()
    })()
  })
  await window.loadFile(renderer)
}
app.on('window-all-closed', () => app.quit())
