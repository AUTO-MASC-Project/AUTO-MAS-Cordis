---
name: contract-change
description: 修改契约或中间件（契约中心）时使用：通知中心、调度器与队列、计划表、权限等级、运行目标、选项源、凭据、脚本程序、声明式界面、配置隔离、运行上报、工作流节点，或新增插件扩展点。
---

# 契约与中间件修改

## 只读涉及到的那一行

| 领域 | 契约 | 主要实现 |
| --- | --- | --- |
| 依赖声明 | [dependencies.md](../../../docs/contracts/dependencies.md) | `server/features.ts` |
| 通知 | [notifications.md](../../../docs/contracts/notifications.md) | `server/notifications/`、`packages/plugins/notification-center` |
| 调度与队列 | [开发文档](../../../docs/scheduling.md#队列扩展与调度事件) | `server/scheduler.ts`、`queue-config.ts`、`queue-extensions.ts`、`packages/plugins/scheduler` |
| 计划表 | [plans.md](../../../docs/contracts/plans.md) | `server/plans.ts`、`game-clock.ts`、`packages/plugins/plans` |
| 权限 | [access.md](../../../docs/contracts/access.md) | `server/access*.ts`、`packages/plugins/auth` |
| 访问令牌 | [tokens.md](../../../docs/contracts/tokens.md) | `server/access-tokens.ts`、`token-pages.ts`、`auth.ts` |
| 能力清单与 MCP | [capabilities.md](../../../docs/contracts/capabilities.md) | `server/ui.ts`、`operations.ts`、`confirmations.ts`、`operation-records.ts`、`external/plugin-mcp` |
| 运行目标 | [targets.md](../../../docs/contracts/targets.md) | `server/environment/games.ts`、`emulators.ts` |
| 脚本程序 | [installations.md](../../../docs/contracts/installations.md) | `server/environment/installations.ts` |
| 声明式界面 | [ui.md](../../../docs/contracts/ui.md) | `server/fields.ts`、`ui.ts`、`web/` |
| 配置隔离 | [isolation.md](../../../docs/contracts/isolation.md) | `server/managed-files.ts` |
| 凭据 | [credentials.md](../../../docs/contracts/credentials.md) | `server/field-secrets.ts` |
| 选项源 | [options.md](../../../docs/contracts/options.md) | `server/option-sources.ts` |
| 运行上报 | [adapter-contract.md](../../../docs/contracts/run-reporting.md) | `server/adapter-contract.ts`、`execution.ts` |
| 网络访问 | [network.md](../../../docs/contracts/network.md) | `server/network.ts`、`network-service.ts`、`packages/plugins/network` |
| 日志 | [logging.md](../../../docs/contracts/logging.md) | `server/logging.ts`、`lifecycle-logs.ts`、`external/plugin-logger` |
| 工作流节点 | [workflow-node-contract.md](../../../docs/contracts/workflow-nodes.md) | `server/workflow-*.ts`、`blockly*.ts`、`packages/plugins/workflow` |

总纲见 [contracts/README.md](../../../docs/contracts/README.md)。

## 顺序

1. 先改契约文档，写清接口、行为和可声明的例外。
2. 改契约中心或宿主实现。
3. 改全部受影响的插件，不留兼容层和重复实现。
4. 同一任务内更新 SDK 类型、交叉引用；规则变了同步改对应 skill；插件接口变了更新 Ping 示例。
5. 可以提交契约测试（由 E2E 会话提交，见 `testing`）。

## 设计要求

- 契约中心负责去重、重试、存储、权限、限频这类共性；契约插件只实现窄接口（例如通知渠道只负责发送）。
- 中心不认识具体插件 ID。能力靠声明，缺少贡献方时保留用户数据并说明原因，不让整体不可用。
- 宿主给大多数插件够用的默认实现，同时允许插件自己实现。
- 做不到的用 `ContractException`（[`server/managed-files.ts`](../../../server/managed-files.ts)）声明，种类限隔离、目标、通知、凭据、选项、计划。网络例外用 `network(ctx).direct()` 声明，在「网络」设置页展示。托管详情页展示这些例外。界面不设例外：声明式做不到时扩展通用组件。
- 计划表是计划插件提供的功能，计划表和工作流节点的设置归插件配置层，不单独成层。
- 工作流与 Blockly 同属核心插件 `workflow`，不分成两套边界。
- 用户和管理员改的是同一份数据，保存后直接生效。

验证走 `testing`，提交走 `git-commit-format`。
