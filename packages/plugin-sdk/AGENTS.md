# AUTO-MASC 插件开发约定

给在插件仓里工作的开发者和 AI 助手。插件仓只通过 `@auto-mas/plugin-sdk` 和 Cordis 服务接入宿主，不引用宿主源码路径。

## Cordis 范式

- 一切即插件：一个插件做一件事，能扩展现有插件就不新建。
- `apply(ctx, config)` 里的事件、服务、界面、路由、定时器、子进程和监听都绑定到作用域，停用和热重载时全部释放。模块顶层不做注册副作用、不存可变状态。
- 依赖用 `inject` / `provide` 声明，可选依赖用 `ctx.inject`，缺少时照常工作。
- 宿主或契约中心已经提供的能力（通知分发、计划表、脚本程序、账号通用设置、运行历史等）不要重复实现。
- 做不到契约要求时在代码里声明例外并写明原因。

## 代码与配置

- ESM、TypeScript，导入路径带 `.ts` 后缀。界面文案和提示语用中文，使用者一律称「用户」。
- 配置用 SDK 的 `Schema` 声明（`@auto-mas/plugin-sdk/server/schema`），不直接引 `schemastery`。
- 权限用 `level` 声明，不声明就只有管理员可见。
- 页面和表单优先用声明式组件。
- 持久化用 `mas.database`，文件用 `mas.files`。不要假定数据库类型或数据目录位置。
- 密码、令牌不写进日志、事件和仓库。
- 只在某个系统可用的功能（如 Windows 子会话）要探测、标明并写进 README。

## 依赖

- `peerDependencies["@auto-mas/runtime"]` 声明兼容范围。SDK、Cordis、Schemastery 写 peer 和 dev 依赖。
- 安装要能通过严格 peer 校验，不用 `--legacy-peer-deps`，不打包 `node_modules`。
- 插件接口升级后按新接口适配，不做旧宿主回退。

## 验证与提交

- 至少运行类型检查和构建，并实际走一遍启用、功能、重新加载、停用和打包。
- 提交信息用中文 Conventional Commits，只提交本次改动，不加 AI 署名行。
- 推送和发版只在用户明确要求时做。
