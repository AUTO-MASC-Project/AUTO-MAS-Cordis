# 宿主壳化：现状盘点、热重载审计与迁移方案

目标来自契约问卷：宿主只是装配插件的壳，功能由内置插件提供；插件按 Cordis 范式开发，支持热重载。本文是盘点和方案。第 3 节的热重载缺口、1.4 的重复实现、安装向导的专项清单和可选依赖声明已经处理，各处有说明；其余内容仍是基准提交时的现状。

- **基准**：提交 `26bc56e8`。主仓行号以该提交为准，外部插件以各仓当时的 HEAD 为准。
- **进行中的改动**：另一会话正在把 Blockly 与工作流合并为内置插件 `workflow`（未提交）。工作流相关文件本文只列现状，不另给方案。
- **方法**：读源码核对。盘点和方案没有运行测试；热重载缺口最初从代码推断，修复时用仓库外的临时脚本逐类复现和复查。
- **分层**：宿主 → 契约中心插件 → 契约插件。

## 结论

1. 装配、加载器和插件管理已经成形，注册类资源（页面、路由、选项源、主题、通知渠道、专项、驱动）基本都按作用域释放。
2. 「壳」还差得远：18 个主仓核心插件的实现全部写在 `server/` 里，`packages/plugins/<ID>/` 只有清单；宿主入口直接认识执行器、调度器、工作流和若干插件 ID。
3. 越界最重的是社区插件的验证页面：由宿主构建、托管并单独设置 CSP。其次是 Starward 启动器和通用脚本专项写在宿主里。
4. 审计出的 5 类热重载缺口已处理：1 至 4 类复现后修复，第 5 类按例外声明（见 3.2）。
5. 可选依赖已统一用 `want` 声明（见 3.3），运行环境插件和部分外部插件还没补。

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

### 1.4 已无运行时引用的重复实现（已删除）

`node-module.ts`、`node-module-worker.ts`、`maa/project.ts`、`maa/managed-project-path.ts` 已删除，测试随实现搬到对应插件仓；`maa/process.ts` 只保留 `readLines`，移到 `server/read-lines.ts`。`blockly-compiler.ts`、`blockly.ts` 现在由工作流引擎和 `workflow` 插件在运行时使用，不再算重复实现。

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

Runtime 安装向导原先带的专项清单（`autoMasRuntime.adapters`）已删除，改为到软件源查找官方专项。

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
- 定时器与子进程有对应清理：社区轮询、桌面分身（倒计时、空闲计时、防睡眠、会话辅助进程、唤醒定时器）、虚拟显示器、OBS 回放、自定义主题的上传超时。
- 执行器、调度器、工作流卸载时中止并等待任务结束；忙碌时禁止重配（`server/app.ts:463-467`）。
- 外部插件页面里的 DOM 监听有对应移除（抽查了 Blockly、社区、插件市场）。

### 3.2 缺口与处理

| # | 级别 | 问题 | 复现情况 | 处理 |
| --- | --- | --- | --- | --- |
| 1 | 中 | 调度中心没有等待 `runPages`，打开数据镜像失败或打开期间停用插件会成为未处理的拒绝，进程可能退出 | 已复现 | 调用处改为 `await` |
| 2 | 低 | 脚本程序的后台安装、更新不随插件停用中止 | 已复现 | 登记表跟踪进行中的安装、更新和维护动作。提供方注销或运行环境停用时中止；运行环境停用时等它们停下 |
| 3 | 低 | 先异步打开资源、后登记释放，打开期间停用插件时资源不归还 | 已复现：数据镜像和模型残留（通知中心再启用时报模型已注册）、工作流引擎未关闭、虚拟显示器临时目录残留 | 先登记释放、再打开。主仓用 `server/features.ts` 的 `owned`，插件仓按同样顺序写 |
| 4 | 低 | 桌面分身停用时不等待唤醒任务同步和清理 | 已复现（计划任务用内存替身）：同步进行中停用会遗留唤醒任务 | 同步依次执行，释放函数等当前同步结束、清理完再返回 |
| 5 | 低 | 停用或热重载 `storage-*` 插件不影响存储线程里的连接和在用的驱动代码 | 不构成缺陷：在用后端的驱动是必需组件，不能停用或卸载；热重载它只是不更换在用的连接和代码 | 在 `server/database.ts` 的 `StorageDrivers` 上声明热重载例外，切换后端或更新驱动后重启生效 |

