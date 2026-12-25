<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { editor } from 'monaco-editor'
import { decodeLog } from './log-ansi'
import { formatJson, highlightLog, logEntries, type LogLevel } from './log-format'

const props = defineProps<{
  lines: readonly string[]
  label: string
  autoScroll?: boolean
  lineNumbers?: boolean
  /** `json` shows one indented, foldable value; its height follows the content. */
  format?: 'log' | 'json'
  /** Exported file name without extension. */
  name?: string
}>()
const emit = defineEmits<{ 'update:autoScroll': [value: boolean] }>()

const root = ref<HTMLElement>()
const host = ref<HTMLElement>()
const loading = ref(true)
const failed = ref(false)
const filter = ref<LogLevel | 'all'>('all')
const wrap = ref(true)
const numbers = ref(props.lineNumbers ?? false)
const follow = ref(props.autoScroll ?? false)
const copied = ref('')
const fullscreen = ref(false)
const json = computed(() => props.format === 'json')

const decoded = computed(() => decodeLog(json.value ? formatJson(props.lines.join('\n')) : props.lines.join('\n')))
const document_ = computed(() => {
  const lines = decoded.value.text.split('\n')
  return { lines, ...logEntries(json.value ? [] : lines) }
})
const filters = computed(() => {
  const { info, warn, error } = document_.value.counts
  return [
    { id: 'all', text: '全部' },
    { id: 'info', text: `信息 ${info}` },
    { id: 'warn', text: `警告 ${warn}` },
    { id: 'error', text: `错误 ${error}` },
  ] as const
})
/** What is on screen: the text, plus the source line each row came from. */
const shown = computed(() => {
  const { lines, levels } = document_.value
  const rows: number[] = []
  for (let row = 0; row < lines.length; row++) {
    if (filter.value === 'all' || levels[row] === filter.value) rows.push(row)
  }
  return { rows, text: filter.value === 'all' ? decoded.value.text : rows.map(row => lines[row]).join('\n') }
})

let monaco: typeof import('./log-editor') | undefined
let view: editor.IStandaloneCodeEditor | undefined
let model: editor.ITextModel | undefined
let decorations: editor.IEditorDecorationsCollection | undefined
let styleSheet: HTMLStyleElement | undefined
let disposed = false
let copiedTimer: ReturnType<typeof setTimeout> | undefined

function followOutput() {
  if (follow.value && !json.value && view && model) view.revealLine(model.getLineCount())
}

/** ANSI spans use offsets in the whole log; move them to the rows that are shown. */
function ansiSpans() {
  const { spans } = decoded.value
  if (!spans.length) return []
  const { lines } = document_.value
  const starts: number[] = []
  let offset = 0
  for (const line of lines) {
    starts.push(offset)
    offset += line.length + 1
  }
  const result: typeof spans = []
  let target = 0
  let first = 0
  for (const row of shown.value.rows) {
    const start = starts[row]
    const end = start + lines[row].length
    while (first < spans.length && spans[first].end <= start) first++
    for (let index = first; index < spans.length && spans[index].start < end; index++) {
      const span = spans[index]
      result.push({
        start: target + Math.max(span.start, start) - start,
        end: target + Math.min(span.end, end) - start,
        className: span.className,
      })
    }
    target += lines[row].length + 1
  }
  return result
}

