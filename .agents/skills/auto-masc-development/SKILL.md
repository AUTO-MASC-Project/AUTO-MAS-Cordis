---
name: auto-masc-development
description: 适用于 AUTO-MAS Cordis（AUTO-MASC）的功能开发、缺陷修复、插件接入、插件评审，以及涉及 Cordis、WebUI、Runtime 或 Electron 桌面宿主的改动。
---

# AUTO-MASC 开发契约

AUTO-MASC 遵循「一切即插件」。宿主负责启动和装配，功能由 Cordis 插件通过服务和生命周期协作。托管、调度、适配器、通知、主题和 Web 控制台都沿用这条边界。

## 先确定插件归属，再改代码

| 需求 | 源码和 Git 归属 |
| --- | --- |
| 修改已有功能 | 按插件 ID 查[归属表](../../../docs/development.md#构建发行版和-npm-包)。独立插件在对应 Git 仓维护，通常检出到 `external/plugin-<ID>/`。未检出时先定位或获取该仓。归档、`dist/` 和 `node_modules/` 仅供核对发行内容。 |
| 新增通知渠道、适配器、主题等插件 | 默认一插件一仓。从 MASC 根目录运行 `corepack yarn plugin:new <名称>`，在生成的 `external/` 子仓开发。已有插件能承担需求时优先扩展该插件。只有任务明确要求新增宿主核心组件时，才在 `packages/plugins/` 下建包。 |
| 修改宿主或核心插件 | 主仓维护宿主装配、Runtime、公共 SDK 和现有 18 个核心插件。用 `git ls-tree --name-only HEAD:packages/plugins` 核对当前提交跟踪的核心包。只有需求涉及核心组件自身职责，或已有公共扩展点确实缺少所需能力时，才改主仓相应实现。 |

例如，修改 SMTP 认证或邮件正文应进入 `external/plugin-notification-smtp/`。调整所有通知渠道共用的事件分发时，才检查主仓的 `notification-center`。外部插件通过公共 SDK 和 Cordis 服务接入，插件专用依赖、锁文件及页面资源随插件仓维护。[插件接口与适配](references/plugin-interface.md)

### 插件的 Runtime 兼容范围

- 新插件在 `peerDependencies["@auto-mas/runtime"]` 声明适配范围。脚手架默认使用开发宿主版本。使用新接口时下限取首次提供接口的版本。例如 `^0.13.0` 可以使用后续 0.13.x 正式版。Runtime peer 可标记 optional 以允许独立开发，实际安装环境中必须满足范围。
- SDK、Cordis、Schemastery 等共享库按实际使用声明 `peerDependencies`，并为独立开发提供 `devDependencies`。例如 SDK 接口范围写作 `~0.3.0`。普通运行库写入 `dependencies`，可选原生模块写入 `optionalDependencies`。禁止依赖宿主偶然提升到顶层的包，不再使用 `autoMas.hostDependencies` 或封入 `node_modules`。
- 更改清单后同步版本和锁文件。跨版本联调使用同一私有 npm 项目安装 Runtime 和选装插件，启用严格 peer 校验。检查生成的锁文件、共享库实例、入口导入和启用后的服务注册。开发候选版本从本地构建验证，禁止为绕开冲突启用 `--legacy-peer-deps`。

### Git 操作以仓根为准

- 写入前运行 `git -C <目标目录> rev-parse --show-toplevel` 和 `git -C <仓根> status -sb`。对独立插件，返回的仓根应是插件仓本身。如果返回 MASC 根目录，先定位正确检出或完成新仓初始化。
- 主仓忽略 `external/`。WebStorm 可单独打开插件仓，也可在同一窗口映射多个 Git 根。暂存、提交和推送都以实际仓根为准。勿从主仓强制添加 `external/`。涉及远端操作时，用 `git -C <仓根> remote -v` 核对目标。
- 只有插件改动时，只在插件仓提交。确需同时扩展宿主接口时，将公共接口和插件接入分别在所属仓按功能提交。逐仓核对 `git diff --cached --name-only`，暂存范围只包含本次任务的文件。联调已登记的官方插件使用本机 `.mas-data/official-plugin-workspaces.json`。普通工作区插件从「加载插件」登记。[源码联调说明](../../../docs/development.md#构建发行版和-npm-包)

需要确认仓库路径、版本、开发命令或桌面边界时，读[技术栈与运行方式](references/stack.md)。需要接入功能、设计配置和 UI、开放插件接口或借鉴 Koishi 时，读[插件接口与适配](references/plugin-interface.md)。用这些入口直接定位变更。遇到依赖变更、发行兼容或行为与契约不一致时，再核对相关清单、锁文件和源码。[开发文档](../../../docs/development.md)

参考 Koishi 已有功能时，优先使用本机 `D:/Dev/koishi` 的源码和控制台。需要观察交互或插件加载行为时，可访问现有实例或按参考文档启动。[本机 Koishi 工作流](references/plugin-interface.md#借鉴-koishi-和上游实现)

## 维护 Ping 示例

`auto-mas-plugin-ping` 是本契约的可运行示例。本机源码位于独立仓库 `external/plugin-ping`，对外使用同名 npm 包。[获取和验证示例](references/plugin-interface.md#ping-参考示例)

每次改动开发契约，都在同一任务更新 Ping 示例的说明。契约涉及的接口、命令或行为有变动时，同步修改示例代码，验证加载、探测和打包，并分别提交契约与示例。需要重新发布时，按包的变更提升版本并根据用户授权发布。

## 交付与提交

- 实现小步推进，按功能拆分本地提交。先检查工作区，再按功能审阅暂存差异，保留用户已有改动。可以在本地添加或运行测试用例，提交中禁止包含新增或改动的测试用例。发布、推送或部署按用户授权执行。
- 说明实际运行的验证和结果。根据改动范围核对后端、浏览器、发行包和桌面各自的流程。需要真实设备、账号或 Windows 安装的验收时，记录实际验证范围。
- 主仓按 [`git-commit-format`](../git-commit-format/SKILL.md) 使用 `type(scope): 中文标题`。标题后空一行，正文以 `- ` 开头逐条说明本次改动。

```text
feat(notifications): 新增 webhook 通知渠道

- 注册通知渠道及其配置声明
- 接入现有任务结果通知流程
```

## 在 AI 工具中使用

支持仓库级 Agent Skills 的工具可从项目根目录加载本 Skill。其他工具可把本文件路径作为任务输入，并在需要时读取上述引用。选择本 Skill 不改变用户给出的任务范围或操作授权。
