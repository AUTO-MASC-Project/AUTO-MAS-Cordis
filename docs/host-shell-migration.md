# 宿主壳化：现状盘点、热重载审计与迁移方案

目标来自契约问卷：宿主只是装配插件的壳，功能由内置插件提供；插件按 Cordis 范式开发，支持热重载。本文只做盘点和方案，未改任何代码。

- **基准**：提交 `26bc56e8`。主仓行号以该提交为准，外部插件以各仓当时的 HEAD 为准。
- **进行中的改动**：另一会话正在把 Blockly 与工作流合并为内置插件 `workflow`（未提交）。工作流相关文件本文只列现状，不另给方案。
- **方法**：读源码核对。没有运行测试、类型检查或实机复现；热重载缺口都是从代码推断的。
- **分层**：宿主 → 契约中心插件 → 契约插件。

## 结论

1. 装配、加载器和插件管理已经成形，注册类资源（页面、路由、选项源、主题、通知渠道、专项、驱动）基本都按作用域释放。
2. 「壳」还差得远：18 个主仓核心插件的实现全部写在 `server/` 里，`packages/plugins/<ID>/` 只有清单；宿主入口直接认识执行器、调度器、工作流和若干插件 ID。
3. 越界最重的是社区插件的验证页面：由宿主构建、托管并单独设置 CSP。其次是 Starward 启动器和通用脚本专项写在宿主里。
4. 热重载有 5 类缺口，1 类中等（`runPages` 未等待，可能使进程退出），其余较轻。
5. 可选依赖普遍用 `ctx.get` 读取而没有声明。

## 1. `server/` 分层归类

判断标准：停用某项功能后，宿主仍能装配插件、登录并打开插件管理页，它就应该是插件。

### 1.1 宿主装配本职（保留）

| 职责 | 模块 | 现状问题 |
| --- | --- | --- |
| 启动与进程 | `main.ts`、`desktop-startup.ts`、`desktop-host.ts`、`runtime-process.ts` | 无 |
| 装配与插件管理 | `app.ts`、`builtin-loader.ts`、`builtin-sources.ts`、`features.ts`、`plugin-hmr.ts`、`plugin-workspace.ts`、`plugin-compatibility.ts`、`plugin-releases.ts`、`plugin-preferences.ts`、`schema.ts`、`lifecycle-logs.ts` | `app.ts` 约 1290 行，插件管理器整个写在入口里（`server/app.ts:545`） |
| Runtime 版本与依赖 | `environment-install.ts`、`environment-options.ts`、`runtime-releases.ts` | 无 |
| 网络入口与访问闸门 | `runtime-listener.ts`、`auth.ts`、`access.ts`、`access-policy.ts`、`access-plugin.ts` | 静态文件服务混有社区、Blockly 专用分支 |
| 存储启动与基础服务 | `storage*.ts`、`database.ts`、`files.ts`、`managed-files.ts`、`field-secrets.ts`、`community/vault.ts` | 文件、受管文件、字段加密在入口里内联提供（`server/app.ts:245-249`）；通用加密类放在 `community/` 下 |

### 1.2 应归契约中心插件（实现应移出宿主）

| 中心（内置插件） | 现在在 `server/` 的模块 | 与宿主的耦合 |
| --- | --- | --- |
| 控制台（`webui`） | `ui.ts`、`fields.ts`、`field-forms.ts`、`theme.ts`、`option-sources.ts`、`paths.ts`、`settings.ts`、`shared-hosted-pages.ts` | `server/app.ts:26-30` 直接导入；`builtin-plugins/webui.ts:23` 反向读取 `mas.scripts` |
| 脚本托管（`hosting`、`scripts`） | `script-manager.ts`、`adapters.ts`、`adapter-contract.ts`、`adapter-progress.ts`、`native-config.ts`、`workspace.ts`、`account-form.ts`、`user-scripts.ts`、`manual-run.ts`、`profile-options.ts`、`hosted-access.ts`、`hosted-run-history.ts` | `builtin-plugins/hosting.ts` 只转发 `script-manager.ts:829` |
| 执行（`execution`） | `execution.ts`、`run-lifecycle.ts`、`run-policy.ts` | 宿主按 `Runner` 类型判断忙碌、暂停启动（`server/app.ts:395`、`464`、`507`、`529`、`1278`） |
| 调度与计划（`scheduler`、`plans`） | `scheduler.ts`、`scheduler-target.ts`、`run-pages.ts`、`queue-config.ts`、`queue-extensions.ts`、`plans.ts`、`plan-access.ts`、`game-clock.ts` | 同上（`server/app.ts:396`、`465`、`1276`） |
| 历史（`history`） | `history-access.ts`、`history-storage.ts` | 直接读写 OBS 回放集合（`history-storage.ts:10`） |
| 运行环境（`environment`、`mirrorchyan`） | `environment/*`、`mirrorchyan.ts`、`verified-download.ts`、`download.ts` | 内含 Starward 专用实现，见第 2 节 |
| 通知中心（`notification-center`） | `notifications/*` | 无直接耦合 |
| 工作流（进行中） | `workflow-*.ts`、`blockly*.ts` | `server/app.ts:397`、`466`、`1277`；`backup.ts:4`、`database.ts` 引用 Blockly 集合 |
| 数据管理、更新、权限页 | `backup.ts`、`migration/*`、`updates.ts`、`access-pages.ts` | `builtin-plugins/data-management.ts:2` 导入宿主备份实现 |

