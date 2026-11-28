<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { WorkRuleGroup, WorkRulesState } from '../desktop/contracts'

const props = defineProps<{ visible: boolean }>()
const state = ref<WorkRulesState | null>(null)
const draft = ref<WorkRuleGroup[] | null>(null)
const draftRevision = ref(0)
const busy = ref(false)
const error = ref('')
const status = ref('')
const query = ref('')
const normalize = (value: string) => value.normalize('NFKC').toLowerCase().trim()
const term = computed(() => normalize(query.value))
const groups = computed(() => {
  const saved = state.value?.groups ?? []
  if (!term.value) return saved
  const matches = (text: string) => normalize(text).includes(term.value)
  return saved.flatMap(group => {
    if (matches(group.title)) return [group]
    const sections = group.sections.flatMap(section => {
      if (matches(section.title)) return [section]
      const items = section.items.filter(matches)
      return items.length ? [{ ...section, items }] : []
    })
    return sections.length ? [{ ...group, sections }] : []
  })
})
const hasConflict = computed(() => !!draft.value && !!state.value && state.value.revision !== draftRevision.value)
const canSave = computed(() => draft.value?.every(group => group.title.trim() && group.sections.every(section =>
  section.title.trim() && section.items.every(item => item.trim()))))

function errorMessage(failure: unknown, fallback: string) {
  return failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : fallback
}

async function reload() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  status.value = ''
  try {
    state.value = await window.tomcode.rulesGet()
    if (draft.value) status.value = '已載入儲存版本，草稿保留。'
  } catch (failure) {
    error.value = errorMessage(failure, '無法讀取工作守則。')
  } finally {
    busy.value = false
  }
}

watch(() => props.visible, visible => { if (visible) void reload() }, { immediate: true })

function beginEdit() {
  if (!state.value) return
  draftRevision.value = state.value.revision
  draft.value = state.value.groups.map(group => ({
    title: group.title,
    sections: group.sections.map(section => ({ title: section.title, items: [...section.items] })),
  }))
  error.value = ''
  status.value = ''
}

function cancelEdit() {
  draft.value = null
  error.value = ''
  status.value = ''
}

function useLatestRevision() {
  if (!state.value) return
  draftRevision.value = state.value.revision
  error.value = ''
  status.value = '已保留草稿。再次儲存時會使用目前草稿。'
}

