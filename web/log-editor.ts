import 'monaco-editor/nls/lang/zh-cn.js'
import 'monaco-editor/features/codicon/register.js'
import 'monaco-editor/editor/browser/coreCommands.js'
import 'monaco-editor/editor/contrib/clipboard/browser/clipboard.js'
import 'monaco-editor/editor/contrib/contextmenu/browser/contextmenu.js'
import 'monaco-editor/editor/contrib/find/browser/findController.js'
import 'monaco-editor/editor/contrib/folding/browser/folding.js'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'

export { editor, Range } from 'monaco-editor/editor/editor.api.js'

const scope = globalThis as typeof globalThis & { MonacoEnvironment?: { getWorker?: () => Worker } }
scope.MonacoEnvironment ??= { getWorker: () => new EditorWorker() }