`desktop-session.ts` 是 `mas.desktop-session` 的契约类型，应随契约留在 SDK 可引用处，实现已在 `plugin-desktop-session`。

### 1.3 应归契约插件，但还在宿主

| 内容 | 位置 | 去向 |
| --- | --- | --- |
| 通用脚本专项 | `adapters.ts:407-435`、`general-extras.ts`、`general-result.ts`、`builtin-plugins/runtime-adapters.ts` | `general` 插件自己的包 |
| OBS 回放 | `replay-artifacts.ts`、`builtin-plugins/history.ts:26` 的下载 `obs-replay` | `plugin-obs-replay`，历史插件只留展示扩展点 |
| Starward 启动器 | `environment/starward.ts` 及调用处 | 游戏启动器驱动插件 |
| 社区验证页面 | 见第 2 节 | `plugin-community` |

### 1.4 已无运行时引用的重复实现（应删除）

| 文件 | 依据 | 删除时要处理 |
| --- | --- | --- |
| `node-module.ts`、`node-module-worker.ts` | 只有测试导入；`plugin-node-module` 自带一份 | `blockly.test.ts:7`、`node-module.test.ts:6`、`script-manager.test.ts:10` |
| `maa/project.ts`、`maa/managed-project-path.ts` | 只有 `maa/project.test.ts` 使用；`plugin-maafw` 有更新的版本 | 随测试一起删或搬走；`scripts/legacy-plugin-imports.mjs:44-46` |
| `blockly-compiler.ts`、`blockly.ts` 的项目与发布逻辑 | 编译器与 `plugin-blockly` 的副本一致；宿主运行时只用集合名 | 等工作流合并完成后处理 |

`maa/process.ts` 仍在用（SDK 的 `readLines`），但它是通用工具，应移出 `maa/`。

### 1.5 打包现状

`packages/plugins/<ID>/` 只有 `package.json`。`scripts/build-packages.mjs:61-73` 从插件入口沿相对导入把 `server/` 模块复制进每个包，同一模块在多个已发布包里各有一份。物理搬迁前要先定清楚哪些代码进 SDK、哪些改为注入服务。

## 2. 专项 ID、渠道 ID 与专用格式判断

### 2.1 违反架构原则第 5 条

| 内容 | 位置 |
| --- | --- |
| 社区验证页面按渠道分支并加载第三方验证脚本 | `web/community-sms-verification.ts:27-49`、`web/miyoushe-verification.ts:45`、`public/{kuro,jiaojiaojiao,miyoushe}-verification.html` |
| 宿主构建这两个脚本 | `vite.config.ts:6-29` |
| 宿主托管这些文件、检查 `community` 插件并按渠道设置 CSP | `server/app.ts:1175-1181`、`1195-1197`、`1204-1206` |
| 加密命名空间带 `cloud-genshin` | `server/community/vault.ts:14` |
| SDK 公开导出带社区命名 | `packages/plugin-sdk/package.json:28-34` |
| 按专项名分支 | `server/script-manager.ts:139`（`general`、`maafw`）、`499`、`820`（`general`） |
| 通用专项定义在专项目录模块里 | `server/adapters.ts:407-435` |
| Starward：配置项、URL 协议、注册表检查、进程识别 | `server/environment/starward.ts`、`pages.ts:13`、`139-224`、`prepare.ts:13`、`62-66`、`243-261`、`host.ts:22`、`63-76`、`games.ts:19`、`63`、`100-101`、`server/script-manager.ts:14`、`781-786`、`815` |
| 控制台识别 Starward | `web/plugin-pages/TargetList.vue:20`、`66`、`80` |
| 云游戏列表写死 | `server/environment/games.ts:49-51` |
| 官方插件 ID 表（含全部专项和渠道） | `server/builtin-sources.ts:12-29`、`56-57`、`81` |
| Runtime 安装向导的专项清单 | `packages/runtime/package.json:23` 起的 `autoMasRuntime.adapters`，经 `server/environment-options.ts:64` 读取 |

