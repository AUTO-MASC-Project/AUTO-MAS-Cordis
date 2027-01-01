import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig, type DefaultTheme } from 'vitepress'

const siteRoot = fileURLToPath(new URL('../', import.meta.url))
const repository = 'https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis'
const desktop = 'https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Desktop/releases'

/** 与 GitHub 相同的标题锚点，仓库文档里的 `#21-规则` 这类链接在两边都能用。 */
function slugify(title: string) {
  return title.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '').replace(/ /gu, '-')
}

/** 正文引用自仓库 `docs/` 的页面。 */
const isDocsPage = (page: string) => /^develop\/(?:reference|contracts)\//u.test(page)

/**
 * 「参考」和「契约」页直接引用仓库 `docs/` 里的原文，链接按原文位置书写。
 * 站内有对应页面的改成站内地址，其余的指向仓库。
 */
function resolveDocsLink(href: string, page: string) {
  const match = /^((?:\.\.?\/|[\w-]+\/)*[\w.-]+)(#.*)?$/u.exec(href)
  if (!match || !isDocsPage(page)) return href
  const [, path, hash = ''] = match
  const from = page.startsWith('develop/contracts/') ? 'docs/contracts/' : 'docs/'
  const target = new URL(path, `file:///${from}`).pathname.slice(1)
  const contract = /^docs\/contracts\/([\w-]+)\.md$/u.exec(target)?.[1]
  const reference = /^docs\/([\w-]+)\.md$/u.exec(target)?.[1]
  const local = contract === 'README' ? 'develop/contracts/overview' : contract ? `develop/contracts/${contract}` : `develop/reference/${reference}`
  return existsSync(`${siteRoot}${local}.md`) ? `/${local}${hash}` : `${repository}/blob/master/${target}${hash}`
}

const guide: DefaultTheme.SidebarItem[] = [
  { text: '开始', items: [
    { text: 'MASuzuran 是什么', link: '/guide/' },
    { text: '安装', link: '/guide/install' },
    { text: '配置第一个托管', link: '/guide/first-run' },
  ] },
  { text: '日常使用', items: [
    { text: '游戏与脚本', link: '/guide/adapters' },
    { text: '运行环境', link: '/guide/environment' },
    { text: '调度队列', link: '/guide/queues' },
    { text: '计划表', link: '/guide/plans' },
    { text: '通知', link: '/guide/notifications' },
    { text: '运行历史与日志', link: '/guide/history' },
  ] },
  { text: '更多功能', items: [
    { text: '工作流', link: '/guide/workflows' },
    { text: '游戏社区', link: '/guide/community' },
    { text: '桌面分身', link: '/guide/desktop-session' },
    { text: '接入 AI 助手', link: '/guide/mcp' },
  ] },
  { text: '管理', items: [
    { text: '插件与更新', link: '/guide/plugins' },
    { text: '远程访问', link: '/guide/remote-access' },
    { text: '账号与权限', link: '/guide/accounts' },
    { text: '备份与旧版导入', link: '/guide/data' },
    { text: '常见问题', link: '/guide/faq' },
  ] },
]

const develop: DefaultTheme.SidebarItem[] = [
  { text: '入门', items: [
    { text: '架构与概念', link: '/develop/' },
    { text: '写第一个插件', link: '/develop/quick-start' },
    { text: '用 AI 写插件', link: '/develop/with-ai' },
  ] },
  { text: '编写插件', items: [
    { text: '生命周期与依赖', link: '/develop/lifecycle' },
    { text: '配置声明', link: '/develop/config' },
    { text: '页面与操作', link: '/develop/pages' },
    { text: '数据、文件与网络', link: '/develop/services' },
    { text: '发布插件', link: '/develop/publish' },
  ] },
  { text: '教程', items: [
    { text: '通知渠道', link: '/develop/notification-channel' },
    { text: '专项适配', link: '/develop/adapter' },
  ] },
  { text: '契约', collapsed: true, items: [
    { text: '契约总纲', link: '/develop/contracts/overview' },
    { text: '运行上报', link: '/develop/contracts/run-reporting' },
    { text: 'C1 配置隔离', link: '/develop/contracts/isolation' },
    { text: 'C2 声明式界面', link: '/develop/contracts/ui' },
    { text: 'C3 启动目标', link: '/develop/contracts/targets' },
    { text: 'C4 通知', link: '/develop/contracts/notifications' },
    { text: 'C5 凭据', link: '/develop/contracts/credentials' },
    { text: 'C6 选项源', link: '/develop/contracts/options' },
    { text: 'C7 计划表', link: '/develop/contracts/plans' },
    { text: 'C8 脚本程序', link: '/develop/contracts/installations' },
    { text: 'C9 权限等级', link: '/develop/contracts/access' },
    { text: 'C10 访问令牌', link: '/develop/contracts/tokens' },
    { text: 'C11 能力清单', link: '/develop/contracts/capabilities' },
    { text: 'C12 网络访问', link: '/develop/contracts/network' },
    { text: 'C13 日志', link: '/develop/contracts/logging' },
    { text: '工作流节点', link: '/develop/contracts/workflow-nodes' },
    { text: '依赖声明', link: '/develop/contracts/dependencies' },
  ] },
  { text: '参考', collapsed: true, items: [
    { text: '启动与环境变量', link: '/develop/reference/getting-started' },
    { text: '插件开发细则', link: '/develop/reference/plugin-development' },
    { text: '运行与调度', link: '/develop/reference/scheduling' },
    { text: '数据库', link: '/develop/reference/database' },
    { text: '主题', link: '/develop/reference/themes' },
    { text: '构建与发布', link: '/develop/reference/build-and-release' },
    { text: '验证与验收', link: '/develop/reference/testing' },
  ] },
]

export default defineConfig({
  lang: 'zh-CN',
  title: 'MASuzuran',
  description: '游戏脚本多账号管理与调度。用户指南和插件开发文档。',
  srcExclude: ['README.md'],
  cleanUrls: true,
  lastUpdated: true,
  head: [['link', { rel: 'icon', href: '/avatar.jpg', type: 'image/jpeg' }]],
  markdown: {
    anchor: { slugify },
    toc: { slugify },
    headers: { slugify },
    languageAlias: { caddyfile: 'nginx' },
    config(md) {
      // 引用的原文里有 `<来源>` 这类占位写法，不是 HTML 标签，按文字显示。
      for (const rule of ['html_inline', 'html_block']) {
        const render = md.renderer.rules[rule]!
        md.renderer.rules[rule] = (tokens, index, options, env, self) => isDocsPage(env.relativePath ?? '')
          ? md.utils.escapeHtml(tokens[index].content) : render(tokens, index, options, env, self)
      }
      md.core.ruler.push('docs-links', state => {
        const page = (state.env as { relativePath?: string }).relativePath ?? ''
        for (const block of state.tokens) for (const token of block.children ?? []) {
          const href = token.type === 'link_open' && token.attrGet('href')
          if (href) token.attrSet('href', resolveDocsLink(href, page))
        }
      })
    },
  },
  themeConfig: {
    logo: '/avatar.jpg',
    nav: [
      { text: '使用指南', link: '/guide/', activeMatch: '^/guide/' },
      { text: '插件开发', link: '/develop/', activeMatch: '^/develop/(?!contracts|reference)' },
      { text: '契约', link: '/develop/contracts/overview', activeMatch: '^/develop/contracts/' },
      { text: '下载', link: desktop },
    ],
    sidebar: { '/guide/': guide, '/develop/': develop },
    socialLinks: [{ icon: 'github', link: repository, ariaLabel: 'GitHub 仓库' }],
    outline: { level: [2, 3], label: '本页内容' },
    docFooter: { prev: '上一篇', next: '下一篇' },
    lastUpdated: { text: '最后更新' },
    darkModeSwitchLabel: '外观',
    lightModeSwitchTitle: '切换到浅色',
    darkModeSwitchTitle: '切换到深色',
    sidebarMenuLabel: '目录',
    returnToTopLabel: '回到顶部',
    skipToContentLabel: '跳到正文',
    externalLinkIcon: true,
    notFound: { title: '找不到页面', quote: '地址可能已经变了，可以用搜索找找看。', linkLabel: '回到首页', linkText: '回到首页' },
    footer: { message: '以 AGPL-3.0 协议开源。MASuzuran 只调度用户自行安装的第三方脚本。' },
    search: { provider: 'local', options: {
      translations: {
        button: { buttonText: '搜索', buttonAriaLabel: '搜索文档' },
        modal: { displayDetails: '显示详细内容', resetButtonTitle: '清空', backButtonTitle: '关闭', noResultsText: '没有找到',
          footer: { selectText: '打开', navigateText: '切换', closeText: '关闭' } },
      },
      miniSearch: {
        // 默认按空格分词，中文整句会变成一个词。这里会被序列化到浏览器里运行，不能引用外部变量。
        options: { tokenize: (text: string) => [...new Intl.Segmenter('zh', { granularity: 'word' }).segment(text)]
          .filter(part => part.isWordLike).map(part => part.segment.toLowerCase()) },
        searchOptions: { combineWith: 'AND', prefix: true, fuzzy: false, boost: { title: 4, titles: 2 } },
      },
    } },
  },
})
