# 契约体系（总纲）

> 状态：C1–C13 已实现；C10 至 C13 随下一个 Runtime 和 SDK 版本发布。

## 0. 原则：尽量契约，允许例外

各专项面对的下游脚本差别很大，不可能把每个专项都约束在同一个框里还保证它能工作。例如：

- OK-WW 必须改 OK 框架的全局 `app.json`，否则启动器不会无窗口自启。
- ZZZ 一条龙要用自己的登录功能，就必须拿到明文账号和密码。

因此契约的目标是：

1. **契约覆盖常见情况**：宿主提供足够好用的能力，让大多数专项不用自己造轮子。
2. **例外必须声明**：确实做不到时，专项可以"黑魔法"，但要在声明里写清楚做了什么、为什么。例外声明给开发者看，宿主只放行声明范围内的行为。
3. **未声明的越界视为缺陷**：例如悄悄改了脚本目录。

### 0.1 例外声明（所有分册共用）

```ts
// server/managed-files.ts，专项从 @auto-mas/plugin-sdk/server/adapters 取类型
export type ContractException = {
  /** 属于哪个分册、哪类例外，见各分册的"可声明的例外"一节。 */
  kind: `${'isolation' | 'target' | 'notice' | 'credential' | 'option' | 'plan'}.${string}`
  /** 用户能看懂的说明：改了什么、影响什么。 */
  summary: string
  /** 为什么做不到契约要求，通常是下游脚本的限制。 */
  reason: string
  /** 可选：例外涉及的文件、键、字段，用于契约测试按范围放行。 */
  scope?: string[]
}

// server/adapters.ts
export type AdapterSpec = {
  // ...
  exceptions?: ContractException[]
}
```

- 托管详情页的「本专项的特殊行为」列出全部例外的 `summary` 和 `reason`，所以两者都要写成用户能看懂的话。
- 宿主只放行 `scope` 内的行为，超出范围照样拒绝。
- 网络例外不写在这里：普通插件也需要声明，见 [network.md](network.md) §3。

## 1. 分册

| 分册 | 文件 | 管什么 | 状态 |
|---|---|---|---|
| 运行上报 | [run-reporting.md](run-reporting.md) | 动作、结果、日志观察器、运行中通知（已有） | 已实现 |
| C1 配置隔离 | [isolation.md](isolation.md) | MASuzuran 运行不得改变脚本单独打开时的行为 | 已实现 |
| C2 声明式界面 | [ui.md](ui.md) | 各层级设置怎么声明、怎么渲染、怎么校验 | 已实现 |
| C3 启动目标 | [targets.md](targets.md) | 模拟器 / PC / 云游戏，谁负责启动、谁负责占用，游戏配置复用 | 已实现 |
| C4 通知 | [notifications.md](notifications.md) | 通知目录与级别、收件箱、按种类 × 渠道的推送规则、类型化渠道接口 | 已实现 |
| C5 凭据 | [credentials.md](credentials.md) | 密码类字段的密封、运行时取用、日志脱敏、管理员在可信连接内查看、跨插件账号 | 已实现 |
| C6 选项源 | [options.md](options.md) | 下拉框的选项从脚本本地资源或云端读取，带缓存、兜底、过期提示和存量值校验 | 已实现 |
| C7 计划表 | [plans.md](plans.md) | MASuzuran 统一的"按天变化"计划，由专项翻译成各脚本的配置 | 已实现 |
| C8 脚本程序 | [installations.md](installations.md) | 用户已安装的脚本程序统一登记，专项的更新模块负责版本检查和更新，宿主在运行前调用 | 已实现 |
| C9 权限等级 | [access.md](access.md) | 页面、操作、字段和插件配置用同一个 `level` 声明，不声明就只有管理员可见；用户只能操作自己的账号 | 已实现 |
| C10 访问令牌 | [tokens.md](tokens.md) | 程序以某个登录账号的身份访问，权限与该账号登录网页相同，令牌本身不带权限 | 已实现 |
| C11 能力清单 | [capabilities.md](capabilities.md) | 按等级和归属自动算出账号能用的页面与操作，控制台和 MCP 走同一个调用入口 | 已实现 |
| C12 网络访问 | [network.md](network.md) | 插件统一经 `mas.network` 访问互联网，代理和 npm 源只有一处设置（不限专项） | 已实现 |
| C13 日志 | [logging.md](logging.md) | 日志的等级、写法、打码，以及哪些由中间件统一记录（不限专项） | 已实现 |
| 工作流节点 | [workflow-nodes.md](workflow-nodes.md) | 插件怎么给工作流贡献节点、触发器和开放方法（不限专项） | 已实现 |
| 依赖声明 | [dependencies.md](dependencies.md) | 插件用 `inject`、`want`、`provide` 声明依赖和提供的服务，可选依赖自动接上和撤掉（不限专项） | 已实现 |

## 2. 已定事项

1. **字段模型**：保留并强化 `Field`，插件配置继续用 Schemastery。
2. **自己启动游戏的专项**：迁到宿主 `Games.prepare`。特殊逻辑（如 bettergi 结束不匹配的客户端）作为宿主启动的钩子保留，确实做不到的再声明 `target.self-launch`。
3. **通知中心的收件箱和历史**（2026-12-17 定）：做。每条通知都存进收件箱，记录逐渠道的送达结果，支持已读和重试；不自动清理，由用户手动清空。见 [notifications.md](notifications.md) §2.5。
4. **计划表的翻译方式**：MASuzuran 每天算好，只把当天的配置交给脚本。单独打开脚本时看不到 MASuzuran 的计划，这是可以接受的。
5. **计划表的作用范围**：通常挂在账号上，也支持挂在整个队列或托管上。优先级是账号 > 托管 > 队列，越具体越优先。
6. **调度器**："星期几运行"等日期判断一律按游戏日计算，不再用本地 0 点。
