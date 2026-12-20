import { parseArgs } from 'node:util'
import { builtinPackageName, officialPluginIds } from '../server/builtin-sources.ts'

const usage = [
  'corepack yarn plugin:version <官方插件 ID 或 npm 包名> <版本号或 latest>',
  'corepack yarn plugin:version --apply <预检 ID>',
  'corepack yarn plugin:version --rollback --confirm',
  '可选参数 --url <WebUI 地址>。回退会切换整套程序，数据库和配置仍为当前版本。',
].join('\n')

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    url: { type: 'string' }, apply: { type: 'string' }, rollback: { type: 'boolean' }, confirm: { type: 'boolean' },
  } })
  const server = new URL(values.url ?? process.env.MASC_WEBUI_URL ?? 'http://127.0.0.1:5141')
  if (server.username || server.password || server.pathname !== '/' || server.search || server.hash ||
      (server.protocol !== 'https:' && !(server.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(server.hostname)))) {
    throw new Error('请输入本机 WebUI 地址或 HTTPS 地址')
  }
  async function action(id, input) {
    const token = process.env.MAS_TOKEN
    const response = await fetch(new URL('/api/ui/v1/actions', server), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1_800_000),
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ id, input }),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`)
    return result.data
  }

  if (values.rollback) {
    if (values.apply !== undefined || positionals.length || !values.confirm) throw new Error(usage)
    const result = await action('market.rollback-environment', { confirmed: true })
    console.log(result.message)
  } else if (values.apply !== undefined) {
    if (values.confirm || positionals.length || !values.apply) throw new Error(usage)
    const result = await action('market.apply', { id: values.apply, confirmed: true })
    console.log(result.message)
  } else {
    const [id, version] = positionals
    if (!id || !version || positionals.length !== 2 || values.confirm || version === 'bundled') throw new Error(usage)
    const name = officialPluginIds.includes(id) ? builtinPackageName(id) : id
    const plan = await action('market.preview', { changes: { [name]: version } })
    for (const { name, before, after, reason } of plan.changes) {
      console.log(`${name}  ${before ?? '未安装'} → ${after ?? '卸载'}${reason ? '（' + reason + '）' : ''}`)
    }
    for (const warning of plan.warnings) console.warn(warning)
    if (plan.errors.length) throw new Error(plan.errors.join('\n'))
    if (plan.changes.length) console.log(`核对变更后，在同一实例使用 --apply ${plan.id} 确认应用。`)
    else console.log('版本已符合要求。')
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
