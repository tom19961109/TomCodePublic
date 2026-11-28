<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { ElDialog } from 'element-plus'
import 'element-plus/es/components/dialog/style/css'
import MarkdownIt from 'markdown-it'
import { canContinue, isActive, workspacesOverlap, type AccountQuota, type ApprovalMode, type Conversation, type GitWorkspace, type ModelChoice, type PhoneShareState, type PhoneStatus, type Profile, type Status, type TurnSettings } from '../desktop/contracts'
import { useWorkspace } from './workspace'
import WorkRules from './WorkRules.vue'

const state = useWorkspace()
const api = window.tomcode
const markdown = new MarkdownIt({ html: false, linkify: false })
const statusName: Record<Status, string> = {
  idle: '可輸入任務', running: '執行中', approval: '等待授權', completed: '已完成',
  quota: '等待額度重置', failed: '失敗', interrupted: '已中斷', disconnected: '連線中斷',
}
const modes: Record<ApprovalMode, { label: string; detail: string }> = {
  ask: { label: '要求核准', detail: 'Codex 在工作區內執行，需要額外權限時會要求核准。' },
  auto: { label: '代我核准', detail: 'Codex 的審查代理會評估需要核准的操作。' },
  full: { label: '完全存取權', detail: 'Codex 可使用網路及目前 Windows 使用者可存取的檔案。' },
}
const quota = ref<AccountQuota>()
const quotaLoading = ref(false)
let quotaRequest = 0
let accountRequest = 0
const now = ref(Date.now())
const dateTime = new Intl.DateTimeFormat('zh-TW', { dateStyle: 'short', timeStyle: 'short' })
const percent = new Intl.NumberFormat('zh-TW', { style: 'percent', maximumFractionDigits: 1 })
const currentQuota = computed(() => {
  const snapshot = quota.value?.snapshot
  return snapshot && snapshot.expiresAt > now.value ? snapshot : null
})
const primaryQuota = computed(() => currentQuota.value?.value.filter(limit => limit.id.startsWith('codex/')) ?? [])
const drafts = reactive<Record<string, string>>({})
let sessionReady = false
const draftKey = computed(() => state.thread ? `thread/${state.thread}` : `new/${state.profile}/${state.project}`)
const prompt = computed({
  get: () => drafts[draftKey.value] ?? '',
  set: (value: string) => {
    if (value) drafts[draftKey.value] = value
    else delete drafts[draftKey.value]
  },
})
const error = ref('')
const loading = ref(false)
const accountLoading = ref(false)
const loginProfile = ref('')
const profileDialog = ref(false)
const modelDialog = ref(false)
const phoneDialog = ref(false)
const rulesDialog = ref(false)
const phoneState = ref<PhoneStatus>({ addresses: [], share: { phase: 'off' } })
const phoneAddress = ref('')
const phoneError = ref('')
const phoneBusy = ref(false)
const approvalSwitching = ref(false)
let phoneEvents = 0
let unsubscribePhone: (() => void) | undefined
const cliDialog = ref(false)
const continuationDialog = ref(false)
const lastConversation = ref('')
const models = ref<ModelChoice[]>([])
const modelError = ref(false)
const modelsLoading = ref(false)
let modelRequest = 0
const preferences = reactive<Record<string, TurnSettings>>({})
const effortLabels: Record<string, string> = {
  none: '不使用', minimal: '最低', low: '低', medium: '中', high: '高',
  xhigh: '很高', max: '最高', ultra: '極高',
}
const effortLabel = (value: string) => effortLabels[value] ?? value
const speedLabel = (id: string, name: string) => id === 'priority' ? '快速' : name
const selectedModel = computed(() => models.value.find(item => item.id === preferences[state.profile]?.model)
  ?? models.value.find(item => item.default) ?? models.value[0])
const selectedSettings = computed<TurnSettings | undefined>(() => {
  const model = selectedModel.value
  if (!model) return
  const saved = preferences[state.profile]
  const effort = saved?.model === model.id && model.efforts.includes(saved.effort) ? saved.effort : model.defaultEffort
  const speed = saved?.model === model.id && model.speeds.some(item => item.id === saved.speed) ? saved.speed : 'default'
  return { model: model.id, effort, speed }
})
const modelId = computed({
  get: () => selectedModel.value?.id ?? '',
  set: (id: string) => {
    const model = models.value.find(item => item.id === id)
    if (model) preferences[state.profile] = { model: id, effort: model.defaultEffort, speed: 'default' }
  },
})
const effort = computed({
  get: () => selectedSettings.value?.effort ?? '',
  set: (value: string) => {
    if (selectedSettings.value) preferences[state.profile] = { ...selectedSettings.value, effort: value }
  },
})
const speed = computed({
  get: () => selectedSettings.value?.speed ?? 'default',
  set: (value: string) => {
    if (selectedSettings.value) preferences[state.profile] = { ...selectedSettings.value, speed: value }
  },
})
const modelSummary = computed(() => {
  const model = selectedModel.value
  if (!model) return '模型設定'
  const tier = model.speeds.find(item => item.id === speed.value)
  return [model.name, effortLabel(effort.value), tier && speedLabel(tier.id, tier.name)].filter(Boolean).join(' · ')
})
const profileName = ref('')
const renameDialog = ref(false)
const renameTarget = ref<Profile>()
const displayName = ref('')
const gitWorkspace = ref<GitWorkspace | null>(null)
const worktreeDialog = ref(false)
const worktreeName = ref('')
const worktreeBase = ref('HEAD')
const worktreeProject = ref('')
const contextOpen = ref(window.innerWidth > 960)
const sidebarOpen = ref(false)
const composerLimit = 16000
const continuous = ref(false)
watch(draftKey, () => { continuous.value = false })
const feed = ref<HTMLElement>()
const canReadEarlier = ref(false)
const canJumpToLatest = ref(false)
let feedObserver: ResizeObserver | undefined
const composer = ref<HTMLTextAreaElement>()
const activeThread = computed(() => state.workspace.threads.find((item) => item.id === state.thread))
const activeProject = computed(() => state.workspace.projects.find((item) => item.id === state.project))
const activeProfile = computed(() => state.workspace.profiles.find((item) => item.id === state.profile))
const activeTurn = computed(() => state.active?.turnId)
const recentConversations = computed(() => state.workspace.threads.filter(thread =>
  thread.profileId !== state.profile && thread.projectId === state.project && canContinue(thread, now.value)))
