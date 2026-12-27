# 技术栈与运行方式

## 仓库与依赖

版本用于定位当前代码和发行物。涉及依赖变更、发行兼容或版本漂移时，以清单和锁文件为准。

| 项目 | 开发实际入口 |
| --- | --- |
| Node.js 24+、Yarn 4.14.1（corepack）、TypeScript 6.0.2 | ESM，Yarn `node-modules` 链接。Node 直接执行源码入口 `server/main.ts`，`server/app.ts` 装配运行时和 HTTP 服务。安装用 `corepack yarn install --immutable`。 |
| Cordis 4.0.0-rc.13（目前固定） | `server/builtin-loader.ts`、`server/builtin-sources.ts` 定义内置插件装配。Loader `@cordisjs/loader` 1.0.0-rc.10，HMR `@cordisjs/hmr` 2.0.0-rc.0。 |
| Schemastery 3.18.0 | `server/schema.ts` 提供配置声明与校验，WebUI 按声明渲染表单。 |
| Vue 3.5、Element Plus、Vite 8、`ws` | `web/main.ts` 挂载控制台，`web/App.vue` 管理页面和导航，`web/api.ts` 连接同源 API 与 WebSocket。 |
| 数据库 | 默认用 Node 内置 `node:sqlite` 保存 `mas.db`。其他数据库由存储插件提供，业务插件只用 `mas.database`。 |
| `@auto-mas/runtime` | `packages/runtime` 是独立 npm 发行包，默认插件和 SDK 写在它的 `dependencies`。提供 `maszuran` 命令（待实现，现在仍是 `auto-masc` 和 `auto-mas`）和 `./desktop`、`./environment` 入口。主仓 `packages/plugins/*` 维护 19 个宿主插件，其余官方插件按 ID 各自维护 Git 仓。 |
| Node 内置测试运行器、Playwright | 见 `testing` skill。 |

版本来源：[根清单](../../../../package.json)、[Yarn 配置](../../../../.yarnrc.yml)、[锁文件](../../../../yarn.lock)、[Runtime 清单](../../../../packages/runtime/package.json)。

## 开发命令

| 主仓根目录命令 | 用途 |
| --- | --- |
| `corepack yarn dev` | 支持 HMR 的后端加 Vite，浏览器地址以终端输出为准。 |
| `corepack yarn dev:server`、`corepack yarn dev:web` | 单独启动后端或 Vite。单独运行 Vite 时用 `CORDIS_MAS_WEB_BACKEND` 指定后端。 |
| `corepack yarn build`、`corepack yarn start` | 构建 `dist/web` 后从源码常规启动，默认 `http://127.0.0.1:5141`，不开热重载。 |
| `corepack yarn build:packages`、`corepack yarn pack:plugins` | 构建本仓插件、SDK、Runtime 并在 `release/npm` 生成归档。联合外仓时加 `--from-workspaces`。 |

数据目录默认 `~/.cordis-mas`，同一数据目录只能有一个后端。临时验收用独立的 `MAS_DATA_DIR` 和 `MAS_PORT`，不碰日常数据。[开发文档](../../../../docs/getting-started.md#启动)

## Desktop 宿主

Desktop 在独立的 `AUTO-MAS-Cordis-Desktop` 仓库构建，只提供 Electron、Node 和 npm。Runtime 和桌面插件由用户环境管理。核对版本读数据目录里的 `environment/state.json` 和该环境的锁文件。[Desktop 仓库](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Desktop)

- Electron 主进程通过 `@auto-mas/runtime/desktop` 在子进程启动 Runtime。桌面壳只负责窗口、托盘、文件对话框、系统通知和登录启动。
- 两者通过私有 IPC 协商启动并交换宿主能力。渲染进程经 `window.masDesktop` 访问有限能力，浏览器走同源 Web API。业务逻辑留在 Runtime 插件。[Runtime IPC](../../../../server/desktop-host.ts)、[WebUI 桥接](../../../../web/desktop.ts)
- Desktop 只在桌面环境或启动协议变化时发版。