`community/vault.ts:14` 的字符串参与解密，改动会让已保存的凭据读不出来。建议只移动文件，保留字符串并注明原因。

### 2.2 写死插件 ID（不属第 5 条，但与「壳」冲突）

| 内容 | 位置 |
| --- | --- |
| 忙碌时禁止重配的名单 | `server/app.ts:467` |
| `auth`、`setup` 固定为 5 级 | `server/app.ts:578` |
| 插件到页面链接的映射 | `server/app.ts:589-590` |
| 默认启用规则（`desktop`、`storage-`、`notification-`、`logger`） | `server/app.ts:914-916` |
| 主题分组的名称前缀（含旧前缀） | `server/app.ts:442` |
| 调度器、社区的首次启动标志 | `server/app.ts:259-268` |
| 共享页面的社区、Blockly 占位 | `server/shared-hosted-pages.ts:37-46`、`101`、`117-119` |
| 工作流页面查询 `blockly.workflow` | `server/workflow-pages.ts:21` |
| `plans`、`history` 页面的共享视图 | `server/builtin-loader.ts:40` |
| 执行位置 `desktop-session` | `builtin-plugins/execution.ts:69`、`96`；`web/plugin-pages/QueueEditorPage.vue:340-342`、`SchedulerPage.vue:498`、`scheduler-model.ts:12` |
| 旧路由跳转表 | `web/App.vue:245-247`（问卷 U17 要保留的只有 `/notifications`） |
| 旧服务名与旧包作用域 | `server/builtin-loader.ts:92`、`96`；`server/builtin-sources.ts:77` |

### 2.3 旧版数据导入（建议声明为例外）

`server/migration/` 需要认识原版类型名（`index.ts:73-74`、`convert.ts:66`、`history.ts:98`、`targets.ts:55-56`）。问卷 H10 要求保留导入功能。建议整个目录归数据管理插件，并在代码里声明这项例外。

主仓里拆分前遗留的专项、社区测试（`server/game-plugins/`、`server/community/*.test.ts`）按问卷 L12 保留，不算越界。

## 3. 热重载审计

### 3.1 已确认做到位

- 注册项随作用域释放：`UiRegistry` 的各类注册、专项目录、主题、设置分区、通知渠道与种类、模拟器驱动、脚本程序提供方、存储驱动。
- 定时器与子进程有对应清理：运行环境的每日检查、社区轮询、桌面分身（倒计时、空闲计时、防睡眠、会话辅助进程、唤醒定时器）、虚拟显示器、OBS 回放、自定义主题的上传超时。
- 执行器、调度器、工作流卸载时中止并等待任务结束；忙碌时禁止重配（`server/app.ts:463-467`）。
- 外部插件页面里的 DOM 监听有对应移除（抽查了 Blockly、社区、插件市场）。

### 3.2 缺口

