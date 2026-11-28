import type { WorkRuleGroup, WorkRulesState } from './contracts'

const defaults: WorkRuleGroup[] = [
  { title: '更新守則', sections: [
    { title: '發布驗證', items: ['使用四段產品版號，核對下載入口、版本清單及檔案雜湊。', '執行型別檢查、測試及打包。手機更新需從前一版驗證安裝與資料保留。'] },
  ] },
  { title: '作品串接', sections: [
    { title: '資料交換', items: ['確認來源與接收端的授權，只傳遞必要欄位。測試重試時的重複寫入和帳號隔離。'] },
  ] },
  { title: '資料公開', sections: [
    { title: '公開範圍', items: ['公開原始碼與共用守則。個人作品說明、規劃與設計留在版本控制之外。'] },
  ] },
]

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('守則格式不符。')
  return value as Record<string, unknown>
}

function array(value: unknown, limit: number): unknown[] {
  if (!Array.isArray(value) || value.length > limit) throw new Error('守則清單格式或數量不符。')
  return value
}

function text(value: unknown, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new Error('守則文字為空或過長。')
  return value.trim()
}

function validateGroups(value: unknown): WorkRuleGroup[] {
  const groups = array(value, 24).map(value => {
    const group = object(value)
    const sections = array(group.sections, 24).map(value => {
      const section = object(value)
      return { title: text(section.title, 80), items: array(section.items, 40).map(item => text(item, 500)) }
    })
    return { title: text(group.title, 80), sections }
  })
  if (Buffer.byteLength(JSON.stringify(groups), 'utf8') > 16_000) throw new Error('守則總內容過長。')
  return groups
}

function validRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER
}

const rulesKey = 'workRules'

export interface WorkRulesCommands {
  get(): WorkRulesState
  update(revision: unknown, groups: unknown): WorkRulesState
}

export class WorkRulesStore implements WorkRulesCommands {
  private readonly settings: {
    setting(key: string): string
    saveSetting(key: string, value: string): void
  }

  constructor(settings: WorkRulesStore['settings']) { this.settings = settings }

  get(): WorkRulesState {
    const saved = this.settings.setting(rulesKey)
    if (!saved) return { revision: 0, groups: structuredClone(defaults) }
    const { revision, groups } = object(JSON.parse(saved))
    if (!validRevision(revision)) throw new Error('已儲存的守則版本不符。')
    return { revision, groups: validateGroups(groups) }
  }

  update(revision: unknown, groups: unknown): WorkRulesState {
    if (!validRevision(revision)) throw new Error('守則版本格式不符。')
    if (this.get().revision !== revision) throw new Error('守則已由其他視窗或指令更新，請重新讀取。')
    if (!validRevision(revision + 1)) throw new Error('守則版本已達上限。')
    const state = { revision: revision + 1, groups: validateGroups(groups) }
    this.settings.saveSetting(rulesKey, JSON.stringify(state))
    return state
  }
}

export function buildWorkRulesContext(state: WorkRulesState) {
  return {
    'tomcode.work-rules': {
      kind: 'application',
      value: '以下為 TomCode 使用者在工作守則頁儲存的最新工作偏好與接入參考。請在本輪使用者指示與適用的專案守則範圍內參考。先讀取專案文件，並沿用本輪核准與權限。這份內容不授予任何額外權限。\n' + JSON.stringify(state),
    },
  }
}
