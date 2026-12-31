import type { Context } from 'cordis'
import { adminLevel, operatorLevel } from './access-policy.ts'
import type { AccessLevel, AccessPrincipal, AccessService } from './access.ts'
import { primaryAccountId, type WebAuth } from './auth.ts'
import { field, text, ui } from './features.ts'
import type { Component, Field, Input, Page } from './ui.ts'
import { textParams } from './operations.ts'

/** Pages and operations for access tokens (docs/contracts/tokens.md §2.3–2.5). */

export const ownTokensPath = '/my-tokens'
const lifetimes = [
  { value: '30', label: '30 天' }, { value: '90', label: '90 天' }, { value: '365', label: '1 年' },
  { value: 'never', label: '长期有效', description: '直到撤销或修改登录密码' },
]

const everyone = [
  '拿到令牌的人能做这个账号能做的事，包括修改设置和启动任务。不要把它发给别人，也不要写进公开的文件。',
  '把令牌交给 Agent 后，它读到的账号名称、设置、日志等内容会发送给对应的 AI 服务商。',
  '日志、通知和网页里的文字可能诱导 Agent 做你没有要求的事。',
  '用局域网 HTTP 地址访问时，令牌明文传输。跨设备使用请配置 HTTPS。',
]
const operators = ['它能操作所有游戏账号、队列和设备，可能打断正在进行的任务。']
const administrators = [
  '等于交出运行 MASuzuran 的 Windows 账号。它能安装插件、设置前后脚本，这些代码不受隔离，可以读写这个 Windows 账号能访问的全部文件。',
  '等级限制只能防止误操作，拦不住恶意代码。能在主机上执行代码，就可能读到其他凭据并取得更高权限。怀疑泄露时，除了撤销令牌，还要检查插件、节点和脚本，并更换密码与 MAS_TOKEN。',
  '它能修改其他登录账号的等级和授权。',
  '删除历史等操作无法撤销，备份恢复也只会新增条目。操作前先备份。',
]
const owner = '建议改为单独建一个 4 级账号给 Agent 使用，不要用超级管理员账号签发。'
const lines = (items: readonly string[]) => items.map(item => `• ${item}`).join('\n')

/** Shown when an account with working tokens is about to become an administrator. */
export const raiseWarning = administrators.join('')

const acknowledgement = (level?: AccessLevel) =>
  field('acknowledged', '我已了解：持有这个令牌的程序可以控制整台主机', { kind: 'boolean', default: false, level })

function issueFields(confirm?: Field): Field[] {
  return [
    field('name', '令牌名称', { required: true, maxLength: 64, hint: '写明用在哪里，例如「书房电脑的 Agent」。每个程序用一个令牌，方便单独撤销。' }),
    field('lifetime', '有效期', { kind: 'select', options: lifetimes, default: '90', required: true }),
    field('password', '你的登录密码', { kind: 'password', required: true, hint: '确认是你本人在签发。' }),
    ...confirm ? [confirm] : [],
  ]
}

const listing = (title: string, queryInput?: Input): Component => ({
  type: 'table', title, query: 'tokens.list', queryInput,
  columns: [{ key: 'name', label: '名称' }, { key: 'status', label: '状态' }, { key: 'reach', label: '范围' }, { key: 'expires', label: '有效期至' },
    { key: 'used', label: '最近使用' }, { key: 'from', label: '来源' }, { key: 'created', label: '签发' }],
  rowActions: [{ id: 'tokens.revoke', label: '撤销', confirm: '撤销后使用它的程序立即无法访问，不能恢复。' }],
})

/** Everything about the tokens of one login account on its page for administrators. */
export function tokenAccountWidgets(userId: string, level: AccessLevel): Component[] {
  const warnings = [...everyone, ...level >= operatorLevel ? operators : [], ...level >= adminLevel ? administrators : []]
  return [
    { type: 'form', tab: '令牌', dialog: true, title: '签发访问令牌', action: 'tokens.issue', fixed: { userId }, submitLabel: '签发令牌', result: true,
      text: '令牌的权限就是这个账号的权限。原文只在签发后显示一次，请立即保存。', fields: issueFields(level >= adminLevel ? acknowledgement() : undefined) },
    { ...listing('访问令牌', { userId }), tab: '令牌' },
    { type: 'text', tab: '令牌', collapsed: true, title: '签发前请了解', text: lines(warnings) },
  ]
}

/** The switch for all tokens. */
export const tokenSwitch = (auth: WebAuth): Component => ({
  type: 'form', title: '访问令牌', action: 'tokens.switch', submitLabel: '保存', initial: { enabled: auth.tokens.enabled },
  fields: [field('enabled', '允许使用访问令牌', { kind: 'boolean', hint: '关闭后全部令牌立即停用，重新打开后恢复。' })],
})

