# 运行与调度

## 运行引擎与调度节点

所有托管经同一个执行器进入「准备模拟器和游戏 → 启动脚本 → 完成脚本 → 结束任务」。在「运行历史 → 查看详情」可查看阶段、状态和时间。流程失败或取消时，未开始的阶段标记为跳过，结束阶段仍处理已取得的资源。

「运行环境」插件（`environment`，服务 `mas.environment`）提供一个页面「工作区 → 运行环境」（`/environment`），以「模拟器」「游戏」「脚本程序」三个标签管理目标，新建和编辑在 `/environment/<分区>/…` 子页进行。保存目标后在托管配置中关联。三类对象的行内都显示版本。模拟器管理等待 ADB 和 Android 启动完成，游戏管理支持 ADB 应用、Windows/Linux 前台程序和启动链接（仅 Windows）。准备阶段复用已运行的模拟器和安卓应用；桌面游戏已在运行时默认关闭后重新打开，托管可以改为继续使用。结束后默认只关闭本次启动且可确认归属的进程。规则见 [contracts/targets.md](contracts/targets.md)。已有专项可以沿用原生程序的设备和游戏配置，运行步骤会显示「上游托管」。

宿主只内置通用 ADB 模拟器。MuMu、雷电、ModAVD 等多开模拟器由驱动插件注入 `mas.environment`，调用 `environment.emulators.registerDriver(kind, driver)` 注册 `EmulatorDriver`。驱动声明管理程序字段、附加配置字段、自动发现规则、实例列表和准备流程，可选的 `maintenance` 声明实例操作和实例设置，由「管理实例」对话框通用渲染。按序号启停的驱动可直接复用 SDK `@auto-mas/plugin-sdk/server/environment` 导出的 `prepareManagedInstance()`。

`mas.scripts` 管理保存的托管、账号及运行快照。通过 `scripts.run` 提交 `overrides.config` 或 `overrides.params` 可覆盖本次参数，系统保留保存的配置。

「脚本程序」标签（`/environment?tab=installations`）也可以从 Mirror酱 / GitHub 全新安装程序，并按稳定版 / 公测版 / 内测版通道更新。用户在这里登记已安装的 MAA、maa-cli、BAAH、MaaFramework 项目、MaaEnd 等程序，托管配置的「脚本程序」分组引用其中一份。专项插件通过 `environment.installations.register(kind, provider)` 注册程序类型，其中的更新模块 `updater` 负责版本检查和更新；发布在 Mirror酱 或 GitHub 的程序用 SDK 的 `releaseUpdater()`，它处理下载校验、增量包失败改用完整包和回滚。宿主在运行前和手动更新时调用更新模块，不做定时检查。Mirror酱 由宿主插件 `mirrorchyan`（服务 `mas.mirrorchyan`）提供，全局 CDK 在其插件配置中填写，每份程序也可以单独填写。检查更新和验证 CDK 都不消耗 Mirror酱 的下载次数，只有实际下载计次。契约见 [contracts/installations.md](contracts/installations.md)。原先的 `maa-updates` 插件已删除，由 maa-cli 程序的「运行前更新」取代。

Cordis 插件可订阅 `mas/run-stage` 获取阶段状态。需要执行有顺序保证的扩展可使用 `mas/before-script` 和 `mas/after-script`，后置钩子运行时设备锁仍然有效。旧的 `mas/run-finished` 在结束阶段和结果落库后触发。专项适配上报动作和结果的约定见[专项适配契约](contracts/run-reporting.md)。

在「新建托管」中选择「Node.js 工作流节点」，填写本机模块和 JSON 输入，可加入队列或工作流。手工添加的模块以 AUTO-MASC 后端账户的权限运行，应使用受信任的本机代码。

## 队列扩展与调度事件

插件可以在队列编辑页追加自己的字段，宿主只负责保存和校验，不解释含义。

- `mas.queue-extensions`：`register(pluginId, [{ key, label, kind, options, default, min, max, step, hint, section, visibleWhen }])`，返回注销函数。每个插件登记一次，`key` 只需在本插件内唯一。字段是 `Field`，`kind` 只能是 `text`、`number`、`boolean`、`select`，`section` 是所在分组；登记时按 `checkFields` 检查声明，保存时按 [contracts/ui.md](contracts/ui.md) §2.4 校验，隐藏字段只保存默认值。值保存在队列的 `extensions[pluginId]` 下，登记时同时作为该插件对 `queues` 模型的扩展 schema，任何途径写入队列都会校验；插件卸载后原值保留。读取时用 `queue.extensions?.[pluginId]?.[key]`，可扩充 `MasExtensions['queues']` 声明类型。类型从 `@auto-mas/plugin-sdk/server/queue-extensions` 导入。
- 队列自带 `scriptBefore` / `scriptAfter`：队列开始前、结束后各运行一次，后置脚本在任务失败时也运行。脚本失败只发通知（`mas/queue-script-failed`），不中断队列。账号同名字段含义相同，按文件后缀选择启动方式，细节见 `server/user-scripts.ts`。
- `mas/scheduler-idle`：所有队列与运行都结束时触发，带 `cancelled`（最后一个队列是否被用户停止）。电源动作等“全部做完之后”的功能订阅它。
- `mas/queue-finished`：每个队列结束时触发。
- `Scheduler.upcoming()`：返回接下来会自动触发的队列时间（每周时段与间隔，不含启动触发），供唤醒等功能使用。

电源动作与定时唤醒由 `plugin-desktop-session` 实现，以 Windows 为主：Linux 与 macOS 的关机、重启、睡眠尽力支持，其余（macOS 休眠、非 Windows 的定时唤醒、原版的“重启自身”）未做。

## 运行历史的占用与清理

运行历史不设次数、天数或大小上限，也不自动清理。运行记录与它的 OBS 失败回放视为同一份数据：「运行历史」页显示两者合计的占用，由用户手动删除单条记录，或按“多少天前”批量清理已结束的运行；删除记录时回放文件一并删除，仍在运行的任务不能删除。实现见 `server/history-storage.ts`。
