<script setup lang="ts" generic="T extends { key: string; label: string; off?: boolean }">
/** Rows the user can reorder by dragging the handle or with the arrow buttons. The parent owns the rows. */
import { ArrowDown, ArrowUp, Rank } from '@element-plus/icons-vue'
import { ref } from 'vue'

const props = defineProps<{ rows: T[]; readonly?: boolean }>()
const emit = defineEmits<{ move: [from: number, to: number] }>()
defineSlots<{
  /** The text of a row. */
  default(props: { row: T; index: number }): unknown
  /** Controls before the arrow buttons. */
  controls(props: { row: T; index: number }): unknown
  /** Content below a row. */
  below(props: { row: T; index: number }): unknown
}>()
const dragging = ref<number>()

function move(from: number | undefined, to: number) {
  dragging.value = undefined
  if (props.readonly || from === undefined || from === to || to < 0 || to >= props.rows.length) return
  emit('move', from, to)
}
function start(event: DragEvent, index: number) {
  dragging.value = index
  // Firefox only starts a drag that carries data.
  event.dataTransfer?.setData('text/plain', '')
  const row = (event.currentTarget as HTMLElement).closest('li')
  if (row) event.dataTransfer?.setDragImage(row, 12, 20)
}
</script>

<template>
  <ol class="ordered-rows">
    <li v-for="(row, index) in rows" :key="row.key" :class="{ off: row.off, dragging: dragging === index }"
      @dragover="event => { if (dragging !== undefined) event.preventDefault() }" @drop.prevent="move(dragging, index)">
      <div class="ordered-row">
        <span v-if="!readonly" class="ordered-handle" draggable="true" aria-hidden="true" @dragstart="start($event, index)" @dragend="dragging = undefined"><Rank /></span>
        <span class="ordered-number">{{ index + 1 }}</span>
        <div class="ordered-label"><slot :row="row" :index="index" /></div>
        <div class="ordered-controls">
          <slot name="controls" :row="row" :index="index" />
          <el-button :icon="ArrowUp" text size="small" :disabled="readonly || index === 0" :aria-label="`上移 ${row.label}`" @click="move(index, index - 1)" />
          <el-button :icon="ArrowDown" text size="small" :disabled="readonly || index === rows.length - 1" :aria-label="`下移 ${row.label}`" @click="move(index, index + 1)" />
        </div>
      </div>
      <slot name="below" :row="row" :index="index" />
    </li>
  </ol>
</template>

<style scoped>
.ordered-rows { width: 100%; box-sizing: border-box; margin: 0; padding: 0; list-style: none; border: 1px solid var(--mas-border); border-radius: 10px; overflow: hidden; line-height: 1.5; }
.ordered-rows > li { background: var(--mas-surface); transition: opacity .15s ease; }
.ordered-rows > li + li { border-top: 1px solid var(--mas-border); }
.ordered-rows > li.dragging { opacity: .45; }
.ordered-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; min-height: 46px; padding: 6px 10px; box-sizing: border-box; transition: background .15s ease; }
.ordered-row:hover { background: var(--mas-hover); }
.ordered-handle { flex: none; display: flex; width: 15px; color: var(--muted); cursor: grab; }
.ordered-number { flex: none; display: grid; place-items: center; min-width: 22px; height: 22px; border-radius: 6px; background: var(--mas-selected); color: var(--mas-primary); font-size: 12px; font-weight: 600; }
.ordered-label { flex: 1 1 120px; min-width: 0; overflow-wrap: anywhere; }
.off > .ordered-row .ordered-label { color: var(--muted); }
.ordered-controls { display: flex; flex: none; align-items: center; margin-left: auto; }
.ordered-controls :deep(.el-button + .el-button) { margin-left: 0; }
.ordered-controls :deep(.el-switch) { margin-right: 6px; }
</style>