export function registerTokenPages(ctx: Context, auth: WebAuth, access: AccessService) {
  /** The desktop window signs in without an account and acts for the owner of the host. */
  const self = (actor?: AccessPrincipal) => actor?.userId ?? primaryAccountId
  /** The account whose tokens are meant: the caller's own, or one below the caller's level. */
  function target(userId: unknown, actor?: AccessPrincipal) {
    const own = self(actor)
    if (userId === undefined || userId === own) return own
    if (typeof userId !== 'string' || !auth.account(userId) || !access.manages(actor, access.accountLevel(userId))) {
      throw new Error('只能管理自己和等级低于自己的账号的令牌')
    }
    return userId
  }
  const time = (value?: string) => value && new Date(value).toLocaleString('zh-CN', { hour12: false })

  const page: Page = {
    id: 'my-tokens', path: ownTokensPath, title: '访问令牌', icon: 'tokens', level: 2, links: [{ label: '操作记录', href: '/my-tokens/records' }],
    description: '让 Agent 和脚本以你的账号访问。令牌能做的事与你登录后完全相同，权限改变时立即跟着改变。',
    components: [
      { type: 'form', dialog: true, title: '签发访问令牌', action: 'tokens.issue', submitLabel: '签发令牌', result: true,
        text: '原文只在签发后显示一次，请立即保存。', fields: issueFields(acknowledgement(adminLevel)) },
      listing('我的令牌'),
      { type: 'text', collapsed: true, title: '签发前请了解', text: lines(everyone) },
      { type: 'text', collapsed: true, title: '管家账号另外注意', level: operatorLevel, text: lines(operators) },
      { type: 'text', collapsed: true, title: '管理员账号另外注意', level: adminLevel, text: lines(administrators) },
      { type: 'text', collapsed: true, title: '超级管理员建议', level: 5, text: owner },
    ],
  }
  ui(ctx).scope(ctx, page, {
    'tokens.list': (input, actor) => {
      const userId = target(input.userId, actor)
      const level = access.accountLevel(userId)
      return auth.tokens.list(userId).map(token => ({
        id: token.id, name: token.name,
        status: token.expired ? '已到期' : !auth.tokens.enabled ? '已全部停用' : '有效',
        reach: level >= adminLevel ? '可控制整台主机' : '仅限账号权限',
        expires: time(token.expiresAt) ?? '长期有效', used: time(token.lastUsedAt) ?? '尚未使用', from: token.lastUsedFrom ?? '',
        created: `${time(token.createdAt)} · ${auth.account(token.createdBy)?.username ?? '已移除的账号'}`,
      }))
    },
  }, {
    'tokens.issue': async (input, actor) => {
      const userId = target(input.userId, actor)
      const name = text(input, 'name', '令牌名称')
      if (name.length > 64) throw new Error('令牌名称最多 64 个字符')
      const lifetime = lifetimes.find(item => item.value === (input.lifetime ?? '90'))
      if (!lifetime) throw new Error('请选择有效期')
      if (access.accountLevel(userId) >= adminLevel && input.acknowledged !== true) throw new Error('请先阅读并确认管理员令牌的风险')
      if (access.accountLevel(userId) < 2) throw new Error('1 级账号不能使用访问令牌')
      await auth.confirmPassword(self(actor), input.password)
      // The level may have been raised while the password was checked.
      if (access.accountLevel(userId) >= adminLevel && input.acknowledged !== true) throw new Error('账号等级已改变，请重新签发')
      const { value } = await auth.tokens.issue({ userId, name, days: lifetime.value === 'never' ? undefined : Number(lifetime.value), createdBy: self(actor) })
      return value
    },
    'tokens.revoke': async (input, actor) => {
      const id = text(input, 'id', '令牌')
      const userId = auth.tokens.owner(id)
      if (!userId) throw new Error('令牌不存在或已撤销')
      target(userId, actor)
      await auth.tokens.revoke(id)
    },
    'tokens.switch': async input => {
      if (typeof input.enabled !== 'boolean') throw new Error('请选择是否允许使用访问令牌')
      await auth.tokens.setEnabled(input.enabled)
    },
  }, {
    level: 2,
    // The page of a login account shows and issues its tokens as well.
    shared: ['tokens.list', 'tokens.issue', 'tokens.revoke', 'tokens.switch'],
    actions: { 'tokens.issue': { level: 2, interactive: true }, 'tokens.switch': { level: 5, interactive: true } },
    operations: {
      'tokens.list': { name: '列出访问令牌', description: '令牌的名称、状态和最近使用时间，不包含原文。', params: textParams({}, { userId: '登录账号 ID，留空看自己的' }) },
      'tokens.issue': { name: '签发访问令牌', effect: 'host' },
      'tokens.revoke': { name: '撤销访问令牌', description: '使用这个令牌的程序立即无法访问，不能恢复。撤销当前使用的令牌会断开自己。', params: textParams({ id: '令牌 ID' }) },
      'tokens.switch': { name: '启停全部访问令牌' },
    },
    forms: { 'tokens.issue': issueFields(field('acknowledged', '了解风险', { kind: 'boolean' })) },
  })
}