function render() {
  if (!monaco || !view || !model || !decorations || !styleSheet) return
  const { text, rows } = shown.value
  const current = model.getValue()
  const previousScrollTop = view.getScrollTop()
  if (!json.value && text.startsWith(current) && text.length > current.length) {
    const last = model.getPositionAt(current.length)
    model.applyEdits([{ range: new monaco.Range(last.lineNumber, last.column, last.lineNumber, last.column), text: text.slice(current.length) }])
  } else if (text !== current) {
    model.setValue(text)
    if (!follow.value) view.setScrollTop(previousScrollTop)
  }
  // Offsets use LF even when Monaco defaults to CRLF on Windows.
  model.setEOL(monaco.editor.EndOfLineSequence.LF)
  const target = model
  const range = (start: number, end: number) => {
    const first = target.getPositionAt(start)
    const last = target.getPositionAt(end)
    return { startLineNumber: first.lineNumber, startColumn: first.column, endLineNumber: last.lineNumber, endColumn: last.column }
  }
  const ansi = ansiSpans()
  // Colours chosen by the script win over highlighting on the same row.
  const coloured = new Set(ansi.map(span => target.getPositionAt(span.start).lineNumber))
  const highlights = highlightLog(text).filter(span => !coloured.size || !coloured.has(target.getPositionAt(span.start).lineNumber))
  const marks = [...highlights, ...ansi].map(({ start, end, className }) => ({
    range: range(start, end),
    options: { inlineClassName: className, inlineClassNameAffectsLetterSpacing: true },
  }))
  const { levels } = document_.value
  const tints = json.value ? [] : rows.flatMap((row, index) => levels[row] === 'warn' || levels[row] === 'error' ? [{
    range: { startLineNumber: index + 1, startColumn: 1, endLineNumber: index + 1, endColumn: 1 },
    options: { isWholeLine: true, className: `mas-log-line-${levels[row]}`, linesDecorationsClassName: `mas-log-bar-${levels[row]}` },
  }] : [])
  styleSheet.textContent = decoded.value.css
  decorations.set([...tints, ...marks])
  applyLineNumbers()
  followOutput()
}

function applyLineNumbers() {
  const { rows } = shown.value
  view?.updateOptions({ lineNumbers: numbers.value ? line => String((rows[line - 1] ?? line - 1) + 1) : 'off' })
}

function find() {
  view?.focus()
  void view?.getAction('actions.find')?.run()
}

function fold(collapse: boolean) {
  void view?.getAction(collapse ? 'editor.foldLevel2' : 'editor.unfoldAll')?.run()
}

async function writeClipboard(text: string) {
  if (navigator.clipboard) return navigator.clipboard.writeText(text)
  // Plain-HTTP LAN access has no Clipboard API.
  const area = document.createElement('textarea')
  area.value = text
  root.value?.append(area)
  area.select()
  const done = document.execCommand('copy')
  area.remove()
  if (!done) throw new Error('copy failed')
}

async function copy() {
  const selection = view?.getSelection()
  const text = selection && !selection.isEmpty() ? model!.getValueInRange(selection) : shown.value.text
  try {
    await writeClipboard(text)
    copied.value = '已复制'
  } catch {
    copied.value = '复制失败'
  }
  clearTimeout(copiedTimer)
  copiedTimer = setTimeout(() => { copied.value = '' }, 1500)
}

function download() {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([decoded.value.text], { type: 'text/plain;charset=utf-8' }))
  link.download = `${(props.name ?? props.label).replace(/[\\/:*?"<>|]+/gu, '-')}.${json.value ? 'json' : 'log'}`
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

function toggleFullscreen() {
  if (document.fullscreenElement === root.value) void document.exitFullscreen()
  else void root.value?.requestFullscreen()
}

function fullscreenChanged() {
  fullscreen.value = document.fullscreenElement === root.value
}

function toggleFollow() {
  follow.value = !follow.value
  emit('update:autoScroll', follow.value)
  followOutput()
}

