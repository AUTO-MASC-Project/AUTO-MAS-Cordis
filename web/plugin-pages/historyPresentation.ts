export const runStatuses = {
  running: { label: '运行中', type: 'primary' },
  success: { label: '成功', type: 'success' },
  error: { label: '失败', type: 'danger' },
  cancelled: { label: '已取消', type: 'info' },
} as const

export type RunStatus = keyof typeof runStatuses
/** Who started a run by hand. */
export type Initiator = { userId?: string; username?: string; token?: { name: string } }
export const initiatorText = ({ username, token }: Initiator) => `${username ?? '本机管理员'}${token ? `（令牌「${token.name}」）` : ''}`
export type RunSummary = { id: string; name: string; status: RunStatus; started: string; finished?: string; error?: string }

const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' })
const timeFormat = new Intl.DateTimeFormat('zh-CN', { timeStyle: 'medium', hourCycle: 'h23' })

export function formatRunDate(value: string) {
  return Number.isFinite(Date.parse(value)) ? dateFormat.format(new Date(value)) : value
}

export function formatRunTime(value: string) {
  return Number.isFinite(Date.parse(value)) ? timeFormat.format(new Date(value)) : value
}

export function historyDay(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${String(date.getFullYear()).padStart(4, '0')}-${month}-${day}`
}

export const historyCalendar = {
  year: { format: 'YYYY', label: '选择年份' },
  month: { format: 'YYYY-MM', label: '选择月份' },
  date: { format: 'YYYY-MM-DD', label: '选择日期' },
} as const
export type HistoryCalendarMode = keyof typeof historyCalendar
export type HistoryPeriod = 'all' | 'today' | 'yesterday' | 'threeDays' | 'week' | 'recentMonth' | HistoryCalendarMode

export function historyRange(period: HistoryPeriod, today: Date, chosen: string) {
  if (period === 'all') return {}
  const start = new Date(today)
  start.setHours(0, 0, 0, 0)
  const end = new Date(start)
  const days = { today: 1, yesterday: 1, threeDays: 3, week: 7, recentMonth: 30 }
  if (period === 'year' || period === 'month' || period === 'date') {
    const [year, month = 1, day = 1] = chosen.split('-').map(Number)
    if (!year) return {}
    start.setFullYear(year, month - 1, day)
    end.setTime(start.getTime())
    if (period === 'year') end.setFullYear(year + 1)
    else if (period === 'month') end.setMonth(month)
    else end.setDate(day + 1)
  } else if (period === 'yesterday') {
    start.setDate(start.getDate() - 1)
  } else {
    start.setDate(start.getDate() - days[period] + 1)
    end.setDate(end.getDate() + 1)
  }
  start.setHours(0, 0, 0, 0)
  end.setHours(0, 0, 0, 0)
  return { from: start.toISOString(), before: end.toISOString() }
}
