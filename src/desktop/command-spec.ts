import version from '../../version.json' with { type: 'json' }

const approvalModes = ['ask', 'auto'] as const
type Scalar = string | boolean
type CommandValue = Scalar | number | unknown[]
interface Field {
  type: 'string' | 'boolean' | 'integer' | 'array'
  description: string
  required?: true
  maxLength?: number
  enum?: readonly string[]
  default?: Scalar
}

function stringField(description: string, maxLength = 128) {
  return { type: 'string', description, maxLength } as const
}
const thread = { ...stringField('由 list 取得的對話 ID'), required: true } as const
const turnId = stringField('由 status 取得的當前 turnId')
const workId = stringField('由 status 取得的 workId，適用於等待額度或等待下一輪')
const profileId = { ...stringField('由 list 取得的既有設定檔 ID', 40), required: true } as const
const message = { ...stringField('任務或指引的文字', 16000), required: true } as const
const reviewer = { type: 'string', description: '要求核准或交由 Codex 審查代理', enum: approvalModes } as const
const continuous = { type: 'boolean', description: '啟用或關閉持續工作' } as const
const workRule = '提供 turnId 或 workId。兩者都提供時使用 turnId。'
const help = {
  description: '讀取同一份版本化的本機指令說明',
  scope: '僅回傳靜態說明',
  fields: {},
}

type Definition = { description: string; scope: string; fields: Record<string, Field>; requiresAny?: readonly string[] }
const actions = {
  help,
  capabilities: help,
  rulesGet: { description: '讀取目前分組工作守則及版本', scope: '唯讀。', fields: {} },
  rulesUpdate: {
    description: '依目前版本儲存分組工作守則，讓後續輪次讀取新版。',
    scope: '僅寫入本機工作守則。使用 rulesGet 回傳的 revision；版本不符時拒絕覆蓋。',
    fields: {
      revision: { type: 'integer', required: true, description: 'rulesGet 回傳的非負整數版次' },
      groups: { type: 'array', required: true, description: '分組陣列，每組含 title 和 sections，每節含 title 和 items 文字陣列' },
    },
  },
  health: { description: '讀取程式版本及有無執行中的工作', scope: '唯讀', fields: {} },
  list: {
    description: '列出設定檔、專案和對話 ID',
    scope: '唯讀。設定檔和專案只回傳 ID 與顯示名稱。',
    fields: {},
  },
  quota: { description: '讀取指定設定檔的五小時及每週 Codex 額度', scope: '即時唯讀。未知值為 null，重置時間使用 Unix 秒。', fields: { profileId } },
  newThread: {
    description: '在指定設定檔及專案下建立新對話',
    scope: '註冊對話，保留現有帳號和專案設定。',
    fields: { profileId, projectId: { ...stringField('由 list 取得的既有專案 ID'), required: true } },
  },
  continueThread: {
    description: '在另一設定檔建立對話並帶入指定的交接摘要',
    scope: '沿用來源專案與工作目錄鎖。只接續最近三天有訊息且已閒置的來源。保留原對話。',
    fields: {
      thread, profileId,
      message: { ...message, description: '交接摘要。請先移除憑證、核准資料和私人額度資訊。' },
    },
  },
  status: { description: '讀取對話的任務狀態和近期訊息', scope: '限 TomCode 已登記的對話。', fields: { thread } },
  send: {
    description: '在指定對話啟動新任務',
    scope: '遵守工作目錄鎖和設定的審查方式。',
    fields: { thread, message, approvalMode: { ...reviewer, default: 'ask' }, continuous: { ...continuous, default: false } },
  },
  steer: {
    description: '向指定輪次補充指引',
    scope: '輪次必須仍有效，且使用要求核准或代我核准。',
    fields: { thread, turnId: { ...turnId, required: true }, message, requiredApprovalMode: reviewer },
  },
  stop: { description: '停止指定工作', scope: workRule, fields: { thread, turnId, workId }, requiresAny: ['turnId', 'workId'] },
  setApprovalMode: {
    description: '切換本輪後續步驟的審查方式',
    scope: '僅適用指定輪次的後續核准。已送出的核准請求沿用原審查者。',
    fields: { thread, turnId: { ...turnId, required: true }, approvalMode: { ...reviewer, required: true } },
  },
  setContinuous: {
    description: '開關指定工作的持續工作',
    scope: workRule,
    requiresAny: ['turnId', 'workId'],
    fields: { thread, turnId, workId, continuous: { ...continuous, required: true } },
  },
  phoneStatus: { description: '查看手機分享狀態及可選的網路位址', scope: '唯讀。即時回覆可能包含私人 IPv4、配對連結及 QR。請勿記錄或轉送。', fields: {} },
  phoneStart: {
    description: '開始分享指定對話',
    scope: '僅限 phoneStatus 列出的私人 IPv4。即時回覆包含配對資料，請勿記錄或轉送。',
    fields: { thread, address: { ...stringField('由 phoneStatus 取得的私人 IPv4', 15), required: true } },
  },
  phoneStop: { description: '結束目前的手機分享', scope: '立即撤銷此分享及其手機票證。', fields: {} },
  phoneDecide: {
    description: '核准或拒絕目前待處理的裝置配對',
    scope: '只處理指定的一次性配對請求。',
    fields: { requestId: { ...stringField('由 phoneStatus 取得的待核准請求 ID'), required: true },
      approve: { type: 'boolean', description: 'true 核准，false 拒絕', required: true } },
  },
} as const satisfies Record<string, Definition>