onMounted(async () => {
  document.addEventListener('fullscreenchange', fullscreenChanged)
  try {
    monaco = await import('./log-editor')
    if (disposed || !host.value) return
    model = monaco.editor.createModel('', 'plaintext')
    view = monaco.editor.create(host.value, {
      model, ariaLabel: props.label, readOnly: true, domReadOnly: true, automaticLayout: true, theme: 'vs-dark',
      fontFamily: 'Cascadia Mono, Consolas, SFMono-Regular, monospace', fontSize: 12, lineHeight: 18,
      padding: { top: 8, bottom: 8 }, wordWrap: 'on', scrollBeyondLastLine: false,
      lineNumbersMinChars: 3, lineDecorationsWidth: 10, folding: true, showFoldingControls: 'always',
      minimap: { enabled: false }, renderLineHighlight: 'none', hideCursorInOverviewRuler: true,
      guides: { indentation: false, bracketPairs: false }, occurrencesHighlight: 'off', selectionHighlight: false,
      matchBrackets: 'never', bracketPairColorization: { enabled: false },
      renderValidationDecorations: 'off', overviewRulerLanes: 0, links: false, stickyScroll: { enabled: false },
      unicodeHighlight: { ambiguousCharacters: false, invisibleCharacters: false, nonBasicASCII: false },
      scrollbar: { alwaysConsumeMouseWheel: false, verticalScrollbarSize: 10 },
    })
    if (json.value) {
      const element = host.value
      view.onDidContentSizeChange(event => { element.style.height = `${event.contentHeight}px` })
    }
    decorations = view.createDecorationsCollection()
    styleSheet = document.createElement('style')
    host.value.append(styleSheet)
    render()
  } catch {
    view?.dispose()
    model?.dispose()
    styleSheet?.remove()
    view = model = decorations = styleSheet = undefined
    failed.value = true
  } finally {
    if (!disposed) loading.value = false
  }
})

watch(shown, render, { flush: 'post' })
watch(() => props.autoScroll, value => {
  follow.value = value ?? false
  void nextTick(followOutput)
})
watch(wrap, value => view?.updateOptions({ wordWrap: value ? 'on' : 'off' }))
watch(numbers, applyLineNumbers)
onBeforeUnmount(() => {
  disposed = true
  clearTimeout(copiedTimer)
  document.removeEventListener('fullscreenchange', fullscreenChanged)
  view?.dispose()
  model?.dispose()
  styleSheet?.remove()
})
</script>

<template>
  <div ref="root" class="mas-log-view" :class="{ 'is-json': json }" :aria-busy="loading">
    <div class="log-toolbar" role="toolbar" :aria-label="`${label}工具栏`">
      <div v-if="!json" class="log-filters" role="group" aria-label="按级别过滤">
        <button v-for="item in filters" :key="item.id" type="button" :class="`log-filter-${item.id}`"
          :aria-pressed="filter === item.id" @click="filter = item.id">{{ item.text }}</button>
      </div>
      <span class="log-count">共 {{ shown.rows.length.toLocaleString() }} 行</span>
      <div class="log-actions">
        <template v-if="json">
          <button type="button" :disabled="failed" @click="fold(true)">全部折叠</button>
          <button type="button" :disabled="failed" @click="fold(false)">全部展开</button>
        </template>
        <template v-else>
          <button type="button" :disabled="failed" @click="find">查找</button>
          <button type="button" :disabled="failed" :aria-pressed="wrap" @click="wrap = !wrap">自动换行</button>
          <button type="button" :disabled="failed" :aria-pressed="numbers" @click="numbers = !numbers">行号</button>
          <button type="button" :disabled="failed" :aria-pressed="follow" @click="toggleFollow">跟随底部</button>
        </template>
        <button type="button" @click="copy">{{ copied || '复制' }}</button>
        <button type="button" @click="download">导出 .{{ json ? 'json' : 'log' }}</button>
        <button type="button" @click="toggleFullscreen">{{ fullscreen ? '退出全屏' : '全屏' }}</button>
      </div>
    </div>
    <div class="log-body">
      <div v-show="!failed" ref="host" class="log-editor" />
      <p v-if="loading" class="log-loading" role="status">正在打开日志查看器…</p>
      <pre v-else-if="failed" class="log-fallback" tabindex="0" :aria-label="label">{{ shown.text }}</pre>
    </div>
  </div>
</template>