| # | 级别 | 问题 | 依据 | 建议 |
| --- | --- | --- | --- | --- |
| 1 | 中 | `runPages` 是异步函数，调用处没有等待。打开数据镜像失败，或打开期间插件被卸载，会成为未处理的拒绝；宿主没有 `unhandledRejection` 处理，Node 默认直接退出进程 | `server/builtin-plugins/scheduler.ts:78`；`server/run-pages.ts:47-55` | `await runPages(...)` |
| 2 | 低 | 脚本程序的后台安装、更新只有 2 小时超时，不随插件卸载中止；`dispose` 只释放数据镜像 | `server/environment/installations.ts:236`、`387`、`585` | 登记表持有 `AbortController`，卸载时中止并等待 |
| 3 | 低 | 先异步打开资源、后登记释放。打开期间插件被停用时，`ctx.effect` 抛 `INACTIVE_EFFECT`，已打开的数据镜像不会释放 | `server/environment/index.ts:134-135`、`server/script-manager.ts:836-848`、`builtin-plugins/webui.ts:24-25`、`notification-center.ts:107-108`、`run-pages.ts:47-55`、`plugin-community` `src/lib/community/index.ts:981-990` | 用异步生成器形式的 `ctx.effect`：打开后立即 `yield` 释放函数 |
| 4 | 低 | 卸载时 `clearWakeTasks()` 没有返回给 Cordis。热重载后旧实例的逐个删除可能删掉新实例刚建的同名唤醒任务，最长到下次 15 分钟同步才补回 | `plugin-desktop-session` `src/index.ts:90`、`src/lib/wake.ts:62-80` | 释放函数返回该 Promise |
| 5 | 低 | 数据库连接由存储工作线程直接导入驱动包建立，停用或热重载 `storage-*` 插件不会关闭连接，也不会换掉在用的驱动代码 | `server/storage-worker.ts:18`、`server/storage-driver-loader.ts:17` | 在代码里声明例外：切换驱动需重启 |

缺口 3 的机制：Cordis 4.0.0-rc.13 在停用作用域时先把 `uid` 置空再等待 `apply` 结束（`node_modules/cordis/lib/index.js:382`），之后的 `ctx.effect` 会抛错（同文件 `444-446`）。触发窗口只是 `apply` 尚未结束的那段时间。

### 3.3 没有声明的可选依赖

| 插件 | 读取的服务 | 位置 |
| --- | --- | --- |
| `hosting` | `mas.ui`、`mas.environment`、`mas.notifications` | `server/script-manager.ts:835-842` |
| `environment` | `mas.mirrorchyan`、`mas.field-secrets`、`mas.runner` | `server/environment/index.ts:119-130`、`162` |
| `execution` | `mas.desktop-session` | `builtin-plugins/execution.ts:30` |
| `scheduler` | `mas.desktop-session`、`mas.published-nodes` | `builtin-plugins/scheduler.ts:43-56` |
| `desktop` | `mas.market.upgrades` | `builtin-plugins/desktop.ts:46` |
| `data-management` | `mas.adapters`、`mas.scripts` | `builtin-plugins/data-management.ts:41-42` |
| `notification-center` | `mas.field-secrets` | `builtin-plugins/notification-center.ts:107` |
| `plans` | `mas.access` | `builtin-plugins/plans.ts:152` |
| `webui` | `mas.scripts` | `builtin-plugins/webui.ts:23` |
| `desktop-session` | `mas.scheduler`、`mas.runner` | 该仓 `src/index.ts:48`、`55-56`、`81` |
| `maa` | `mas.runner` | 该仓 `src/index.ts:82`、`93` |
| `mcp` | `mas.access` | 该仓 `src/lib/mcp.ts:36`、`41` |

这些多数是调用时现取，服务重载后能拿到新实例，问题在于插件中心看不到依赖关系。建议规则：调用时现取可以保留，但必须写进 `optionalServices`；需要在对方身上注册东西时用 `ctx.inject`。`mas.access` 由宿主提供（`server/app.ts:216`），实际总是存在；万一缺失，`plans.ts:152` 按允许处理、`mcp.ts:41` 按拒绝处理，两处应统一为拒绝。

## 4. 分阶段迁移方案

会话分工按会话名称推断，需由分派方确认。

### 阶段 0：止血与清理（不改契约）

| 项 | 内容 | 建议会话 |
| --- | --- | --- |
| 0.1 | 缺口 1 | Scheduler |
| 0.2 | 缺口 2、3 | 运行环境归 Game，社区与其余归各插件所有者 |
| 0.3 | 缺口 4 | ChildSession |
| 0.4 | 缺口 5 声明例外 | ORM |
| 0.5 | 补 `optionalServices` | 各插件所有者 |
| 0.6 | 删除 1.4 的重复实现和 2.2 的旧名称、旧跳转 | Adapter、Webui |

- **依赖**：1.4 中 Blockly 部分等工作流合并；删除前先定测试去向（见待决问题 2）。
- **风险**：低。删旧服务名后，很旧的存储插件版本无法加载（测试阶段允许）。
- **验证**：`yarn typecheck`、`yarn test`；为缺口 1 至 3 各加一个「`apply` 期间停用」的测试，断言没有残留镜像。