export const commandCapabilities = {
  schemaVersion: 1,
  version: version.version,
  method: 'POST',
  path: '/v1/command',
  scope: '已認證的本機迴路。手機配對票證無法授權本機指令。',
  actionField: { type: 'string', required: true, description: '選擇下列 action 的名稱' },
  actions,
}

type Actions = typeof actions
type Value<F> = F extends { enum: readonly (infer E)[] } ? E :
  F extends { type: 'boolean' } ? boolean : F extends { type: 'integer' } ? number :
  F extends { type: 'array' } ? unknown[] : string
type Values<F> = {
  [K in keyof F as F[K] extends { required: true } | { default: Scalar } ? K : never]: Value<F[K]>
} & {
  [K in keyof F as F[K] extends { required: true } | { default: Scalar } ? never : K]?: Value<F[K]>
}
type LocalCommand = { [A in keyof Actions]: { action: A } & Values<Actions[A]['fields']> }[keyof Actions]

export function localApprovalMode(value: unknown) {
  if (value !== 'ask' && value !== 'auto') throw new Error('只支援「要求核准」與「代我核准」。')
  return value
}

export function parseLocalCommand(input: Record<string, unknown>): LocalCommand {
  const { action } = input
  if (typeof action !== 'string' || !Object.hasOwn(actions, action)) throw new Error('未知的 TomCode 指令。')
  const { fields, requiresAny }: Definition = actions[action as keyof Actions]
  if (action === 'phoneDecide' && Object.keys(input).some(key => key !== 'action' && !Object.hasOwn(fields, key))) {
    throw new Error('配對參數不符。')
  }
  const result: Record<string, CommandValue> = { action }
  for (const [key, field] of Object.entries(fields)) {
    const value = input[key] ?? field.default
    if (value === undefined && !field.required) continue
    if (field.type === 'boolean') {
      if (typeof value !== 'boolean') throw new Error(action === 'phoneDecide' ? '配對參數不符。' : '參數須為布林值。')
      result[key] = value
    } else if (field.type === 'integer') {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('參數須為非負整數。')
      result[key] = value
    } else if (field.type === 'array') {
      if (!Array.isArray(value)) throw new Error('參數須為陣列。')
      result[key] = value
    } else if (field.enum) {
      result[key] = localApprovalMode(value)
    } else {
      if (typeof value !== 'string' || !value.trim() || value.length > (field.maxLength ?? 128)) {
        throw new Error('參數格式不符。')
      }
      result[key] = value
    }
  }
  if (requiresAny && !requiresAny.some(key => Object.hasOwn(result, key))) {
    throw new Error('請提供 turnId 或 workId。')
  }
  return result as LocalCommand
}
