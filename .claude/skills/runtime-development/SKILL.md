---
name: runtime-development
description: 修改 Runtime 装配（server/）、@auto-mas/runtime、@auto-mas/plugin-sdk、Desktop 接口、受管 npm 环境、启动协议、存储底层时使用。
---

# Runtime、SDK 与 Desktop 接口开发

## 边界

- Runtime 只做装配。新功能做成内置插件，不往 `server/` 里加业务。现有 `server/` 里还有不少业务逻辑，迁出前不要继续扩大。
- 改 Runtime 装配只为两件事：装配自身职责，或现有公共扩展点确实缺少能力。
- Runtime 和中间件不出现专项 ID、渠道 ID 或专项专用的格式判断，`package.json` 里的专项清单也算。
- 新增扩展点优先做成通用声明，让任何插件都能用。
- 改了公开接口就是改契约，先走 `contract-change`。

## SDK 与兼容

- SDK 导出在 [`packages/plugin-sdk`](../../../packages/plugin-sdk/package.json)，类型和服务端实现保持一致，新导出写进 `exports`。
- 新加的契约字段一律可选。
- `server/fields.ts` 浏览器与服务端共用，不引用任何 `node:*`。
- SDK 或 Runtime 大改动后，外部插件仓需要适配并提高版本范围，不在 Runtime 里做旧插件回退。
- 构造器参数属性、`enum`、`namespace` 不禁止（Runtime 启动带 `--experimental-transform-types`），但 `corepack yarn test` 不带该参数，被测试直接导入的源码仍要能类型剥离。

## 数据与安全

- 数据库模型用 `mas.database` 注册，名称加插件 ID 前缀。事务提交后再执行副作用。数据库迁移不做降级。
- 默认 SQLite。换数据库要让用户确认覆盖、可还原，并备份密钥。升级前备份。
- Runtime 在线更新先预检，回滚不回滚数据。启动协议不兼容时提升协议号，并验证 Desktop 和命令行。
- 默认只监听 `127.0.0.1:5141`。对外暴露必须先开认证，走反向代理和 HTTPS。
- 系统日志只展示最近 1000 行并打码凭据。Runtime 里不用 `console`，用 `ctx.logger` 按[日志契约](../../../docs/contracts/logging.md)的等级写；启动 Cordis 之前的消息除外。只装可信插件。

## Desktop

Desktop 只提供 Electron、Node、npm，Runtime 版本由用户环境管理。边界见[技术栈](../masuzuran-development/references/stack.md#desktop-宿主)。系统唤醒和电源动作全部在 `plugin-desktop-session`，主仓只给通用钩子。

## 验证

跑 `typecheck`、`test`、`build`、`test:browser`。打包相关改动先 `prepare:plugins`。热重载相关改动在 `corepack yarn dev` 下实际重载一次。详见 `testing`。