### 阶段 1：补扩展点（契约优先）

每项先改契约文档，再实现。

| 项 | 扩展点 | 替换掉 | 建议会话 |
| --- | --- | --- | --- |
| 1.1 | 活动登记：插件登记「是否忙碌、暂停启动、收尾」 | 宿主对执行器、调度器、工作流的直接读取和忙碌名单 | Scheduler |
| 1.2 | 插件静态资源与响应头声明 | 社区文件清单与按渠道的 CSP | Webui |
| 1.3 | 插件清单元数据：分组、页面链接、默认启用、等级下限、首次启动 | `builtin-sources.ts` 分组表和 `app.ts` 里的映射 | Market |
| 1.4 | 执行位置登记 | 写死的 `desktop-session` | ChildSession |
| 1.5 | 游戏启动器驱动（仿模拟器驱动） | Starward 分支 | Game |
| 1.6 | 专项能力声明 | `general`、`maafw` 名称判断 | Adapter |
| 1.7 | 插件登记自己的数据模型和备份集合 | `database.ts`、`backup.ts` 里写死的集合 | ORM |

- **依赖**：阶段 0；1.1 要等工作流合并。
- **风险**：中。1.2 放宽了谁能设置响应头，需要限定插件只能给自己的资源设置。1.5 改变游戏配置结构，应保持已有配置可读。
- **验证**：契约测试；`yarn test:browser` 覆盖队列执行位置、游戏配置页和社区验证流程。

### 阶段 2：把越界内容搬出去

顺序：社区验证页面（依赖 1.2）→ Starward（1.5）→ 通用专项（1.6）→ OBS 回放与共享页占位 → 控制台里的执行位置文案（1.4）。

- **依赖**：对应扩展点；外部插件与宿主、SDK 需同批发布。
- **风险**：中到高。社区验证和 Starward 只能在 Windows 实机完整验证。
- **验证**：停用 `community` 后访问验证页面应为 404；停用启动器插件后界面不再出现 Starward；`server/`、`web/` 里搜不到渠道 ID。
- **建议会话**：Adapter、Game、Webui；社区插件没有对应会话，需指定。

### 阶段 3：实现迁入各插件包

按耦合从少到多逐个搬：`mirrorchyan` → `notification-center` → `environment` → `plans` → `history` → `execution` → `scheduler` → `hosting` 与 `scripts` → `webui`。

- **依赖**：阶段 1、2；先定共享代码归属（SDK 导出或注入服务）；改 `build-packages.mjs` 和 SDK 里指向 `server/` 的转发。
- **风险**：高。SDK 导出路径变化会要求 40 多个外部插件同步适配；逐包复制改为单一来源后，可能暴露依赖模块级状态或 `instanceof` 的地方。
- **验证**：每搬一个中心跑 `yarn typecheck`、`yarn test`、`yarn build:packages`，并用打好的包启动一次、停用再启用该插件。
- **建议会话**：Notification、Game、Scheduler、Webui 各管一块，一次只搬一个，避免互相踩文件。

### 阶段 4：拆入口并固定边界

把插件管理器、静态资源服务、认证接口从 `app.ts` 拆成独立模块。加两个测试：宿主模块不得导入契约中心实现；宿主目录不得出现专项、渠道 ID（导入目录等已声明例外除外）。

- **依赖**：阶段 3。
- **风险**：低到中。
- **验证**：上述测试与全量测试。
- **建议会话**：CI/CD 加检查，拆分由 runtime 改动的负责会话做。

## 5. 待决问题

1. 问卷 Y2 要求版本检查、更新、运行前更新由专项适配的模块做，现在下载、校验、解压的编排在运行环境服务里。建议：编排留在运行环境中心，专项模块决定是否和如何更新。是否认可？
2. 问卷 H6（重复实现一律删除）和 L12（主仓保留遗留测试）冲突：删掉宿主旧实现后，相关测试是否搬到对应插件仓？
3. 「壳化」是否要求源码物理迁入各插件包（阶段 3）？建议先做逻辑边界（阶段 0 到 2），阶段 3 单独决定。
4. 可选依赖是否按 3.3 的建议规则写进开发范式？
5. 数据库驱动不支持热切换，是否接受按例外声明处理？
6. `autoMasRuntime.adapters` 这类打包元数据里的专项清单，是否算「宿主出现专项 ID」？