async function save() {
  if (!draft.value || busy.value || !canSave.value || hasConflict.value) return
  busy.value = true
  error.value = ''
  status.value = ''
  const clean = (value: string) => value.trim().replace(/\s*\r?\n\s*/g, ' ')
  try {
    state.value = await window.tomcode.rulesUpdate(draftRevision.value, draft.value.map(group => ({
      title: clean(group.title),
      sections: group.sections.map(section => ({ title: clean(section.title), items: section.items.map(clean) })),
    })))
    draft.value = null
    status.value = '工作守則已儲存並更新。'
  } catch (failure) {
    error.value = errorMessage(failure, '無法更新工作守則。')
    try { state.value = await window.tomcode.rulesGet() } catch { /* 保留目前的比較版本和草稿。 */ }
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="work-rules" :aria-busy="busy">
    <div class="rules-toolbar">
      <label v-if="!draft" class="rule-search">
        <span>搜尋工作守則</span>
        <input v-model="query" type="search" placeholder="輸入分類或關鍵字">
      </label>
      <button type="button" class="button quiet" :disabled="busy" @click="reload">
        {{ draft ? '檢查最新版本' : '重新載入' }}
      </button>
      <button v-if="!draft" type="button" class="button" :disabled="busy || !state" @click="beginEdit">編輯守則</button>
    </div>
    <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    <p v-if="status" class="rules-status" role="status">{{ status }}</p>
    <p v-if="busy && !state" role="status">載入工作守則…</p>

    <form v-if="draft" class="rules-editor" @submit.prevent="save">
      <section v-if="hasConflict" class="rules-conflict" aria-label="守則版本衝突">
        <p>守則已在其他視窗變更。目前草稿仍保留。</p>
        <details open>
          <summary>最新已儲存版本</summary>
          <section v-for="(group, groupIndex) in state?.groups" :key="groupIndex" class="rule-section">
            <h3>{{ group.title }}</h3>
            <div v-for="(section, sectionIndex) in group.sections" :key="sectionIndex" class="saved-section">
              <h4>{{ section.title }}</h4>
              <ul><li v-for="(item, itemIndex) in section.items" :key="itemIndex">{{ item }}</li></ul>
            </div>
          </section>
        </details>
        <button type="button" class="button" :disabled="busy" @click="useLatestRevision">保留草稿並改用最新修訂</button>
      </section>

      <section v-for="(group, groupIndex) in draft" :key="groupIndex" class="rule-editor-group">
        <div class="rule-fields">
          <label>分類名稱<input v-model="group.title" maxlength="80" required :disabled="busy"></label>
          <button type="button" class="button quiet" :disabled="busy" @click="draft.splice(groupIndex, 1)">移除分類</button>
        </div>
        <section v-for="(section, sectionIndex) in group.sections" :key="sectionIndex" class="rule-section">
          <div class="rule-fields">
            <label>子分類名稱<input v-model="section.title" maxlength="80" required :disabled="busy"></label>
            <button type="button" class="button quiet" :disabled="busy" @click="group.sections.splice(sectionIndex, 1)">移除子分類</button>
          </div>
          <div v-for="(_, itemIndex) in section.items" :key="itemIndex" class="rule-fields rule-item">
            <label>守則 {{ itemIndex + 1 }}<textarea v-model="section.items[itemIndex]" rows="2" maxlength="500" required :disabled="busy" /></label>
            <button type="button" class="button quiet" :disabled="busy" @click="section.items.splice(itemIndex, 1)">移除守則</button>
          </div>
          <button type="button" class="button quiet" :disabled="busy || section.items.length >= 40" @click="section.items.push('')">新增守則</button>
        </section>
        <button type="button" class="button quiet" :disabled="busy || group.sections.length >= 24" @click="group.sections.push({ title: '', items: [] })">新增子分類</button>
      </section>
      <div class="rules-actions">
        <button type="button" class="button quiet" :disabled="busy || draft.length >= 24" @click="draft.push({ title: '', sections: [] })">新增分類</button>
        <div class="rules-actions-end">
          <button type="button" class="button" :disabled="busy" @click="cancelEdit">取消編輯</button>
          <button type="submit" class="button primary" :disabled="busy || !canSave || hasConflict">儲存並更新守則資訊</button>
        </div>
      </div>
    </form>

    <div v-else-if="state" class="rules-list">
      <p v-if="term" class="rules-status" role="status">{{ groups.length ? `找到 ${groups.length} 個分類` : '找不到符合的守則。' }}</p>
      <p v-else-if="!groups.length" class="rules-status">尚未新增工作守則。</p>
      <details v-for="(group, groupIndex) in groups" :key="`${term}/${groupIndex}`" :open="!!term || groupIndex === 0">
        <summary>{{ group.title }}</summary>
        <section v-for="(section, sectionIndex) in group.sections" :key="sectionIndex" class="rule-section">
          <h3>{{ section.title }}</h3>
          <ul><li v-for="(item, itemIndex) in section.items" :key="itemIndex">{{ item }}</li></ul>
        </section>
      </details>
    </div>
  </div>
</template>

<style scoped>
.work-rules { max-height: min(70vh, 640px); overflow-y: auto; padding: 3px; }
.rules-toolbar, .rule-fields, .rules-actions, .rules-actions-end { display: flex; align-items: end; flex-wrap: wrap; gap: 8px; }
.rules-toolbar, .rules-status, .form-error { margin: 0 0 12px; }
.rule-search, .rule-fields label { display: grid; gap: 4px; flex: 1 1 160px; min-width: 0; }
.rule-search input, .rule-fields input, .rule-fields textarea {
  width: 100%; min-height: 40px; border: 1px solid var(--border); border-radius: 9px;
  padding: 8px 10px; color: var(--ink); background: var(--field);
}
.rule-fields textarea { resize: vertical; }
.rules-list, .rules-editor { display: grid; gap: 10px; }
.rules-list details, .rule-editor-group, .rules-conflict {
  border: 1px solid var(--border); border-radius: 9px; background: var(--raised);
}
summary { cursor: pointer; font-weight: 650; padding: 12px 14px; }
.rule-editor-group, .rules-conflict { padding: 12px; }
.rule-section { margin: 0 14px; padding: 12px 0; border-top: 1px solid var(--border); }
.rule-editor-group .rule-section { margin: 12px 0 0; }
.rule-section h3, .saved-section h4 { margin: 0 0 6px; font-size: 1rem; }
.saved-section + .saved-section { margin-top: 12px; }
.rule-section ul { margin: 0; padding-inline-start: 1.35em; line-height: 1.6; }
.rule-section li + li { margin-top: 7px; }
.rule-item { margin: 8px 0; }
.rules-conflict > p { margin-top: 0; }
.rules-conflict > .button { margin-top: 8px; }
.rules-actions { justify-content: space-between; }
.rules-status { color: var(--muted); }
</style>