const suggestedConversation = computed(() => recentConversations.value.find(thread => thread.id === lastConversation.value)
  ?? recentConversations.value[0])
const workingThreads = computed(() => Object.entries(state.activities).filter(([, value]) => isActive(value.status)))
const workspaceBusy = computed(() => {
  const cwd = gitWorkspace.value?.root || activeProject.value?.path
  if (!cwd) return false
  return workingThreads.value.some(([id, activity]) => {
    if (activity.workspaceRoot) return workspacesOverlap(activity.workspaceRoot, cwd)
    const thread = state.workspace.threads.find(item => item.id === id)
    const project = state.workspace.projects.find(item => item.id === thread?.projectId)
    return project ? workspacesOverlap(project.path, cwd) : false
  })
})
const canSend = computed(() => Boolean(!loading.value && prompt.value.trim() && (
  activeTurn.value || (!workspaceBusy.value && state.profile && state.project && state.account?.signedIn)
)))
const activeStatus = computed(() => state.active?.status ?? 'idle')
const activeTask = computed(() => isActive(activeStatus.value))
const mode = computed(() => activeProfile.value?.approvalMode ?? 'ask')
const shownMode = computed(() => (activeTask.value && state.active?.mode) || mode.value)
const canChangeTurnMode = computed(() => Boolean(activeTurn.value &&
  (state.active?.mode === 'ask' || state.active?.mode === 'auto')))
const otherTasks = computed(() => workingThreads.value.filter(([id]) => id !== state.thread))

function taskTitle(id: string) {
  const thread = state.workspace.threads.find(item => item.id === id)
  const project = state.workspace.projects.find(item => item.id === thread?.projectId)
  return project?.name || thread?.title || '任務'
}
let unsubscribe: (() => void) | undefined
let polling: ReturnType<typeof setInterval> | undefined

