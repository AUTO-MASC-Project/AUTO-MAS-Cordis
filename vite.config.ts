import { readFile, readdir } from 'node:fs/promises'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { dirname, extname, join } from 'node:path'
import vue from '@vitejs/plugin-vue'
import { defineConfig, loadEnv, type Plugin } from 'vite'

function verificationScripts(): Plugin {
  const sources = new Map<string, URL>(['community-sms-verification', 'miyoushe-verification'].map(name =>
    [`/${name}.js`, new URL(`./web/${name}.ts`, import.meta.url)] as const))
  const compile = async (source: URL) => stripTypeScriptTypes(await readFile(source, 'utf8'))
  return {
    name: 'community-verification-scripts',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const source = sources.get(request.url?.split('?')[0] ?? '')
        if (!source || (request.method !== 'GET' && request.method !== 'HEAD')) return next()
        void compile(source).then(script => {
          response.setHeader('content-type', 'text/javascript; charset=utf-8')
          response.end(request.method === 'HEAD' ? undefined : script)
        }, next)
      })
    },
    async generateBundle() {
      for (const [path, source] of sources) {
        this.emitFile({ type: 'asset', fileName: path.slice(1), source: await compile(source) })
      }
    },
  }
}

/** Blockly's cursors and icons, for the workflow workspaces. */
function blocklyMedia(): Plugin {
  const media = join(dirname(createRequire(import.meta.url).resolve('blockly')), 'media')
  const contentTypes: Record<string, string> = {
    '.svg': 'image/svg+xml', '.cur': 'image/x-icon', '.png': 'image/png', '.gif': 'image/gif',
  }
  return {
    name: 'blockly-media',
    configureServer(server) {
      server.middlewares.use('/blockly-media', (request, response, next) => {
        const name = request.url?.split('?')[0]?.slice(1) ?? ''
        const contentType = contentTypes[extname(name)]
        if (!/^[\w.-]+$/u.test(name) || !contentType) return next()
        void readFile(join(media, name)).then(bytes => {
          response.setHeader('content-type', contentType)
          response.end(bytes)
        }, () => next())
      })
    },
    async generateBundle() {
      for (const name of await readdir(media)) {
        if (!contentTypes[extname(name)]) continue
        this.emitFile({ type: 'asset', fileName: `blockly-media/${name}`, source: await readFile(join(media, name)) })
      }
    },
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')

  return {
    plugins: [vue(), verificationScripts(), blocklyMedia()],
    build: { outDir: 'dist/web', license: { fileName: 'THIRD-PARTY-LICENSES.md' } },
    server: {
      proxy: {
        '/api': { target: env.CORDIS_MAS_WEB_BACKEND || 'http://127.0.0.1:5141', ws: true },
      },
    },
  }
})
