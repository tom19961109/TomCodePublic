export interface Profile { id: string; name: string; approvalMode: ApprovalMode }
export type ApprovalMode = 'ask' | 'auto' | 'full'
export interface QuotaWindow { id: string; name: string; used: number; minutes: number | null; resetsAt: number | null }
export interface CachedValue<T> { value: T; savedAt: number; expiresAt: number }
export interface AccountQuota { snapshot: CachedValue<QuotaWindow[]> | null; offline: boolean }
export interface ModelChoice {
  id: string
  name: string
  default: boolean
  defaultEffort: string
  efforts: string[]
  speeds: { id: string; name: string }[]
}
export interface TurnSettings { model: string; effort: string; speed: string }
export const continuationMs = 3 * 24 * 60 * 60 * 1000

export function workspacesOverlap(left: string, right: string) {
  const normalize = (path: string) => path.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() + '\\'
  const first = normalize(left)
  const second = normalize(right)
  return first.startsWith(second) || second.startsWith(first)
}
export interface Project { id: string; name: string; path: string }
export interface Conversation { id: string; profileId: string; projectId: string; title: string; updatedAt: number }
export function canContinue(thread: Conversation, now = Date.now()) {
  return thread.title !== '新對話' && thread.updatedAt + continuationMs > now
}
export interface Message { id: string; role: 'user' | 'assistant' | 'tool'; text: string }
export interface Account { signedIn: boolean; label: string; plan: string }
export interface GitWorkspace { root: string; branch: string; bases: string[] }
export interface Approval { id: string; title: string; detail: string; cwd: string; reason: string }
export type Status = 'idle' | 'running' | 'approval' | 'quota' | 'completed' | 'failed' | 'interrupted' | 'disconnected'
export const isActive = (status?: Status) => status === 'running' || status === 'approval' || status === 'quota'
export interface Activity {
  status: Status
  messages: Message[]
  turnId?: string
  workId?: string
  mode?: ApprovalMode
  workspaceRoot?: string
  continuous?: boolean
  resumesAt?: number
  approval?: Approval
  error?: string
}
export type ActivityEvent = { threadId: string; activity: Activity; registeredThread?: Conversation }
export interface Workspace {
  version: string
  profiles: Profile[]
  projects: Project[]
  threads: Conversation[]
  executable: string
}

export type PhoneShareState = { phase: 'off' } | {
  phase: 'waiting' | 'pending' | 'approved' | 'denied'
  threadId: string
  title: string
  address: string
  link?: string
  qr?: string
  requestId?: string
  peer?: string
}
export interface PhoneStatus {
  addresses: { address: string; name: string }[]
  share: PhoneShareState
}

export interface WorkRuleSection { title: string; items: string[] }
export interface WorkRuleGroup { title: string; sections: WorkRuleSection[] }
export interface WorkRulesState { revision: number; groups: WorkRuleGroup[] }

export interface DesktopApi {
  rulesGet(): Promise<WorkRulesState>
  rulesUpdate(revision: number, groups: WorkRuleGroup[]): Promise<WorkRulesState>
  workspace(): Promise<Workspace>
  phoneStatus(): Promise<PhoneStatus>
  phoneStart(thread: string, address: string): Promise<PhoneStatus>
  phoneStop(): Promise<PhoneStatus>
  phoneDecide(requestId: string, approve: boolean): Promise<boolean>
  subscribePhone(callback: (event: PhoneShareState) => void): () => void
  setTurnApprovalMode(thread: string, turn: string, mode: 'ask' | 'auto'): Promise<boolean>
  copyText(message: string): Promise<void>
  readSession(): Promise<string>
  saveSession(session: string): Promise<void>
  account(profile: string): Promise<Account>
  quota(profile: string): Promise<AccountQuota>
  setApprovalMode(profile: string, mode: ApprovalMode): Promise<void>
  models(profile: string): Promise<ModelChoice[]>
  login(profile: string): Promise<void>
  cancelLogin(profile: string): Promise<void>
  newProfile(profile: string): Promise<Workspace>
  renameProfile(profile: string, name: string): Promise<Workspace>
  chooseExecutable(): Promise<Workspace>
  chooseProject(): Promise<Workspace>
  gitWorkspace(project: string): Promise<GitWorkspace | null>
  createWorktree(project: string, name: string, base: string): Promise<{ workspace: Workspace; projectId: string } | null>
  newThread(profile: string, project: string): Promise<Conversation>
  openThread(thread: string): Promise<Activity>
  continueThread(thread: string, profile: string): Promise<{ thread: Conversation; activity: Activity }>
  send(thread: string, prompt: string, mode: ApprovalMode, continuous?: boolean, settings?: TurnSettings): Promise<boolean>
  steer(thread: string, turnId: string, prompt: string): Promise<void>
  stop(thread: string): Promise<void>
  review(thread: string, approval: string, accept: boolean): Promise<void>
  subscribe(callback: (event: ActivityEvent) => void): () => void
}
