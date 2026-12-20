import { parseArgs } from 'node:util'
import { prepareExternalPlugins } from './external-plugin-archives.mjs'

const { values } = parseArgs({ options: { 'from-workspaces': { type: 'boolean' } } })
// Source checkouts resolve the SDK workspace through its built package exports.
await import('../packages/plugin-sdk/build.mjs')
const plugins = await prepareExternalPlugins({ fromWorkspaces: values['from-workspaces'] })
console.log('Verified ' + plugins.length + ' external plugin archives.')
