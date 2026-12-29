import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from 'cordis'
import { LoaderConsoleExporter } from './lifecycle-logs.ts'

test('back end lifecycle messages use Cordis formatting and exclude untrusted payloads', async t => {
  const output = t.mock.method(console, 'log', () => {})
  const ctx = new Context()
  try {
    await ctx.use(LoaderConsoleExporter, { colors: false })
    ctx.logger('loader').info('%s component %C', 'apply', 'webui')
    ctx.logger('webui').info('MASuzuran WebUI: http://%s:%d', '[::1]', 5141)
    ctx.logger('hmr').info('Reconciled %d component fiber(s).', 2)
    ctx.logger('hmr').warn('Some module changes require a backend restart.')
    ctx.logger('hmr').warn('Some module changes require a backend restart.', 'private-value')
    ctx.logger('hmr').warn(new Error('private-value'))
    ctx.logger('webui').info('MASuzuran WebUI: http://%s:%d', 'credentials@127.0.0.1', 5141)

    const messages = output.mock.calls.map(({ arguments: [line] }) => String(line))
    assert.equal(messages.length, 4)
    assert.match(messages[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[I\] loader apply component webui$/)
    assert.match(messages[1], /\[I\] webui MASuzuran WebUI: http:\/\/\[::1\]:5141$/)
    assert.match(messages[2], /\[I\] hmr Reconciled 2 component fiber\(s\)\.$/)
    assert.match(messages[3], /\[W\] hmr Some module changes require a backend restart\.$/)
  } finally {
    await ctx.fiber.dispose()
  }
})
