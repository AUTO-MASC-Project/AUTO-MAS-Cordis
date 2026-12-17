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
  'Runtime 监听配置': 'Runtime listener',
  '监听地址': 'Listen address',
  '仅监听 IPv6': 'IPv6 only',
  '127.0.0.1 和 ::1 仅本机可访问。0.0.0.0 监听所有 IPv4 网卡，:: 监听所有 IPv6 网卡。': '127.0.0.1 and ::1 allow local access only. 0.0.0.0 listens on all IPv4 interfaces, and :: listens on all IPv6 interfaces.',
  '仅在监听地址为 :: 时生效。关闭后可在支持双栈的系统上同时接受 IPv4 和 IPv6 连接。': 'Applies when the listen address is ::. Turn this off to accept both IPv4 and IPv6 connections on systems that support dual-stack sockets.',
  '起始端口': 'Starting port',
  '后续尝试端口数': 'Additional ports to try',
  'HTTPS 反代地址': 'HTTPS reverse proxy origin',
  '保存监听配置': 'Save listener settings',
  '填 0 由系统分配空闲端口。': 'Enter 0 to let the system choose an available port.',
  '例如 3 表示起始端口被占用时，依次尝试后面 3 个端口。': 'For example, 3 tries the next three ports if the starting port is in use.',
  '经 Caddy、Nginx 等反向代理访问时使用的地址，每行一个，例如 https://mas.example.com。留空关闭。HTTPS 证书由反向代理负责，并请将后续尝试端口数设为 0 以固定上游端口。': 'Origins used through a reverse proxy such as Caddy or Nginx, one per line, for example https://mas.example.com. Leave blank to turn this off. The reverse proxy handles HTTPS certificates; set additional ports to 0 so the upstream port stays fixed.',
  '监听端口': 'Listen port',
  '本机访问地址': 'Local console URL',
  '当前访问地址': 'Current console URLs',
  '范围': 'Scope',
  '地址': 'URL',
  '本机': 'This device',
  '局域网': 'Local network',
  '域名': 'Domain',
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
  '计划': 'Plans',
  '新建计划': 'New plan',
  '按游戏日覆盖托管和账号的设置，绑定到账号、托管或队列后在运行时生效。': 'Override script and account settings by game day. Bind a plan to an account, script or queue to apply it at run time.',
  '正在加载计划…': 'Loading plans…',
  '尚未保存计划。': 'No plans saved yet.',
  '周期': 'Cycle',
  '今天': 'Today',
  '绑定': 'Bindings',
  '未绑定': 'Not bound',
  '已复制计划': 'Plan copied',
  '删除计划': 'Delete plan',
  '当前没有可使用计划的专项。': 'No adapter offers plannable settings.',
  '专项': 'Adapter',
  '计划名称': 'Plan name',
  '创建并编辑': 'Create and edit',
  '有未保存的修改': 'Unsaved changes',
  '放弃修改': 'Discard changes',
  '计划设置': 'Plan settings',
  '字段': 'Field',
  '+ 指定日期': '+ Specific date',
  '当天运行': 'Runs that day',
  '继承': 'Inherited',
  '计划有未保存的修改，确定离开？': 'The plan has unsaved changes. Leave anyway?',
  '自动（{name}）': 'Automatic ({name})',
  '自动（第一个绑定它的托管）': 'Automatic (first bound script)',
  '说明': 'Note',
  '该专项没有可在计划中设置的字段。': 'This adapter has no fields that can be planned.',
  '基本信息': 'Basics',
  '每天相同': 'Same every day',
  '按星期': 'By weekday',
  '轮换': 'Rotation',
  '轮换天数': 'Rotation length',
  '今天是第几天': 'Today is day',
  '选项参照托管': 'Options from script',
  '选项（如关卡、配置）按这个托管已保存的设置读取。': 'Options such as stages or profiles are read with this script’s saved settings.',
  '绑定情况': 'Bindings',
  '在账号、托管或队列的编辑页选择此计划。多个计划同时生效时，账号优先于托管，托管优先于队列。': 'Choose this plan on the account, script or queue editor. When several plans apply, account beats script and script beats queue.',
  '按已保存的计划列出未来 7 个游戏日的有效值。选择账号时合并它的全部计划。': 'Effective values of the saved plan for the next 7 game days. Choosing an account merges all of its plans.',
  '只看本计划': 'This plan only',
  '不运行': 'Does not run',
  '运行': 'Runs',
  '沿用托管和账号的设置': 'Uses the script and account settings',
  '导入': 'Import',
  '该专项没有提供导入方式。': 'This adapter offers no import.',
  '确定': 'OK',
  '清除覆盖': 'Clear override',
  '读取的托管': 'Script to read',
  '账号（可选）': 'Account (optional)',
  '导入到': 'Import into',
  '替换本计划的设置': 'Replace this plan’s settings',
  '同时绑定': 'Also bind',
  '不绑定': 'Do not bind',
  '托管': 'Script',
  '账号': 'Account',
  '请先创建该专项的托管。': 'Create a script of this adapter first.',
  '计划已保存': 'Plan saved',
  '请先保存或放弃修改，再导入': 'Save or discard your changes before importing',
  '计划表': 'Plan',
  '队列计划': 'Queue plans',
  '指定星期（按各游戏的游戏日）': 'Weekdays (by each game’s game day)',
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
  '返回': 'Back',
  '正在上传': 'Uploading',
  '已上传': 'Uploaded',
  '关闭导航': 'Close navigation',
  '收起侧栏': 'Collapse sidebar',
  '展开侧栏': 'Expand sidebar',
  '固定侧栏': 'Pin sidebar',
  '收起后鼠标悬停在侧栏上会自动展开。': 'When collapsed, the sidebar expands while the pointer is over it.',
  '刷新选项': 'Refresh options',
  '正在刷新选项…': 'Refreshing options…',
  '{value}（当前选项中没有）': '{value} (not in the current options)',
  '选项可能不是最新：{message}': 'The options may be out of date: {message}',
  '（{time} 读取）': ' (read at {time})',
  '无法读取选项：{message}': 'Could not read the options: {message}',
  '已保存的「{value}」不在当前选项中，保存时会保留。': 'The saved value "{value}" is not in the current options; it is kept when you save.',
  '「{value}」不在当前选项中，请重新选择。': '"{value}" is not in the current options; choose another value.',
  '未知原因': 'unknown reason',
  '未知错误': 'unknown error',
}

export function tr(text: string) {
  return locale.value === 'en' && Object.hasOwn(english, text) ? english[text] : text
}

/** Translates `template` and fills its `{name}` placeholders, which are not translated. */
export function trf(template: string, values: Record<string, string>) {
  return tr(template).replace(/\{(\w+)\}/gu, (match, name: string) => Object.hasOwn(values, name) ? values[name] : match)
}
