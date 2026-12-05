import { readonly, ref } from 'vue'
import { act, query } from './api'
import { desktop } from './desktop'

export const consoleLocales = [
  { value: 'zh-CN', label: '简体中文' },
  { value: 'en', label: 'English' },
] as const

type ConsoleLocale = typeof consoleLocales[number]['value']
const storageKey = 'masc.console-locale'
function savedLocale(): ConsoleLocale {
  try { return window.localStorage.getItem(storageKey) === 'en' ? 'en' : 'zh-CN' }
  catch { return 'zh-CN' }
}

const locale = ref<ConsoleLocale>(savedLocale())
export const consoleLocale = readonly(locale)
let localeRevision = 0

export async function loadDesktopLocale() {
  const revision = localeRevision
  const value = await query('settings.desktop-language')
  if (revision === localeRevision && (value === 'en' || value === 'zh-CN')) locale.value = value
}

export async function setConsoleLocale(value: unknown) {
  if (value !== 'en' && value !== 'zh-CN') return
  localeRevision++
  if (desktop) await act('settings.desktop-language.save', { locale: value })
  locale.value = value
  if (!desktop) {
    try { window.localStorage.setItem(storageKey, value) } catch { /* Keep the preference for this session. */ }
  }
}

const english: Record<string, string> = {
  '全局设置': 'Global settings',
  '管理当前 AUTO-MAS 实例的设置': 'Manage settings for this AUTO-MAS instance',
  '外观与语言': 'Appearance and language',
  '服务与访问': 'Server and access',
  '通知': 'Notifications',
  '设置分类': 'Settings categories',
  '插件详情': 'Plugin details',
  '返回插件配置': 'Back to plugin configuration',
  '主题与显示模式': 'Theme and display mode',
  '主题': 'Theme',
  '内置默认': 'Built-in default',
  '显示模式': 'Display mode',
  '浅色': 'Light',
  '深色': 'Dark',
  '跟随系统': 'Follow system',
  '保存外观': 'Save appearance',
  '预览': 'Preview',
  '取消预览': 'Cancel preview',
  '界面语言': 'Interface language',
  '侧栏布局': 'Sidebar layout',
  '此设置保存在当前浏览器或桌面客户端。': 'This preference is saved in this browser or desktop client.',
  'Runtime 连接信息': 'Runtime connection',
  '监听地址': 'Listen address',
  '监听端口': 'Listen port',
  '本机访问地址': 'Local console URL',
  '数据目录': 'Data directory',
  'Desktop 管理': 'Managed by Desktop',
  '启动环境变量': 'Startup environment',
  'Runtime 默认值': 'Runtime default',
  '控制台认证': 'Console authentication',
  '认证设置': 'Authentication',
  '配置控制台认证': 'Configure console authentication',
  '账号密码': 'Username and password',
  '访问令牌': 'Access token',
  '未启用': 'Disabled',
  '通知渠道': 'Notification channels',
  '启用通知插件后，可在这里配置通知渠道。': 'Enable a notification plugin to configure its channel here.',
  'Webhook 通知': 'Webhook notifications',
  '新增 Webhook': 'Add webhook',
  '渠道状态': 'Channel status',
  '发送测试通知': 'Send test notification',
  '渠道': 'Channel',
  '名称': 'Name',
  '启用': 'Enabled',
  '签到汇总': 'Sign-in summary',
  '最新发送': 'Last delivery',
  '最近发送': 'Last delivery',
  '发送时间': 'Delivery time',
  '结果详情': 'Delivery details',
  '仅失败时发送': 'Only send on failure',
  '同时发送游戏社区签到汇总': 'Include community sign-in summaries',
  '测试': 'Test',
  '切换启用': 'Toggle enabled',
  '保存配置': 'Save configuration',
  '重新读取配置': 'Reload configuration',
  '请选择': 'Select an option',
  '提交': 'Submit',
  '查询': 'Search',
  '重试': 'Retry',
  '控制台': 'Console',
  '登录控制台': 'Sign in to the console',
  '自动化控制台': 'Automation console',
  '控制台页面': 'Console pages',
  '工作区': 'Workspace',
  '系统': 'System',
  '扩展': 'Extensions',
  '概览': 'Overview',
  '托管管理': 'Managed tasks',
  '调度中心': 'Scheduler',
  '模拟器管理': 'Emulators',
  '游戏管理': 'Games',
  '计划管理': 'Schedules',
  '运行历史': 'Run history',
  '插件配置': 'Plugin configuration',
  '系统日志': 'System logs',
  '插件市场': 'Plugin market',
  '游戏社区': 'Game community',
  '正在连接服务…': 'Connecting…',
  '正在加载页面…': 'Loading page…',
  '刷新': 'Refresh',
  '刷新数据': 'Refresh data',
  '退出': 'Sign out',
  '退出登录': 'Sign out',
  '登出': 'Sign out',
  '服务已连接': 'Server connected',
  '服务未连接': 'Server disconnected',
  '打开导航': 'Open navigation',
  '关闭导航': 'Close navigation',
  '收起侧栏': 'Collapse sidebar',
  '展开侧栏': 'Expand sidebar',
}

export function tr(text: string) {
  return locale.value === 'en' && Object.hasOwn(english, text) ? english[text] : text
}
