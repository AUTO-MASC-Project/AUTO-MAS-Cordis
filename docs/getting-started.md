# 启动与运行配置

## 启动

需要 Node.js 24。以下命令在仓库根目录运行。如果当前分支的插件尚未发布，先按[构建发行版和 npm 包](build-and-release.md#构建发行版和-npm-包)中的联合构建说明准备全部外仓，第二行使用 `corepack yarn prepare:plugins --from-workspaces`。

```sh
corepack yarn install --immutable
corepack yarn prepare:plugins
corepack yarn build
npm start
```

浏览器入口为 `http://127.0.0.1:5141`。首次启动或修改正式版前端资源后执行 `npm run build`，日常基准测试直接运行 `npm start`。正式版默认使用 `~/.cordis-mas` 并输出 Cordis Loader 的组件应用、重载和卸载日志。关掉浏览器窗口后，后端继续调度。

开发时运行 `npm run dev`，打开终端给出的 Vite 地址（默认 `http://127.0.0.1:5173`）。这条命令同时启动 Vite 和启用 Cordis HMR 的后端，并把同源 API 和 WebSocket 代理到 Runtime 实际绑定的地址。Runtime 使用全局监听配置，启动时可用环境变量覆盖。只调试后端可运行 `npm run dev:server`。已有后端时，可运行 `npm run dev:web` 单独启动 Vite，并用 `CORDIS_MAS_WEB_BACKEND` 指定代理地址。

`npm start`、`npm run dev` 和 `npm run dev:server` 默认共用 `~/.cordis-mas`。同一数据目录由一个后端独占，切换启动方式时先退出旧后端。需要同时运行两套配置时，用 `MAS_DATA_DIR` 显式指定另一份数据目录。旧版开发数据可通过指定 `~/.cordis-mas-dev` 继续访问。

「插件管理」中的「插件热重载」（`hmr`） 在 `npm run dev` 和 `npm run dev:server` 下默认启用，在 `npm start` 下默认停用。手动启停只影响当前启动模式。HMR 的监听、重载和异常提示使用与 Loader 相同的 Cordis 控制台日志格式，WebUI 监听地址由 `webui` 日志输出。终端默认显示 `info` 及以上的日志，加 `--log-level debug` 可看到全部细节，例如 `npm run dev -- --log-level debug`。

保存 `server/` 下发行版插件或开发数据目录 `plugins/` 下的本地、市场插件及其模块依赖，Cordis 会重新应用受影响的组件并保留已保存的配置。监听支持 JavaScript、Node.js 可直接运行的 TypeScript 和 JSON。任务或插件配置变更进行中时，重载会延后。开发本地插件时，可在 `plugins/` 下直接维护源码并登记入口。宿主启动代码及原生扩展的变更需要重启。市场包更换登记入口时需要重新安装该包。 [Cordis HMR 机制](https://github.com/cordiverse/cordis/releases/tag/v4.0.0-rc.13)

桌面端在 AUTO-MAS-Cordis-Desktop 项目独立构建和发行。桌面壳通过 `@auto-mas/runtime/desktop` 启动已安装的 Runtime，并通过私有 IPC 提供托盘、通知和开机启动。浏览器服务也可单独运行。 [桌面项目](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Desktop)

## 环境变量与认证

| 环境变量 | 作用 |
| --- | --- |
| `MAS_HOST`、`MAS_PORT` | 覆盖全局设置中的监听地址和起始端口。`MAS_PORT=0` 由操作系统选端口 |
| `MAS_PORT_RANGE` | 覆盖起始端口占用后继续尝试的端口数。显式设置 `MAS_PORT` 时，省略此变量表示固定端口 |
| `MAS_IPV6_ONLY` | 监听地址为 `::` 时，`1` 仅接受 IPv6，`0` 在系统支持时同时接受 IPv4 和 IPv6 |
| `MAS_DATA_DIR` | SQLite 和本地插件目录，可以显式指定独立的测试配置 |
| `MAS_WORK_ROOTS` | 允许浏览的后端目录，用系统路径列表分隔符连接。未设置时包含用户目录、数据目录、工作目录、Program Files，Windows 上还包含所有本地盘符 |
| `MAS_TOKEN` | 设置 Runtime 直接访问地址的管理令牌，可作为 Bearer 凭据 |
| `MAS_WEB_ORIGIN` | HTTPS 反向代理的访问地址，例如 `https://mas.example.com`。多个地址用逗号分隔。需要启用控制台账号认证 |
| `MAS_HEADLESS=1` | 保留调度和健康检查，关闭 Web 控制台 |
| `MAS_DESKTOP_URL` | 桌面端连接已经运行的回环地址，桌面退出后独立后端继续运行 |

账号认证插件 `@auto-mas/auto-mas-plugin-auth` 在注册超级管理员后默认启用。超级管理员可在「全局设置 → 控制台认证」修改自己的用户名和密码。浏览器用户使用同一个 Runtime 入口登录。服务端保存加盐密码校验值。配置 `MAS_TOKEN` 且账号认证停用时，可在 Runtime 的直接访问地址用令牌登录。启用账号认证后，`MAS_TOKEN` 继续作为直接访问地址的 Bearer API 凭据。
