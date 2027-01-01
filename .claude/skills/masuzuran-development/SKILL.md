---
name: masuzuran-development
description: 开发或修复 MASuzuran 的普通插件时使用：新增插件、改已有插件功能、接入第三方插件、评审插件代码、插件的 Cordis 生命周期与依赖声明。专项适配、宿主与 Runtime、契约中间件、控制台页面另有专门的 skill。
---

# 普通插件开发

通用规则见根目录 [AGENTS.md](../../../AGENTS.md)。

## 先确定归属，再改代码

| 需求 | 做法 |
| --- | --- |
| 修改已有功能 | 按插件 ID 查[归属表](../../../docs/build-and-release.md#构建发行版和-npm-包)。独立插件在自己的 Git 仓改，通常检出到 `external/plugin-<ID>/`。没检出就先获取该仓。归档、`dist/`、`node_modules/` 只用来核对发行内容。 |
| 新功能 | 优先扩展已有插件。承担不了再新建，新插件一律独立仓：在 MASuzuran 根目录运行 `corepack yarn plugin:new <名称>`。 |
| Runtime 核心功能 | 只有明确属于 Runtime 核心的插件才放 `packages/plugins/`（现有 20 个，用 `git ls-tree --name-only HEAD:packages/plugins` 核对）。改 Runtime 装配走 `runtime-development`。 |

分层决定代码放哪：例如改 SMTP 邮件正文改 `plugin-notification-smtp`（插件），改所有渠道共用的分发改 `notification-center`（中间件）。

外部插件只通过公共 SDK 和 Cordis 服务接入，专用依赖、锁文件和页面资源跟插件仓走。主仓忽略 `external/`，不要 `git add -f`。

## Cordis 范式与热重载

- `apply(ctx, config)` 在组件自己的作用域运行。事件、服务、界面、路由、定时器、子进程、文件监听都用作用域注册或在作用域销毁时释放。
- 依赖用 `inject`（必需）、`want`（可选，服务出现时自动接上、消失时撤掉）、`provide`（提供）声明，写法见[依赖声明契约](../../../docs/contracts/dependencies.md)。缺少可选服务时插件照常工作，权限也不能因此放宽。
- 模块顶层不放可变的全局状态，不做注册副作用，否则热重载后会残留或重复。
- 完成后走一遍：启用 → 使用功能 → 重新加载 → 停用，确认没有残留的监听、定时器和进程。

## 配置、权限与数据

- 配置用 `Config` / `schema` 声明，`Schema` 从 `@auto-mas/plugin-sdk/server/schema` 导入，不直接引 `schemastery`。必填用 `.required()`，默认值用 `.default()`。
- 权限只用 `level` 声明（1 访客、2 用户、3 管家、4 管理员、5 超级）。插件没声明的内容至少要 4 级才能看。不要自己比较 `actor.role`。见[权限契约](../../../docs/contracts/access.md)。
- 数据通过 `mas.database` 访问，默认是 SQLite，不要假定具体数据库。模型名加插件 ID 前缀，事务提交后再执行副作用。
- 访问互联网用 `mas.network`，不直接调用 `fetch`、`ws`，不自设代理选项。做不到的声明例外，见[网络访问契约](../../../docs/contracts/network.md)。
- 文件用 `mas.files`。通知、模拟器、主题、脚本程序等优先复用现有扩展机制。
- 后台做的事用 `ctx.logger('插件 ID')` 按等级记日志：失败要用户处理 `error`，已降级或会重试 `warn`，关键节点 `info`，排查细节 `debug`。错误用 SDK 的 `errorText` 转文字。中间件已经记的不重复，见[日志契约](../../../docs/contracts/logging.md)。
- 插件配置是给用户和管理员的同一份数据：不建副本、审批状态或两套表单。

## 平台差异

有系统差异的功能要在代码里探测、在界面上说明、在插件 README 里提醒开发者。例如 Windows 子会话（桌面分身）只能在 Windows 用。

## 依赖与版本

- 兼容范围写在 `peerDependencies["@auto-mas/runtime"]`（可标 optional 以便独立开发）。用到新接口时，下限取首次提供它的版本。
- SDK、Cordis、Schemastery 同时写 `peerDependencies` 和 `devDependencies`。SDK 当前范围是 `~0.6.0`。
- 普通运行库写 `dependencies`，可选原生模块写 `optionalDependencies`。不用 `autoMas.hostDependencies`，不打包 `node_modules`，不依赖宿主提升到顶层的包。
- 安装必须过严格 peer 校验，不用 `--legacy-peer-deps`。
- 改清单后同步锁文件。版本号只在用户授权时提升，发版走 `plugin-release`。

## 示例与参考

- `auto-mas-plugin-ping`（`external/plugin-ping`）是示例插件。插件接口发生变化时同步更新它的代码和文档，单独提交。
- 借鉴 Koishi 或其他上游代码前核对许可证：能用就记录来源和版本，否则只借鉴思路自己实现。

## 参考文件

- [插件接口与适配](references/plugin-interface.md)：现有扩展点、页面、权限、第三方封包、Ping。
- [技术栈与运行方式](references/stack.md)：版本、开发命令、Desktop 边界。

验证走 `testing`，提交走 `git-commit-format`。