缺口 3 涉及的位置：`server/` 的运行环境、脚本托管、控制台主题、通知中心、调度页面、权限服务和工作流，以及插件仓 `plugin-community`、`plugin-notification-qqbot`、`plugin-notifications`、`plugin-virtual-display`。其中权限服务、工作流和后三个插件仓是修复时补查到的。

机制：Cordis 4.0.0-rc.13 在停用作用域时先把 `uid` 置空再等待 `apply` 结束（`node_modules/cordis/lib/index.js:382`），之后的 `ctx.effect` 会抛错（同文件 `444-446`）。停用前已经登记的释放函数要等 `apply` 结束才执行，所以在第一次 `await` 之前登记、释放时再等打开结果，资源一定能归还。`apply` 里新增需要等待、停用时要释放的资源时照此处理。

行为变化：停用或改配置重启专项插件、运行环境时，进行中的下载、更新和维护动作会中止。

### 3.3 可选依赖声明

写法见[依赖声明契约](contracts/dependencies.md)：可选依赖写进 `want`。缺少 `mas.access` 时一律按只有管理员可用处理。主仓插件里只有 `environment`（`mas.mirrorchyan`、`mas.field-secrets`、`mas.runner`）还没补。

外部插件仓还没声明的：

| 插件 | 可选服务 |
| --- | --- |
| `baah`、`bettergi`、`hsr`、`m9a`、`maa`、`maaend`、`maafw`、`mss`、`oknte`、`src`、`zenless` | `mas.scripts`（经 `adapterFeature` 的 `options.want` 声明） |
| `maaend` | `mas.database` |
| `oknte` | `mas.files` |
| `appearance`、`notifications` | `mas.settings` |
| `notification-qqbot` | `mas.ui`、`mas.settings` |
| `community` | `mas.notifications` |
| `virtual-display` | `mas.ui` |
| `desktop-session` | `mas.scheduler`、`mas.runner`、`mas.queue-extensions` |
| `mcp` | `mas.access` |
| `blockly`（已弃用） | `optionalServices` 改为 `component.want` |

## 4. 分阶段迁移方案

会话分工按会话名称推断，需由分派方确认。

### 阶段 0：止血与清理（不改契约）

| 项 | 内容 | 建议会话 |
| --- | --- | --- |
| 0.1–0.4 | 热重载缺口，已完成（见 3.2） | — |
| 0.5 | 补 `want` 声明（主仓只差运行环境，外部插件见 3.3） | 各插件所有者 |
| 0.6 | 删除 2.2 的旧名称、旧跳转（1.4 已完成） | Adapter、Webui |

- **风险**：低。删旧服务名后，很旧的存储插件版本无法加载（测试阶段允许）。
- **验证**：`yarn typecheck`、`yarn test`。缺口 1 至 4 的回归用例尚未入库，由 E2E 会话补充：在 `apply` 期间停用插件，断言没有残留镜像、模型和未处理的拒绝。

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
2. 问卷 H6（重复实现一律删除）和 L12（主仓保留遗留测试）冲突：删掉宿主旧实现后，相关测试是否搬到对应插件仓？（已定：搬。）
3. 「壳化」是否要求源码物理迁入各插件包（阶段 3）？建议先做逻辑边界（阶段 0 到 2），阶段 3 单独决定。
4. 可选依赖是否写进开发范式？（已定：用 `want` 声明，见 3.3。）
5. 数据库驱动不支持热切换，现已按例外声明处理。是否认可，还是另立任务支持热切换？
6. `autoMasRuntime.adapters` 这类打包元数据里的专项清单，是否算「宿主出现专项 ID」？（已定：算，已移出。）
