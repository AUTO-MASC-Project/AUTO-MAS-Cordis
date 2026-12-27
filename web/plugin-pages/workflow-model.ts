export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

export type WorkflowTrigger = { kind: 'manual' | 'schedule' | 'http' | 'run-finished' | 'queue-finished' | 'scheduler-idle' | 'plugin'
  times?: string[]; weekdays?: number[]; name?: string; trigger?: string }
export type WorkflowThread = { id: string; label?: string; trigger: WorkflowTrigger; body: unknown[] }
export type WorkflowVariable = { id: string; name: string; type: 'number' | 'string' | 'boolean' | 'json'; initial: Json }

/** A row of `workflows.list`. The program is executed by the host; both live in the workflow plugin. */
export type Workflow = {
  id: string
  name: string
  revision: number
  enabled: boolean
  program: { revision: 1; variables: WorkflowVariable[]; threads: WorkflowThread[] }
  options?: { stopOnThreadFailure?: boolean; retrigger?: 'skip' | 'queue' }
  editable?: boolean
  running?: boolean
  hooks?: string[]
}

export type WorkflowStatus = 'queued' | 'running' | 'waiting' | 'success' | 'error' | 'cancelled' | 'interrupted' | 'skipped' | 'blocked'

export type WorkflowThreadState = {
  id: string
  label?: string
  trigger: WorkflowTrigger['kind']
  status: 'running' | 'waiting' | 'success' | 'error' | 'cancelled' | 'interrupted'
  error?: string
  logs?: string[]
  payload?: Json
  wait?: { statementId: string; arrived: string; until?: number; event?: boolean; overdue?: boolean }
}

export type WorkflowStep = {
  id: string
  seq: number
  threadId: string
  statementId: string
  kind: string
  label: string
  status: 'running' | 'success' | 'error' | 'cancelled' | 'interrupted'
  taskId?: string
  started: string
  finished?: string
  input?: Json
  output?: Json
  error?: string
  warning?: string
  logs?: string[]
}

export type WorkflowRun = {
  initiator?: { userId?: string; username?: string; token?: { name: string } }
  id: string
  workflowId: string
  revision: number
  name: string
  trigger: WorkflowTrigger['kind']
  status: WorkflowStatus
  started: string
  finished?: string
  error?: string
  threads: WorkflowThreadState[]
  variables?: Record<string, Json>
  definition?: Workflow
  stepList?: WorkflowStep[]
}

export const workflowRoot = '/workflows'
export const workflowEditorRoot = '/workflows/edit'
export const workflowNodesHref = '/workflows/nodes'
export const workflowEditorHref = (id: string) => `${workflowEditorRoot}/${encodeURIComponent(id)}`
export const workflowRunHref = (id: string) => `${workflowRoot}/runs/${encodeURIComponent(id)}`

export const workflowStates = {
  queued: { label: '排队中', type: 'info' },
  running: { label: '执行中', type: 'primary' },
  waiting: { label: '等待中', type: 'primary' },
  success: { label: '成功', type: 'success' },
  error: { label: '失败', type: 'danger' },
  cancelled: { label: '已取消', type: 'info' },
  skipped: { label: '已跳过', type: 'info' },
  interrupted: { label: '已中断', type: 'warning' },
  blocked: { label: '执行受阻', type: 'warning' },
} as const

export const triggerNames: Record<WorkflowTrigger['kind'], string> = {
  manual: '手动', schedule: '定时', http: 'HTTP 请求', 'run-finished': '托管运行结束', 'queue-finished': '队列结束', 'scheduler-idle': '调度空闲', plugin: '插件事件',
}

const weekdayNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

export function describeTrigger(trigger: WorkflowTrigger) {
  if (trigger.kind === 'schedule') {
    const days = trigger.weekdays?.length ? ` ${trigger.weekdays.map(day => weekdayNames[day]).join('、')}` : ''
    return `定时 ${trigger.times?.join('、') ?? ''}${days}`
  }
  if (trigger.kind === 'http') return `HTTP 请求 ${trigger.name ?? ''}`
  if (trigger.kind === 'plugin') return `插件事件 ${trigger.trigger ?? ''}`
  return triggerNames[trigger.kind]
}

export function threadName(thread: { id: string; label?: string }, index: number) {
  return thread.label || `线程 ${index + 1}`
}