<style scoped>
.mas-log-view { display: flex; flex-direction: column; block-size: var(--log-view-height, min(48dvh, 320px)); min-inline-size: 0; overflow: hidden; background: var(--mas-console); color: var(--mas-console-text); text-align: start; }
.mas-log-view.is-json { block-size: auto; }
.mas-log-view:fullscreen { block-size: 100%; }
.log-toolbar { display: flex; flex: none; flex-wrap: wrap; align-items: center; gap: 4px 10px; padding: 5px 8px; border-block-end: 1px solid rgb(255 255 255 / 12%); font-size: 12px; }
.log-filters, .log-actions { display: flex; flex-wrap: wrap; gap: 2px; }
.log-actions { margin-inline-start: auto; }
.log-count { color: var(--mas-console-muted); }
.log-toolbar button { min-block-size: 24px; padding: 2px 8px; border: 1px solid transparent; border-radius: 4px; background: transparent; color: var(--mas-console-muted); font: inherit; cursor: pointer; }
.log-toolbar button:hover:enabled { background: rgb(255 255 255 / 8%); color: var(--mas-console-text); }
.log-toolbar button[aria-pressed='true'] { border-color: rgb(255 255 255 / 18%); background: rgb(255 255 255 / 12%); color: var(--mas-console-text); }
.log-toolbar button:disabled { opacity: 0.45; cursor: default; }
.log-toolbar .log-filter-warn { color: #e6c26d; }
.log-toolbar .log-filter-error { color: #ff999e; }
.log-body { position: relative; flex: 1; min-block-size: 0; }
.log-editor { block-size: 100%; inline-size: 100%; }
.is-json .log-body { min-block-size: 40px; }
.is-json .log-editor { max-block-size: var(--log-view-max-height, 350px); }
.mas-log-view.is-json:fullscreen .log-editor { block-size: 100% !important; max-block-size: none; }
.log-editor :deep(.monaco-editor-background), .log-editor :deep(.margin) { background: var(--mas-console); }
.log-editor :deep(.mtk1) { color: var(--mas-console-text); }
.log-editor :deep(.line-numbers) { color: var(--mas-console-muted); }
/* Later rules win where two highlights overlap. */
.log-editor :deep(.mas-log-time) { color: var(--mas-console-muted); }
.log-editor :deep(.mas-log-debug) { color: #8c99b1; }
.log-editor :deep(.mas-log-level-info) { color: #80aaff; font-weight: 700; }
.log-editor :deep(.mas-log-level-warn) { color: #ffd479; font-weight: 700; }
.log-editor :deep(.mas-log-level-error) { color: #ff8a90; font-weight: 700; }
.log-editor :deep(.mas-log-source) { color: #9de7f2; }
.log-editor :deep(.mas-log-key) { color: #abc5ff; }
.log-editor :deep(.mas-log-string) { color: #a8e6b8; }
.log-editor :deep(.mas-log-number) { color: #ffc58f; }
.log-editor :deep(.mas-log-literal) { color: #e9baff; }
.log-editor :deep(.mas-log-link) { color: #7fd4e8; text-decoration: underline; text-underline-offset: 2px; }
.log-editor :deep(.mas-log-bad) { color: #ff8a90; }
.log-editor :deep(.mas-log-good) { color: #72ce95; }
.log-editor :deep(.mas-log-line-warn) { background: rgb(230 194 109 / 12%); }
.log-editor :deep(.mas-log-line-error) { background: rgb(242 117 124 / 16%); }
.log-editor :deep(.mas-log-bar-warn) { inline-size: 3px !important; background: #e6c26d; }
.log-editor :deep(.mas-log-bar-error) { inline-size: 3px !important; background: #f2757c; }
.log-loading { position: absolute; inset: 0; margin: 0; padding: 12px 16px; color: var(--mas-console-muted); font-size: 13px; }
.log-fallback { block-size: 100%; max-block-size: var(--log-view-max-height, none); margin: 0; padding: 8px 10px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/18px 'Cascadia Mono', Consolas, monospace; }
</style>