function explain(failure: unknown) {
  const info = failure instanceof Error ? failure.message : '請稍候重試。'
  error.value = info.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

async function run(work: () => Promise<unknown>) {
  loading.value = true
  error.value = ''
  try { await work() } catch (failure) { explain(failure) } finally { loading.value = false }
}

async function refreshAccount(showError = true) {
  const id = state.profile
  const request = ++accountRequest
  if (!id || !state.workspace.executable) return
  accountLoading.value = true
  try {
    const account = await api.account(id)
    if (request !== accountRequest || state.profile !== id) return
    state.account = account
    if (account.signedIn) {
      void refreshQuota()
      if (!models.value.length && !modelsLoading.value) void refreshModels()
    }
    else {
      quotaRequest++
      quota.value = undefined
      quotaLoading.value = false
    }
    if (account.signedIn && loginProfile.value === id) loginProfile.value = ''
  } catch (failure) {
    if (request !== accountRequest || state.profile !== id) return
    if (showError) explain(failure)
    void refreshQuota()
  } finally {
    if (request === accountRequest) accountLoading.value = false
  }
}

async function refreshModels() {
  const profile = state.profile
  if (!profile) return
  const request = ++modelRequest
  modelsLoading.value = true
  modelError.value = false
  try {
    const result = await api.models(profile)
    if (request === modelRequest) {
      models.value = result
      modelError.value = !result.length
    }
  } catch {
    if (request === modelRequest) modelError.value = true
  } finally {
    if (request === modelRequest) modelsLoading.value = false
  }
}

async function refreshQuota() {
  const profile = state.profile
  if (!profile || quotaLoading.value) return
  const request = ++quotaRequest
  quotaLoading.value = true
  try {
    const result = await api.quota(profile)
    if (request === quotaRequest && state.profile === profile) quota.value = result
  } catch {
    if (request === quotaRequest) quota.value = { snapshot: currentQuota.value, offline: true }
  } finally {
    if (request === quotaRequest) quotaLoading.value = false
  }
}

function quotaPeriod(minutes: number | null, id: string) {
  if (minutes === 300) return '5 小時'
  if (minutes === 10080) return '每週'
  if (minutes === null) return id.endsWith('/primary') ? '主要額度' : '次要額度'
  return minutes % 60 === 0 ? `${minutes / 60} 小時` : `${minutes} 分鐘`
}

watch(() => state.profile, () => {
  quotaRequest++
  quota.value = undefined
  quotaLoading.value = false
  accountLoading.value = false
  modelRequest++
  models.value = []
  modelError.value = false
  modelsLoading.value = false
  lastConversation.value = state.thread || lastConversation.value
  state.thread = ''
  state.account = null
  if (state.workspace.executable) void refreshAccount()
})
watch(() => state.project, async (project) => {
  state.thread = ''
  gitWorkspace.value = null
  if (!project) return
  try {
    const info = await api.gitWorkspace(project)
    if (state.project === project) gitWorkspace.value = info
  } catch { /* Git is optional for non-repository projects. */ }
})
watch(() => [state.profile, state.project, state.thread, drafts, preferences], () => {
  if (!sessionReady) return
  const { profile, project, thread } = state
  void api.saveSession(JSON.stringify({ profile, project, thread, drafts, preferences })).catch(explain)
}, { deep: true })
function updateHistoryNavigation() {
  const element = feed.value
  if (!element) return
  canReadEarlier.value = element.scrollTop > 2
  canJumpToLatest.value = element.scrollHeight - element.scrollTop - element.clientHeight > 2
}

function readEarlier() {
  const element = feed.value
  if (!element) return
  element.scrollTop -= Math.max(1, Math.floor(element.clientHeight * 0.85))
  updateHistoryNavigation()
}

function jumpToLatest() {
  const element = feed.value
  if (!element) return
  element.scrollTop = element.scrollHeight
  updateHistoryNavigation()
  // The navigation buttons can change the height of the conversation header.
  void nextTick(() => {
    element.scrollTop = element.scrollHeight
    updateHistoryNavigation()
  })
}

watch(() => state.active?.messages, async () => {
  const element = feed.value
  if (!element) return
  const followLatest = element.scrollHeight - element.scrollTop - element.clientHeight <= 2
  await nextTick()
  if (followLatest) jumpToLatest()
  else updateHistoryNavigation()
})

async function addProject() {
  await run(async () => {
    const prior = new Set(state.workspace.projects.map((item) => item.id))
    const workspace = await api.chooseProject()
    state.setWorkspace(workspace)
    const fresh = workspace.projects.find((item) => !prior.has(item.id))
    if (fresh) state.project = fresh.id
  })
}

function showWorktree() {
  if (!gitWorkspace.value?.bases.length) return
  worktreeProject.value = state.project
  worktreeName.value = ''
  worktreeBase.value = gitWorkspace.value.bases[0]
  error.value = ''
  worktreeDialog.value = true
}

function baseName(reference: string) {
  if (reference === 'HEAD') return '目前提交（HEAD）'
  return reference.replace(/^refs\/(heads|remotes)\//, '')
}

async function createWorktree() {
  const name = worktreeName.value.trim().toLowerCase()
  if (!name || !worktreeProject.value) return
  await run(async () => {
    const created = await api.createWorktree(worktreeProject.value, name, worktreeBase.value)
    if (!created) return
    state.setWorkspace(created.workspace)
    state.project = created.projectId
    worktreeDialog.value = false
  })
}

async function chooseExecutable() {
  await run(async () => {
    state.setWorkspace(await api.chooseExecutable())
    modelRequest++
    models.value = []
    modelError.value = false
    modelsLoading.value = false
    state.account = null
    await refreshAccount()
  })
}

async function addProfile() {
  await run(async () => {
    const name = profileName.value.trim().toLowerCase()
    state.setWorkspace(await api.newProfile(name))
    state.profile = name
    profileDialog.value = false
    profileName.value = ''
  })
}

function editProfile() {
  if (!activeProfile.value) return
  renameTarget.value = activeProfile.value
  displayName.value = activeProfile.value.name
  error.value = ''
  renameDialog.value = true
}

async function renameProfile() {
  const profile = renameTarget.value
  const name = displayName.value.trim()
  if (!profile || !name) return
  await run(async () => {
    state.setWorkspace(await api.renameProfile(profile.id, name))
    renameDialog.value = false
  })
}

async function startLogin() {
  await run(async () => {
    const id = state.profile
    await api.login(id)
    loginProfile.value = id
  })
}

async function cancelLogin() {
  await run(async () => {
    await api.cancelLogin(loginProfile.value)
    loginProfile.value = ''
  })
}

function registerConversation(thread: Conversation) {
  if (!state.workspace.threads.some(item => item.id === thread.id)) state.workspace.threads.unshift(thread)
}

async function createThread() {
  const profile = state.profile
  const project = state.project
  const thread = await api.newThread(profile, project)
  registerConversation(thread)
  if (state.profile === profile && state.project === project) {
    state.thread = thread.id
    await nextTick()
    composer.value?.focus()
  }
  return thread.id
}

async function openThread(id: string) {
  const thread = state.workspace.threads.find((item) => item.id === id)
  if (!thread) return
  if (state.profile !== thread.profileId || state.project !== thread.projectId) {
    state.profile = thread.profileId
    state.project = thread.projectId
    await nextTick()
  }
  state.thread = id
  await run(async () => {
    const activity = await api.openThread(id)
    if (!isActive(state.activities[id]?.status)) state.activities[id] = activity
    await nextTick()
    if (state.thread === id) jumpToLatest()
  })
}

async function continueConversation(id: string) {
  if (!state.account?.signedIn || isActive(state.activities[id]?.status)) return
  const profile = state.profile
  await run(async () => {
    const { thread, activity } = await api.continueThread(id, profile)
    registerConversation(thread)
    state.activities[thread.id] = activity
    state.thread = thread.id
    continuationDialog.value = false
    sidebarOpen.value = false
    await nextTick()
    jumpToLatest()
    composer.value?.focus({ preventScroll: true })
  })
}

async function send() {
  if (!canSend.value) return
  const text = prompt.value.trim()
  const raw = prompt.value
  const turnId = activeTurn.value
  const selectedMode = mode.value
  const keepWorking = continuous.value
  const settings = selectedSettings.value
  let key = draftKey.value
  await run(async () => {
    const id = state.thread || await createThread()
    if (key.startsWith('new/')) {
      const draft = drafts[key] ?? raw
      delete drafts[key]
      key = `thread/${id}`
      drafts[key] = draft
    }
    if (turnId) await api.steer(id, turnId, text)
    else if (!await api.send(id, text, selectedMode, keepWorking, settings)) return
    if (!turnId) continuous.value = false
    if (drafts[key] === raw) delete drafts[key]
    if (!turnId) state.setWorkspace(await api.workspace())
  })
}

function editApprovalMode(event: Event) {
  const select = event.target as HTMLSelectElement
  const value = select.value as ApprovalMode
  select.value = shownMode.value
  void changeMode(value)
}

async function changeMode(value: ApprovalMode) {
  if (activeTask.value) {
    const thread = state.thread
    const turn = activeTurn.value
    if (!turn || !canChangeTurnMode.value || approvalSwitching.value || value === 'full' || value === shownMode.value) return
    approvalSwitching.value = true
    error.value = ''
    try {
      const applied = await api.setTurnApprovalMode(thread, turn, value)
      if (!applied && state.thread === thread) throw new Error('該輪已結束，核准方式未變更。')
    } catch (failure) {
      if (state.thread === thread) explain(failure)
    } finally {
      approvalSwitching.value = false
    }
    return
  }
  const profile = activeProfile.value
  if (!profile || (value !== 'ask' && value !== 'auto' && value !== 'full')) return
  await run(async () => {
    await api.setApprovalMode(profile.id, value)
    const updated = state.workspace.profiles.find(item => item.id === profile.id)
    if (updated) updated.approvalMode = value
  })
}

function insertLineBreak() {
  const input = composer.value
  if (!input) return
  const { selectionStart, selectionEnd, maxLength, value } = input
  if (value.length - (selectionEnd - selectionStart) >= maxLength) return
  input.setRangeText('\n', selectionStart, selectionEnd, 'end')
  prompt.value = input.value
  input.focus({ preventScroll: true })
  if (input.selectionEnd === input.value.length) input.scrollTop = input.scrollHeight
}

function onComposerKey(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  if (!event.repeat) void send()
}

function applyPhoneStatus(result: PhoneStatus, revision: number) {
  phoneState.value.addresses = result.addresses
  if (!result.addresses.some(item => item.address === phoneAddress.value)) {
    phoneAddress.value = result.addresses[0]?.address ?? ''
  }
  if (phoneEvents === revision) phoneState.value.share = result.share
}

async function phoneAction(action: () => Promise<unknown>) {
  if (phoneBusy.value) return
  phoneBusy.value = true
  phoneError.value = ''
  try { await action() } catch (failure) {
    phoneError.value = failure instanceof Error
      ? failure.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : '手機分享操作失敗。'
  } finally { phoneBusy.value = false }
}

function openPhoneDialog() {
  phoneDialog.value = true
  void phoneAction(async () => {
    const revision = phoneEvents
    applyPhoneStatus(await api.phoneStatus(), revision)
  })
}

function changePhoneShare(start: boolean) {
  const thread = state.thread
  const address = phoneAddress.value
  return phoneAction(async () => {
    const revision = phoneEvents
    applyPhoneStatus(await (start ? api.phoneStart(thread, address) : api.phoneStop()), revision)
  })
}

function decidePhone(approve: boolean) {
  const share = phoneState.value.share
  if (share.phase !== 'pending' || !share.requestId) return
  const id = share.requestId
  return phoneAction(async () => {
    if (!await api.phoneDecide(id, approve)) throw new Error('這筆配對已經結束。')
  })
}

function updatePhoneShare(state: PhoneShareState) {
  phoneEvents++
  phoneState.value.share = state
  if (state.phase === 'pending') phoneDialog.value = true
}

async function copy(message: string) {
  try { await api.copyText(message) } catch (failure) { explain(failure) }
}

onMounted(async () => {
  if (feed.value) {
    feedObserver = new ResizeObserver(() => {
      if (canJumpToLatest.value) updateHistoryNavigation()
      else jumpToLatest()
    })
    feedObserver.observe(feed.value)
  }
  unsubscribePhone = api.subscribePhone(updatePhoneShare)
  const phoneRevision = phoneEvents
  void api.phoneStatus().then(result => applyPhoneStatus(result, phoneRevision)).catch(() => {})
  unsubscribe = api.subscribe(({ threadId, activity, registeredThread }) => {
    if (registeredThread) registerConversation(registeredThread)
    const previous = state.activities[threadId]?.status
    state.activities[threadId] = activity
    if (isActive(previous) && !isActive(activity.status)) {
      void api.workspace().then(workspace => state.setWorkspace(workspace)).catch(explain)
    }
    if ((previous === 'running' || previous === 'approval') && (activity.status === 'completed' || activity.status === 'quota') &&
        state.workspace.threads.some(thread => thread.id === threadId && thread.profileId === state.profile)) {
      void refreshQuota()
    }
  })
  await run(async () => {
    const [workspace, saved] = await Promise.all([api.workspace(), api.readSession()])
    state.setWorkspace(workspace)
    let session: { profile?: string; project?: string; thread?: string; drafts?: Record<string, string>; preferences?: Record<string, TurnSettings> } = {}
    if (saved) {
      try { session = JSON.parse(saved) ?? {} } catch { /* Use the default selection. */ }
    }
    const profile = workspace.profiles.find(({ id }) => id === session.profile)
    const project = workspace.projects.find(({ id }) => id === session.project)
    if (profile) state.profile = profile.id
    if (project) state.project = project.id
    for (const [key, value] of Object.entries(session.drafts ?? {})) {
      if ((key.startsWith('thread/') || key.startsWith('new/')) && typeof value === 'string') {
        drafts[key] = value.slice(0, composerLimit)
      }
    }
    for (const [id, value] of Object.entries(session.preferences ?? {})) {
      if (workspace.profiles.some(profile => profile.id === id) && value &&
          typeof value.model === 'string' && typeof value.effort === 'string' && typeof value.speed === 'string') {
        preferences[id] = value
      }
    }
    const thread = saved ? session.thread : workspace.threads.find(({ profileId }) =>
      workspace.profiles.some(({ id }) => id === profileId))?.id
    await nextTick()
    sessionReady = true
    if (thread) await openThread(thread)
  })
  polling = setInterval(() => {
    now.value = Date.now()
    if (loginProfile.value && loginProfile.value === state.profile && !accountLoading.value) void refreshAccount(false)
  }, 2200)
})

onUnmounted(() => {
  unsubscribe?.()
  unsubscribePhone?.()
  clearInterval(polling)
  feedObserver?.disconnect()
})
</script>

<template>
  <div class="shell" :class="{ 'context-open': contextOpen, 'sidebar-open': sidebarOpen }">
    <header class="topbar">
      <div class="brand">
        <button class="button sidebar-toggle" :aria-expanded="sidebarOpen" aria-controls="project-sidebar"
          @click="sidebarOpen = !sidebarOpen; if (sidebarOpen) contextOpen = false">專案</button>
        <span class="brand-symbol" aria-hidden="true">&gt;_</span>
        <div><strong>TomCode</strong><small>TomForge · {{ state.workspace.version }}</small></div>
      </div>
      <div class="top-actions">
        <label class="account-select"><span>帳號</span><select v-model="state.profile" :disabled="loading" aria-label="選擇帳號設定檔"><option v-for="profile in state.workspace.profiles" :key="profile.id" :value="profile.id">{{ profile.name }}</option></select></label>
        <button class="button quiet" aria-haspopup="dialog" @click="rulesDialog = true">工作守則</button>
        <button class="button quiet" aria-haspopup="dialog" @click="openPhoneDialog">
          手機連線<span v-if="phoneState.share.phase === 'approved'" aria-label="已連線"> · ✓</span>
        </button>
        <button class="button quiet" :aria-expanded="contextOpen" aria-controls="work-context" @click="contextOpen = !contextOpen; if (contextOpen) sidebarOpen = false">工作環境 <span v-if="primaryQuota.length" class="quota-summary">{{ primaryQuota.map(limit => percent.format((100 - limit.used) / 100)).join(' / ') }}</span></button>
      </div>
    </header>

    <aside id="project-sidebar" class="sidebar">
      <div class="section-top"><h2>專案</h2><button class="button icon" aria-label="加入專案" :disabled="loading" @click="addProject">＋</button></div>
      <p v-if="!state.workspace.projects.length" class="sidebar-hint">加入資料夾開始工作。</p>
      <nav v-else aria-label="專案">
        <button v-for="project in state.workspace.projects" :key="project.id" class="nav-item" :class="{ selected: state.project === project.id }" :title="project.path" @click="state.project = project.id; sidebarOpen = false">
          <span class="project-mark" aria-hidden="true">▰</span><span>{{ project.name }}</span>
        </button>
      </nav>
      <button v-if="gitWorkspace?.bases.length" class="button worktree-action" :disabled="loading" @click="showWorktree">建立 Git 工作樹</button>
      <div class="section-top threads-heading"><h2>對話</h2><button class="button icon" aria-label="新增對話" :disabled="loading || !state.project || !state.account?.signedIn" @click="run(createThread)">＋</button></div>
      <p v-if="!state.conversations.length" class="sidebar-hint">這個專案還沒有對話。</p>
      <nav v-else aria-label="對話">
        <button v-for="thread in state.conversations" :key="thread.id" class="nav-item" :class="{ selected: state.thread === thread.id }" @click="openThread(thread.id); sidebarOpen = false">
          <span aria-hidden="true">◌</span><span>{{ thread.title }}</span>
        </button>
      </nav>
      <button v-if="recentConversations.length" class="button recent-action" :disabled="loading" @click="continuationDialog = true; sidebarOpen = false">接續其他帳號對話</button>
      <div v-if="otherTasks.length" class="queue">
        <button v-for="[id, task] in otherTasks" :key="id" class="button" @click="openThread(id)">{{ taskTitle(id) }} · {{ statusName[task.status] }}</button>
      </div>
    </aside>

    <main class="conversation">
      <div class="conversation-title">
        <div><p>{{ activeProject?.name || '工作台' }}</p><h1>{{ activeThread?.title || '新對話' }}</h1></div>
        <div class="conversation-controls">
          <span class="status" :class="activeStatus" role="status">
            {{ state.active?.continuous ? '持續工作 · ' : '' }}{{ statusName[activeStatus] }}
            <template v-if="state.active?.resumesAt"> · {{ dateTime.format(state.active.resumesAt) }} 重試</template>
          </span>
          <nav v-if="canReadEarlier || canJumpToLatest" class="history-navigation" aria-label="對話閱讀位置">
            <button type="button" class="button quiet" aria-label="往前一頁" title="往前一頁"
              aria-controls="conversation-feed" :disabled="!canReadEarlier" @click="readEarlier">↑ 往前</button>
            <button type="button" class="button quiet" aria-label="回到最新" title="回到最新"
              aria-controls="conversation-feed" :disabled="!canJumpToLatest" @click="jumpToLatest">↓ 最新</button>
          </nav>
        </div>
      </div>
      <div v-if="error || state.active?.error" class="error" role="alert">{{ error || state.active?.error }} <button v-if="error" aria-label="關閉提示" @click="error = ''">×</button></div>
      <div id="conversation-feed" ref="feed" class="feed" @scroll.passive="updateHistoryNavigation">
        <div v-if="!state.thread && suggestedConversation && state.account?.signedIn" class="resume-card">
          <span>最近對話</span>
          <strong>{{ suggestedConversation.title }}</strong>
          <small v-if="isActive(state.activities[suggestedConversation.id]?.status)">原對話有進行中的任務</small>
          <div class="inline-actions">
            <button v-if="recentConversations.length > 1" class="button quiet" :disabled="loading" @click="continuationDialog = true">其他對話</button>
            <button class="button" :disabled="loading || isActive(state.activities[suggestedConversation.id]?.status)" @click="continueConversation(suggestedConversation.id)">用此帳號接續</button>
          </div>
        </div>
        <div v-if="!state.active?.messages.length && (!state.workspace.executable || !state.account?.signedIn || !state.project)" class="welcome">
          <p v-if="!state.workspace.executable">請先選擇官方 Codex CLI 0.172.0。</p>
          <p v-else-if="!state.account?.signedIn">使用你的 ChatGPT 帳號登入 Codex。</p>
          <p v-else-if="!state.project">加入一個專案資料夾，即可在該目錄開始對話。</p>
          <button v-if="!state.workspace.executable" class="button primary" @click="chooseExecutable">選擇 Codex CLI</button>
          <button v-else-if="!state.account?.signedIn && !loginProfile" class="button primary" :disabled="accountLoading || loading" @click="startLogin">使用 ChatGPT 登入</button>
          <button v-else-if="state.account?.signedIn && !state.project" class="button primary" @click="addProject">加入專案</button>
        </div>
        <article v-for="message in state.active?.messages || []" :key="message.id" class="message" :class="message.role">
          <div class="message-meta"><strong>{{ message.role === 'user' ? '你' : message.role === 'assistant' ? 'Codex' : '工具' }}</strong><button v-if="message.role !== 'tool'" class="copy" @click="copy(message.text)">複製</button></div>
          <div v-if="message.role === 'assistant'" class="markdown" v-html="markdown.render(message.text)" @click.prevent></div>
          <p v-else>{{ message.text }}</p>
        </article>
      </div>

      <section v-if="state.active?.approval" class="approval" aria-label="等待授權">
        <strong>{{ state.active.approval.title }}</strong>
        <p v-if="state.active.approval.cwd">工作目錄 {{ state.active.approval.cwd }}</p>
        <p v-if="state.active.approval.reason">{{ state.active.approval.reason }}</p>
        <pre>{{ state.active.approval.detail }}</pre>
        <div class="inline-actions">
          <button class="button" @click="run(() => api.review(state.thread, state.active!.approval!.id, false))">拒絕</button>
          <button class="button primary" @click="run(() => api.review(state.thread, state.active!.approval!.id, true))">核准一次</button>
        </div>
      </section>
      <form class="composer" @submit.prevent="send">
        <textarea ref="composer" v-model="prompt" rows="3" :maxlength="composerLimit" :placeholder="activeTask ? '補充目前任務的指引…' : '輸入要交給 Codex 的任務…'" :aria-label="activeTask ? '輸入指引' : '輸入任務'" @keydown="onComposerKey"></textarea>
        <div class="composer-actions">
          <div class="composer-options">
            <button v-if="!activeTask" type="button" class="button model-button" aria-haspopup="dialog"
              :disabled="loading || !state.account?.signedIn" @click="modelDialog = true">{{ modelSummary }}</button>
            <label class="approval-preference">
              <select :value="shownMode" :aria-label="activeTask ? '本輪核准方式' : '帳號核准偏好'"
                :disabled="loading || approvalSwitching || !activeProfile || (activeTask && !canChangeTurnMode)"
                :title="activeTask ? '本輪核准方式' : modes[shownMode].detail" @change="editApprovalMode">
                <template v-for="(option, key) in modes" :key="key">
                  <option v-if="key !== 'full' || !activeTask || shownMode === 'full'" :value="key">{{ option.label }}</option>
                </template>
              </select>
            </label>
            <label v-if="!activeTask" class="continuous-option" title="在此對話自動規劃和執行下一輪，直到按停止。用完額度時等待重置。">
              <input v-model="continuous" type="checkbox" :disabled="loading || workspaceBusy"> 持續工作
            </label>
            <span v-if="workspaceBusy && !activeTask" class="keyboard-hint" role="status">此工作目錄已有執行中任務。</span>
          </div>
          <div class="inline-actions composer-submit">
            <button type="button" class="button line-break" title="在游標處插入換行"
              @mousedown.prevent @click="insertLineBreak"><span aria-hidden="true">↵</span> 換行</button>
            <button v-if="activeTask" type="button" class="button danger" :disabled="(!activeTurn && !state.active?.continuous) || (loading && !state.active?.continuous)" @click="run(() => api.stop(state.thread))">停止</button>
            <button type="submit" class="button primary" :disabled="!canSend">{{ activeTask ? '送出指引' : continuous ? '開始持續工作' : '送出' }}</button>
          </div>
        </div>
      </form>
    </main>

    <aside v-show="contextOpen" id="work-context" class="context">
      <h2>工作環境</h2>
      <div class="context-row">
        <span>Codex CLI <span v-if="state.workspace.executable" class="cli-check" role="img" aria-label="已找到執行檔">✓</span></span>
        <button class="button quiet" @click="cliDialog = true">詳情</button>
      </div>
      <div class="context-account" :title="state.account?.label">{{ accountLoading ? '連線中…' : state.account?.label || '未連線' }}</div>
      <div class="context-actions">
        <button class="button quiet" :disabled="loading || !activeProfile" @click="editProfile">重新命名</button>
        <button class="button quiet" :disabled="loading" @click="profileDialog = true">新增帳號</button>
        <button v-if="loginProfile" class="button quiet" @click="cancelLogin">取消登入</button>
        <button v-else class="button quiet" :disabled="!state.workspace.executable || accountLoading" @click="refreshAccount()">重新檢查帳號</button>
      </div>
      <details v-if="activeProject" class="context-project">
        <summary>工作目錄<span v-if="gitWorkspace?.branch"> · {{ gitWorkspace.branch }}</span></summary>
        <p>{{ activeProject.path }}</p>
      </details>
      <section v-if="state.account?.signedIn || quota?.offline" class="context-section" aria-labelledby="quota-heading">
        <div class="section-top">
          <h3 id="quota-heading">Codex 額度</h3>
          <button class="button quiet" :disabled="quotaLoading" @click="refreshQuota">更新</button>
        </div>
        <p v-if="quotaLoading && !currentQuota" role="status">正在讀取額度…</p>
        <p v-else-if="quota?.offline" role="status">{{ currentQuota ? '暫時無法更新，顯示本機快取。' : '暫時無法讀取額度。' }}</p>
        <p v-else-if="currentQuota && !currentQuota.value.length">目前沒有可顯示的額度。</p>
        <div v-for="limit in primaryQuota.length ? primaryQuota : currentQuota?.value" :key="limit.id" class="quota-window">
          <div><strong>{{ quotaPeriod(limit.minutes, limit.id) }}</strong><span>剩 {{ percent.format((100 - limit.used) / 100) }}</span></div>
          <meter min="0" max="100" :value="100 - limit.used" :aria-label="`${limit.name} ${quotaPeriod(limit.minutes, limit.id)} 剩餘額度`"></meter>
          <small><template v-if="!limit.id.startsWith('codex/')">{{ limit.name }} · </template>{{ limit.resetsAt ? `${dateTime.format(limit.resetsAt * 1000)} 重置` : '重置時間未提供' }}</small>
        </div>
        <details v-if="primaryQuota.length && currentQuota && currentQuota.value.length > primaryQuota.length" class="context-project">
          <summary>模型額度</summary>
          <p v-for="limit in currentQuota.value.filter(item => !item.id.startsWith('codex/'))" :key="limit.id">
            {{ limit.name }} · {{ quotaPeriod(limit.minutes, limit.id) }} · 剩 {{ percent.format((100 - limit.used) / 100) }}
            <small v-if="limit.resetsAt">{{ dateTime.format(limit.resetsAt * 1000) }} 重置</small>
          </p>
        </details>
      </section>
    </aside>
  </div>

  <ElDialog class="tomcode-dialog" v-model="rulesDialog" title="工作守則" width="640px">
    <WorkRules :visible="rulesDialog" />
  </ElDialog>

  <ElDialog class="tomcode-dialog" v-model="phoneDialog" title="手機連線" width="400px">
    <div class="phone-panel" :aria-busy="phoneBusy">
      <template v-if="phoneState.share.phase === 'off'">
        <p v-if="activeThread">分享對話 {{ activeThread.title }}</p>
        <p v-else>請先開啟要分享的對話。</p>
        <label v-if="phoneState.addresses.length" class="form-field">電腦的私人 IPv4
          <select v-model="phoneAddress" :disabled="phoneBusy">
            <option v-for="item in phoneState.addresses" :key="item.address" :value="item.address">
              {{ item.address }} · {{ item.name }}
            </option>
          </select>
        </label>
        <p v-else>目前找不到可分享的私人 IPv4。</p>
        <button class="button primary" :disabled="phoneBusy || !activeThread || !phoneAddress" @click="changePhoneShare(true)">開始分享</button>
      </template>
      <template v-else>
        <p>分享對話 {{ phoneState.share.title }}</p>
        <template v-if="phoneState.share.phase === 'waiting'">
          <img v-if="phoneState.share.qr" class="phone-qr" :src="phoneState.share.qr" width="216" height="216" alt="TomRemote 配對 QR Code">
          <p>用手機的 TomRemote 掃碼配對。</p>
          <button v-if="phoneState.share.link" class="button quiet" :disabled="phoneBusy"
            @click="phoneAction(() => api.copyText(phoneState.share.phase === 'waiting' ? phoneState.share.link ?? '' : ''))">複製配對連結</button>
        </template>
        <template v-else-if="phoneState.share.phase === 'pending'">
          <p role="status">確認這是你的手機，來源位址 {{ phoneState.share.peer }}</p>
          <div class="inline-actions">
            <button class="button" :disabled="phoneBusy" @click="decidePhone(false)">拒絕配對</button>
            <button class="button primary" :disabled="phoneBusy" @click="decidePhone(true)">核准配對</button>
          </div>
        </template>
        <p v-else role="status">{{ phoneState.share.phase === 'approved' ? '手機已配對' : '分享已結束' }}</p>
        <button class="button danger" :disabled="phoneBusy" @click="changePhoneShare(false)">結束分享</button>
      </template>
      <p v-if="phoneError" class="form-error" role="alert">{{ phoneError }}</p>
    </div>
  </ElDialog>

  <ElDialog class="tomcode-dialog" v-model="modelDialog" title="模型設定" width="400px">
    <div v-if="selectedModel" class="profile-form">
      <label class="form-field">模型
        <select v-model="modelId">
          <option v-for="model in models" :key="model.id" :value="model.id">{{ model.name }}</option>
        </select>
      </label>
      <label class="form-field">速度
        <select v-model="speed">
          <option value="default">標準</option>
          <option v-for="tier in selectedModel.speeds.filter(item => item.id !== 'default')" :key="tier.id" :value="tier.id">{{ speedLabel(tier.id, tier.name) }}</option>
        </select>
      </label>
      <label class="form-field">推理強度
        <select v-model="effort">
          <option v-for="value in selectedModel.efforts.length ? selectedModel.efforts : [selectedModel.defaultEffort]" :key="value" :value="value">{{ effortLabel(value) }}</option>
        </select>
      </label>
      <button type="button" class="button primary" @click="modelDialog = false">完成</button>
    </div>
    <p v-else-if="modelsLoading" role="status">正在讀取模型…</p>
    <div v-else-if="modelError">
      <p>無法讀取這個帳號的模型。</p>
      <button class="button" @click="refreshModels">重試</button>
    </div>
  </ElDialog>

  <ElDialog class="tomcode-dialog" v-model="cliDialog" title="Codex CLI" width="480px">
    <p class="executable-path">{{ state.workspace.executable || '尚未設定' }}</p>
    <button class="button" :disabled="loading || state.busy" @click="chooseExecutable">{{ state.workspace.executable ? '更換執行檔' : '選擇執行檔' }}</button>
  </ElDialog>

  <ElDialog class="tomcode-dialog" v-model="continuationDialog" title="接續其他帳號對話" width="480px">
    <p class="recent-hint">同一專案最近 3 天的對話</p>
    <div class="recent-conversations">
      <button v-for="thread in recentConversations" :key="thread.id" class="button recent-thread"
        :disabled="loading || !state.account?.signedIn || isActive(state.activities[thread.id]?.status)" @click="continueConversation(thread.id)">
        <strong>{{ thread.title }}</strong>
        <small>{{ state.workspace.profiles.find(item => item.id === thread.profileId)?.name }} · {{ dateTime.format(thread.updatedAt) }}</small>
      </button>
    </div>
    <p v-if="!state.account?.signedIn">登入目前的帳號後即可接續。</p>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
  </ElDialog>

  <ElDialog class="tomcode-dialog" v-model="profileDialog" title="新增帳號設定檔" width="400px">
    <form class="profile-form" @submit.prevent="addProfile">
      <div class="form-field">
        <label for="profile-name">設定檔名稱</label>
        <input id="profile-name" v-model="profileName" placeholder="例如 personal" maxlength="40" pattern="[a-z0-9][a-z0-9-]{0,39}" required>
      </div>
      <p>使用小寫英數與連字號。建立後可透過官方瀏覽器登入。</p>
      <p v-if="error" class="form-error">{{ error }}</p>
      <button type="submit" class="button primary" :disabled="loading">建立設定檔</button>
    </form>
  </ElDialog>

  <ElDialog class="tomcode-dialog" v-model="worktreeDialog" title="建立 Git 工作樹" width="460px">
    <form class="profile-form" @submit.prevent="createWorktree">
      <div class="form-field">
        <label for="worktree-name">工作樹名稱</label>
        <input id="worktree-name" v-model="worktreeName" maxlength="40" pattern="[a-z0-9][a-z0-9-]{0,39}" required>
      </div>
      <div class="form-field">
        <label for="worktree-base">基準分支</label>
        <select id="worktree-base" v-model="worktreeBase" required>
          <option v-for="reference in gitWorkspace?.bases" :key="reference" :value="reference">{{ baseName(reference) }}</option>
        </select>
      </div>
      <p>指定父資料夾後，TomCode 會建立獨立工作樹並另存為專案。</p>
      <p v-if="error" class="form-error">{{ error }}</p>
      <button type="submit" class="button primary" :disabled="loading">選擇父資料夾</button>
    </form>
  </ElDialog>

  <ElDialog class="tomcode-dialog" v-model="renameDialog" title="重新命名設定檔" width="400px">
    <form class="profile-form" @submit.prevent="renameProfile">
      <div class="form-field">
        <label for="display-name">顯示名稱</label>
        <input id="display-name" v-model="displayName" maxlength="60" required>
      </div>
      <p v-if="error" class="form-error">{{ error }}</p>
      <button type="submit" class="button primary" :disabled="loading || !displayName.trim()">儲存名稱</button>
    </form>
  </ElDialog>
</template>
