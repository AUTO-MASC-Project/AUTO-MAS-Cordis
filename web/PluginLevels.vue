<script setup lang="ts">
import { computed, ref } from 'vue'
import type { LevelEntry } from './api'
import { tr, trf } from './locale'

/** What a plugin opened to which level, so its reach is known before login accounts are let in (docs/contracts/access.md). */
const props = defineProps<{ levels: LevelEntry[] }>()

const kinds = [['page', '页面'], ['field', '表单字段'], ['config', '配置项'], ['operation', '接口']] as const
const groups = computed(() => {
  // Entries without a level depend on the object they are used on, so they come after the fixed levels.
  const order = [...new Set(props.levels.map(item => item.readLevel ?? item.level ?? 0))].sort((a, b) => (a || 9) - (b || 9))
  return order.map(level => ({ level, kinds: kinds.flatMap(([kind, label]) => {
    const items = props.levels.filter(item => item.kind === kind && (item.readLevel ?? item.level ?? 0) === level)
    return items.length ? [{ kind, label, items }] : []
  }) }))
})
const lowest = computed(() => groups.value[0]?.level)

function note(item: LevelEntry) {
  const readonly = item.level !== undefined && item.readLevel !== undefined && item.readLevel < item.level
  return [item.detail, readonly ? trf('{level} 级可改', { level: String(item.level) }) : ''].filter(Boolean).join(' · ')
}

// Authors publish this list as `mas.levels`, which the market shows before installing.
const canCopy = !!navigator.clipboard
const copied = ref('')
async function copy() {
  try {
    await navigator.clipboard.writeText(JSON.stringify(props.levels, null, 2))
    copied.value = tr('已复制，粘贴到插件 package.json 的 mas.levels')
  } catch {
    copied.value = tr('复制失败')
  }
}
</script>

<template>
  <details class="plugin-levels">
    <summary>
      <strong>{{ tr('权限等级') }}</strong>
      <span>{{ lowest && lowest < 4 ? trf('{level} 级起可使用部分内容', { level: String(lowest) }) : lowest ? tr('仅管理员可用') : tr('按所选对象判断') }}</span>
    </summary>
    <dl>
      <template v-for="group in groups" :key="group.level">
        <div v-for="kind in group.kinds" :key="kind.kind">
          <dt>{{ group.level ? trf('{level} 级起', { level: String(group.level) }) : tr('按所选对象判断') }}<small>{{ tr(kind.label) }}</small></dt>
          <dd>
            <span v-for="(item, index) in kind.items" :key="index">
              <code v-if="kind.kind === 'operation' || kind.kind === 'config'">{{ item.label }}</code>
              <template v-else>{{ item.label }}</template>
              <small v-if="note(item)">{{ note(item) }}</small>
            </span>
          </dd>
        </div>
      </template>
    </dl>
    <p v-if="canCopy" class="plugin-levels-copy">
      <el-button size="small" @click="copy">{{ tr('复制为发布清单') }}</el-button>
      <span role="status">{{ copied }}</span>
    </p>
  </details>
</template>

<style scoped>
.plugin-levels { margin: 20px 0; font-size: 13px; }
.plugin-levels summary { cursor: pointer; }
.plugin-levels summary span { margin-left: 10px; color: var(--muted); }
.plugin-levels dl { display: grid; gap: 10px; margin: 12px 0 0; }
.plugin-levels dl > div { display: grid; grid-template-columns: 9em minmax(0, 1fr); gap: 12px; }
.plugin-levels dt { color: var(--muted); }
.plugin-levels dd { display: flex; flex-wrap: wrap; gap: 4px 14px; margin: 0; min-width: 0; overflow-wrap: anywhere; }
.plugin-levels-copy { display: flex; align-items: center; gap: 10px; margin: 12px 0 0; color: var(--muted); }
.plugin-levels small { margin-left: 5px; color: var(--muted); }
@media (max-width: 640px) { .plugin-levels dl > div { grid-template-columns: minmax(0, 1fr); gap: 4px; } }
</style>
