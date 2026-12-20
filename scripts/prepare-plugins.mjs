import { parseArgs } from 'node:util'
import { prepareExternalPlugins, promoteExternalLock } from './external-plugin-archives.mjs'

const { values } = parseArgs({ options: { 'from-workspaces': { type: 'boolean' }, promote: { type: 'boolean' } } })
// Source checkouts resolve the SDK workspace through its built package exports.
await import('../packages/plugin-sdk/build.mjs')
if (values.promote && values['from-workspaces']) throw new Error('Local workspace builds cannot be promoted')
const plugins = await prepareExternalPlugins({ fromWorkspaces: values['from-workspaces'] })
if (values.promote) await promoteExternalLock(plugins)
console.log(`Verified ${plugins.length} external plugin archives${values.promote ? ' and updated the release locks' : ''}.`)
