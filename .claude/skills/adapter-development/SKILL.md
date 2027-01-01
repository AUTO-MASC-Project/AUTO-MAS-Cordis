---
name: adapter-development
description: 开发或修复专项适配插件（MAA、BAAH、BetterGI、M7A、SRC、OK-WW、ZZZ、MaaFramework、通用脚本等游戏脚本适配）时使用：运行生命周期、配置隔离与模板覆盖、运行目标、更新与 CDK、选项、计划表、运行上报。
---

# 专项适配开发

专项适配是独立插件仓（契约插件层），插件通用规则见 `masuzuran-development`。

动手前读相关契约，规则以契约为准：[运行上报](../../../docs/contracts/run-reporting.md)、[隔离](../../../docs/contracts/isolation.md)、[界面](../../../docs/contracts/ui.md)、[目标](../../../docs/contracts/targets.md)、[选项](../../../docs/contracts/options.md)、[计划表](../../../docs/contracts/plans.md)、[脚本程序](../../../docs/contracts/installations.md)、[凭据](../../../docs/contracts/credentials.md)、[通知](../../../docs/contracts/notifications.md)、[日志](../../../docs/contracts/logging.md)。接口类型在 [`server/adapters.ts`](../../../server/adapters.ts)。

## Runtime 和中间件已经做了的，不要再做

账号备注、剩余天数、每日运行上限、上次状态、托管和队列前后脚本、账号单独通知、删除 / 复制 / 排序、脚本程序登记、重试与日志超时（用 `runDefaults`）、运行历史（不限量，只手动清理）。队列级字段走 `mas.queue-extensions`，电源和定时唤醒归 `plugin-desktop-session`。

中间件给的是大多数专项够用的实现。确实不够时可以自己实现，并按需声明例外；运行生命周期除外。

## 运行生命周期

- 必做：用 SDK 提供的运行生命周期，不自己另做一套。启动前先检查脚本更新，有更新先更新，再进入调度生命周期。查得到更新来源的专项给 `InstallationProvider` 提供 `updater`。
- 脚本程序独立于 MASuzuran 安装：安装时让用户选目录；安装包不便代装的，声明 `setup`，打开它自己的安装程序由用户操作。MASuzuran 只需要拿到最终的安装路径（[脚本程序契约](../../../docs/contracts/installations.md) §2.5）。
- 同一脚本有多种前端包的（如 MaaFramework 的 MFAA、MXU），装的是哪种就更新哪种，全新安装时让用户选。功能对接后端，不依赖某一种前端。
- 更新逻辑放在专项自己的独立模块里：发布在 Mirror酱 或 GitHub 的用 SDK 的 `releaseUpdater()`，也可以交给脚本自己更新。CDK 只在脚本运行时确实会读时才写给它：先按脚本源码核实位置和格式，运行后还原并声明明文凭据例外（现状见[脚本程序契约](../../../docs/contracts/installations.md)）。
- Mirror酱默认自动填写主机系统和架构。分别核对上游安装包、更新包的上传参数。通用包声明 `platform: {}`，只按系统发布的包只声明 `platform.os`。不要通过删减参数重试来猜包。
- 不做每天空闲时的自动检查或安装。
- 脚本程序启动和日志跟随用 SDK 的 `server/native-program`，不在插件里另写一份。
- 能登记脚本程序的专项尽量全部注册 `InstallationProvider`。声明了脚本程序就不在专项配置里另存程序路径。
- 不做降级，GitHub 只取带 SHA-256 的资产，失败保留旧版本，更新与运行互斥。
- `run()` 返回前确认脚本进程已退出。不该重试的失败抛 `NonRetryableError`。
- 运行期间，正在运行的账号和托管设置由宿主锁定（[隔离契约 §2.6](../../../docs/contracts/isolation.md)），专项不在运行中改这些配置。
- 通用脚本保留一个基于日志判断生命周期的简单实现。

## 配置隔离与模板覆盖

- MASuzuran 跑过之后，用户单独打开脚本看到的配置和行为和没跑过一样。
- 优先级：命令行参数 > 临时副本 > 原地托管（只能经 `ManagedFiles`）。必须声明隔离方式。
- 脚本原配置是模板，每次运行现读。MASuzuran 设置是覆盖，必须实际生效；留空表示继承。覆盖只写进副本或 `ManagedFiles`。
- 不隐藏、不禁用 MASuzuran 字段，不设「覆写常规配置」一类总开关。
- 做不到时在 `AdapterSpec.exceptions` 声明（永久改动、明文凭据、工具状态、部分覆盖），写清改了什么和原因。部分覆盖只用于脚本根本不读该配置。

## 界面与选项

- 只用声明式字段和表单源，不自带编辑器。声明式做不到时给宿主增加通用的声明式能力（走 `contract-change`），不要在专项里写页面。
- 下拉选项来自注册的选项源，数据从安装目录或云端读，写死要声明例外。
- 失效的选项值由宿主在运行前告警，不阻止运行。可能失效的字段尽量提供多个按顺序兜底的选项（如 MAA 的备选关卡依次尝试）。
- 可进计划的字段标 `plannable`，专项不做计划存储、计划页面和星期判断。换日时钟用 `gameClock` 声明，按服务器区分，插件里不自己算换日。
- 原生配置备份和配置档下拉用宿主或 SDK 的共用实现，备份保留 10 份。

## 运行目标

- 声明支持的目标（emulator / pc / cloud / other），只从 `options.target` 读目标，不读脚本上的地址字段。
- 游戏路径、程序、参数来自宿主的游戏配置，专项读出来传给脚本，不另设字段；脚本接收不了的在日志里说明。支持哪些游戏和区服用 `targets.games` 声明（[目标契约](../../../docs/contracts/targets.md)）。
- PC 游戏启动时已在运行，默认关闭后重新打开；脚本自己能把运行中的游戏带回可用状态的，声明 `targets.running: 'reuse'`。用户可在托管上改。模拟器由宿主直接复用，不用声明。
- 脚本程序已在运行时，启动前、写脚本配置前用 SDK 的 `closeRunningPrograms` 关掉同一份。
- 脚本自己启动游戏要声明例外。

## 上报、凭据与通知

- 用 `options.task`、`options.result`、`observeLog`、`options.notice` 上报。事件里不放账号、令牌和私人路径。要判失败就抛异常。
- 专项自己的话用 `runLogger(options)` 按等级写，同时进运行历史和系统日志；`options.log` 只转交脚本原始输出和要被解析的标记行。等级和「哪些中间件已经记了」见[日志契约](../../../docs/contracts/logging.md)。
- 捕获错误后继续运行、用户的设置没有生效，都要记 `warn` 并写明原因。
- 日志解析只保留一种 `parseTaskLog` 签名，旧历史不按日志重放。
- 凭据只在需要时 `options.credentials.reveal()`。交给脚本要声明，优先写文件，不走命令行。
- 通知只上报事件，种类先在目录里声明，不绕过 `mas.notifications`。
- `fromLegacy` 只在导入旧数据时用，不保存原始配置和明文凭据。
- 不支持的能力用 `AdapterSpec.supports()` 或字段 `visibleWhen` 表达。

功能以脚本实际行为为准，读脚本源码或配置文件核实。验证走 `testing`，提交走 `git-commit-format`。
