# 技术栈与运行方式

## 仓库与依赖

以下版本用于定位当前代码和发行物。涉及依赖变更、发行兼容或有版本漂移迹象时，核对对应清单和锁文件。

| 项目 | 开发实际入口 |
| --- | --- |
| Node.js 24+、Yarn 4.14.1、TypeScript 6.0.2 | 主仓使用 ESM 和 Yarn `node-modules` 链接方式。Node 直接执行源码入口 `server/main.ts`，由 `server/app.ts` 装配运行时和 HTTP 服务。 |
| Cordis 4.0.0-rc.13 | `server/builtin-loader.ts` 和 `server/builtin-sources.ts` 定义内置插件装配与入口。Loader 为 `@cordisjs/loader` 1.0.0-rc.10，HMR 为 `@cordisjs/hmr` 2.0.0-rc.0。 |
| Schemastery 3.18.0 | `server/schema.ts` 提供配置声明与校验，WebUI 根据插件导出的配置声明渲染表单。 |
| Vue 3.5.46、Element Plus 2.14.8、Vite 8.3.8、`ws` 8.23.0 | `web/main.ts` 挂载 Vue 控制台，`web/App.vue` 管理页面和导航，`web/api.ts` 连接同源 API 与 WebSocket。复用现有组件及样式，对照 `web/main.ts` 确认全局注册范围。 |
| SQLite、MySQL、PostgreSQL、MongoDB | 默认用 Node 内置 `node:sqlite` 保存 `mas.db`。可选驱动由 `storage-mysql`、`storage-postgres` 和 `storage-mongodb` 插件提供。业务插件通过 `mas.database` 访问数据。 |
| `@auto-mas/runtime` | `packages/runtime` 是独立 npm 发行包，默认插件和 SDK 在该包的 dependencies 中声明。该包提供 `auto-masc`（兼容 `auto-mas`）命令、`./desktop` 和 `./environment` 入口。主仓的 `packages/plugins/*` 维护 18 个宿主插件，其余 41 个插件按 ID 各自维护 Git 仓。主仓开发实例读取本机显式登记的仓根。 |
| Node 内置测试运行器、Playwright 1.65.1 | `node --test` 运行仓库测试，`e2e/` 由 Playwright 验证浏览器交互。`playwright.config.ts` 支持用 `MAS_BROWSER_EXECUTABLE` 指定已有浏览器。 |

主仓版本来源包括[根清单](../../../../package.json)、[Yarn 配置](../../../../.yarnrc.yml)、[锁文件](../../../../yarn.lock)和 [Runtime 清单](../../../../packages/runtime/package.json)。

## 开发和验证

| 主仓根目录命令 | 用途 |
| --- | --- |
| `corepack yarn install --immutable` | 按根锁文件安装工作区依赖。 |
| `corepack yarn dev` | 启动支持 Cordis HMR 的后端与 Vite，默认使用回环地址和自动分配的后端端口。Vite 将 `/api` 和 WebSocket 代理到该后端，浏览器地址以终端输出为准。 |
| `corepack yarn dev:server`、`corepack yarn dev:web` | 分别单独启动 HMR 后端或 Vite。单独运行 Vite 时，用 `CORDIS_MAS_WEB_BACKEND` 指定后端。 |
| `corepack yarn build`、`corepack yarn start` | 构建 `dist/web`，再从源码以常规模式启动，默认访问 `http://127.0.0.1:5141`。宿主启动代码和原生扩展修改后重启进程。 |
| `corepack yarn test`、`corepack yarn typecheck` | 运行 Node 测试并检查 `tsconfig.server.json` 所列的服务端和浏览器测试 TypeScript。Vue 变更还需核对 Vite 构建和受影响的浏览器交互。 |
| `corepack yarn playwright install chromium`、`corepack yarn test:browser` | 准备 Chromium 并运行浏览器测试。可用 `MAS_BROWSER_EXECUTABLE` 选择已有浏览器。 |
| `corepack yarn build:packages`、`corepack yarn pack:plugins` | 构建本仓插件、SDK 和 Runtime。需要联合外仓时给构建命令增加 `--from-workspaces`，并在 `release/npm` 生成归档及校验索引。交付涉及包入口或发行资源时验证相应的归档。 |

启动方式默认共用 `~/.cordis-mas`。同一数据目录由一个后端独占，临时验收用独立 `MAS_DATA_DIR` 和 `MAS_PORT`。HMR 优先使用当前源码检出的内置插件。需要验证已安装发行版时使用独立数据目录中的受管 npm 环境，并记录所用版本。[开发文档](../../../../docs/development.md#启动) [启动脚本](../../../../scripts/dev.mjs) [包构建脚本](../../../../scripts/build-packages.mjs)

## Desktop 宿主

Desktop 在独立的 `AUTO-MAS-Cordis-Desktop` 仓库构建。桌面包提供 Electron、Node 和 npm。Runtime 和桌面插件由用户环境独立管理。核对版本时读取数据目录 `environment/state.json` 中的当前环境及其项目锁文件。[Desktop 仓库](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Desktop)

- Electron 主进程通过 `@auto-mas/runtime/desktop` 在子进程启动当前环境的 Runtime。Runtime 提供业务和 WebUI，桌面壳负责窗口、托盘、文件对话框、系统通知和登录启动。
- Runtime 与 Electron 主进程通过私有 IPC 协商启动并交换宿主能力。渲染进程用预加载脚本暴露的 `window.masDesktop` 访问有限能力，浏览器通过同源 Web API 正常工作。业务逻辑留在 Runtime 插件，原生功能在桌面桥接层提供并按平台探测。[Runtime IPC](../../../../server/desktop-host.ts) [WebUI 桥接](../../../../web/desktop.ts)
- 桌面仓用 `npm ci`、`npm start` 启动，用 `npm run package:dir` 生成解包产物，用 `npm run package:desktop` 生成安装产物。测试尚未发布的组合时使用隔离的本地 npm 源与独立数据目录。涉及安装或升级时按桌面仓的 Windows 验收流程检查。[Desktop 开发文档](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Desktop#启动与打包) [Windows 验收](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Desktop/blob/main/.github/workflows/windows-acceptance.yml)
