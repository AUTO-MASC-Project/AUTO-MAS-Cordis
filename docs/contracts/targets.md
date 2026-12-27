# C3 启动目标契约

> 所属契约体系与例外原则见 [README.md](README.md)。
> 状态：已实现。§1 的现状数据来自 2026-12-16 实现前对 server/、web/ 与 external/plugin-* 代码的审计。
> 目标读者：宿主（server/、web/）与所有专项适配插件（external/plugin-*）的维护者。

## 0. 一句话

**专项声明自己能在哪些目标上运行、游戏由谁启动；宿主按声明准备模拟器和游戏，把结果放进有类型的 `options.target` 交给专项。宿主里不再出现任何专项 id。**

## 1. 现状与问题

### 1.1 宿主已有的能力

- `Emulators`（server/targets.ts:359）管理模拟器配置，驱动有 adb、mumu、ldplayer、modavd 四种，后三种由插件注册（`registerMumu` / `registerNative`）。
- `Games`（server/targets.ts:546）管理游戏配置，`GameProfile.kind` 只有 `'adb' | 'desktop' | 'starward'`（targets.ts:23），没有云游戏。
- `Games.prepare`（targets.ts:592）按托管上的 `emulatorId` / `gameId` 准备模拟器和游戏，托管型模拟器启动配置里选定的那个实例。只关闭本轮自己启动的进程，借用已在运行的进程。
- `Games.resourceKeys`（targets.ts:577）给出互斥键：`target:emulator:<id>`、`target:game:<id>`、模拟器实例键、`adb:<地址>`、`target:desktop:<exe>`、`target:starward:<biz>`。
- 账号只能覆盖模拟器（`forAccount`，server/execution.ts:111），不能覆盖游戏。

### 1.2 宿主按专项 id 硬编码

| 位置 | 内容 |
|---|---|
| server/script-manager.ts:27 `supportsAccountEmulator` | 只有 general、maa、maafw、m9a、mss、baah、maaend、src 的账号可以单独选模拟器。workspace.ts:332 据此决定账号编辑页显示不显示设备字段 |
| server/targets.ts:335 `starwardWindow` | 只有 maafw、m9a、mss 会在 Starward 启动后等待游戏窗口，而且要宿主动态加载 `./maa/project.ts` 判断控制器类型 |
| server/targets.ts:608 | general、node-module、workflow、flow、flow-step 在未选目标时报"跳过"，其它专项报"上游托管"。后三个 id 已经不存在 |
| external/plugin-desktop-session/src/lib/desktop-session.ts:54 | 桌面分身只允许 general、maafw。server/desktop-session.ts:24 还留着一份同样的、已不再使用的 `WindowsDesktopSession` 副本 |

### 1.3 目标参数写两处、读法各异

- `selectedScript`（targets.ts:187）把解析出的 `address`、`adbPath`、`adbServerPort`、`windowHandle` 同时写进 `script.X` 和 `script.adapterConfig.X`。冲突时还要报错（targets.ts:195）。
- `prepareRun`（script-manager.ts:542）靠 `usesAccountAdbTarget` 删掉托管上的静态 ADB 地址，只有 baah（baah.ts:290，恒为 true）和 src（src.ts:154）声明了它。
- 运行器在 execution.ts:295 再从 `config.address || script.address`、`windowHandle` 自己算一遍互斥键。
- 各专项的读法：
  - maa：`config.address || script.address`（maa.ts:223），原生模式读 `run.address`（native-maa.ts:71、91）。
  - maafw / m9a / mss：托管字段 `address`、`adbPath`、`windowHandle`（maafw adapters.ts:35），账号字段再覆盖一次（account-settings.ts:16、61）。
  - baah：`(script as { address }).address`（baah.ts:212）。
  - src：读 `script.emulator`、`script.game`、`script.address`，自己推断该用哪个地址（src.ts:145），在 `mas/before-targets` 里自己占用 ADB（src index.ts:12）。
  - virtual-display：读 `script.game.kind === 'desktop' | 'starward'`（index.ts:23）。

### 1.4 自己启动游戏的专项

| 专项 | 做法 | 问题 |
|---|---|---|
| okww | 托管字段 `gameEnabled` / `gamePath` / `gameArguments` / `gameWait`（okww-game.ts:120）；`startGame`（okww-game.ts:152）直接 spawn 客户端、固定等待；成功后等 90 秒让游戏自行退出再强杀（okww-run.ts:164） | 重复实现宿主桌面启动；没有互斥键 |
| oknte | 托管字段 `gameLaunch` / `gameLauncher` / `gameArgs` / `gameWaitSeconds` / `gameCloseOnFinish` / `gameForceClose`（oknte.ts:135）；`launchGame`（oknte-game.ts:67）先关掉常驻启动器，再带 `/autoplay` 拉起启动器，等 `HTGame.exe` 的窗口；`settleGame`（oknte-game.ts:99）收尾 | 同上，且"启动器 ≠ 游戏进程"这种模式宿主不支持 |
| bettergi | 账号字段 `gamePath`（bettergi-account.ts:55）；`ensureGame`（bettergi-run.ts:74）路径不同就关掉其它原神客户端再启动；托管字段 `closeGame`（bettergi.ts:131）结束后不论谁启动都关 | 同上；游戏路径存在账号里，不能复用 |
| zenless | 账号字段 `gamePath`（zenless-instance.ts:163）写进一条龙实例配置的 `game_path`，由一条龙启动；`closeGame` 兜底 taskkill（zenless.ts:160） | 一条龙必须自己启动和登录，属于正当例外，但目前未声明；路径存在账号里 |
| maaend | MaaEnd 的 `LaunchGamePC` 前置任务启动游戏，并设置区服、HDR、分辨率（overlay.ts:253） | 正当例外，未声明 |
| hsr | M7A / SRA 自己启动本地游戏或云·星铁（hsr.ts:162、190） | 正当例外，未声明 |
| whimbox | 奇想盒一条龙自己启动游戏，并按账号轮换重启（whimbox-settings.ts:131） | 正当例外，未声明 |

### 1.5 其它

- 游戏路径散落在专项字段里（okww、oknte、bettergi、zenless 各一份），同一个游戏不能被多个托管或账号复用。
- 没有云游戏目标。三月七能跑云·星铁，但宿主不知道，无法加互斥键。
- Web 端 `TargetsPage.vue:18`、迁移导入 `server/migration/targets.ts:87` 都写死了 `adb | desktop | starward`。

## 2. 契约

### 2.1 目标种类

| 种类 | 含义 | 宿主准备什么 |
|---|---|---|
| `emulator` | 任何经 ADB 控制的安卓设备：模拟器实例、ADB 地址、真机 | 设备始终由宿主准备并占用。安卓应用由谁拉起取决于游戏配置：填了包名由宿主拉起，没填由脚本拉起。这**不算**例外 |
| `pc` | 本机的桌面游戏，直接启动或经启动器 / Starward 启动 | 按声明由宿主或脚本启动 |
| `cloud` | 云游戏客户端（云·原神、云·星铁这类） | 由云游戏插件（`CloudProvider`）启动，或由脚本自己连接 |
| `other` | 宿主不建模的目标：脚本按自己的配置连接设备或启动游戏 | 什么也不做，不加目标互斥键 |

### 2.2 专项声明

```ts
// server/adapters.ts
export type TargetKind = 'emulator' | 'pc' | 'cloud' | 'other'
export type TargetClose = 'started' | 'always' | 'never'
export type TargetRunning = 'restart' | 'reuse'

export type TargetSupport =
  | { kind: 'emulator' }
  /** launch 默认 'host'。'script' 必须声明 target.self-launch 例外，scope 写上种类。 */
  | { kind: 'pc' | 'cloud'; launch?: 'host' | 'script' }
  /** 允许不选目标运行。note 作为「上游托管」阶段的说明；不写时该阶段显示「跳过」。 */
  | { kind: 'other'; note?: string }

export type AdapterTargets = {
  supports: TargetSupport[]
  /** 账号能否单独选择模拟器和游戏。默认 true。 */
  perAccount?: boolean
  /** 能否在桌面分身中运行（启动的进程必须走 options.launchProcess）。默认 false。仅支持 Windows，其他系统上声明了也会被宿主拒绝。 */
  desktopSession?: boolean
  /** pc 由宿主启动时，是否必须等到游戏窗口才交给专项。游戏配置勾选了「等待主窗口」时总是等待。云游戏的就绪由提供方负责。 */
  window?: (script: Readonly<Script>) => boolean | Promise<boolean>
  /** 用户选「跟随专项」时的关闭策略。默认 'started'。 */
  close?: TargetClose | ((script: Readonly<Script>) => TargetClose)
  /** 运行前 pc 游戏已经打开时怎么办（用户选「跟随专项」时）。默认 'restart'：关闭后重新打开。
   *  只有脚本自己能把游戏带回可用状态（例如自己登出再登录另一个账号）时才声明 'reuse'。 */
  running?: TargetRunning | ((script: Readonly<Script>) => TargetRunning)
  /** 能运行的游戏，取值见 §2.11，例如 ['genshin'] 或只接受某个区服的 ['genshin:cn']。不写表示不限。 */
  games?: readonly string[]
  /** 成功结束后，先等游戏自己退出的最长秒数（0 至 3600；脚本会自行退出游戏时填写，可按托管和账号返回），再按关闭策略收尾。 */
  exitGraceSeconds?: number | ((script: Readonly<Script>) => number)
  /** 宿主即将启动 pc 游戏（不是借用已运行的进程）之前调用。可以清理冲突进程、补充启动参数。
   *  游戏将在分身中启动时 options.executionTarget 为 'desktop-session'，只应清理分身内的进程。 */
  beforeLaunch?: (plan: TargetPlan, options: TargetRunOptions) => Promise<{ args?: string[] } | void>
}

export type AdapterSpec = {
  // ...现有字段
  /** 不写等于 { supports: [{ kind: 'other' }] }，且界面不显示目标选择。 */
  targets?: AdapterTargets
}
```

注册时的检查（`AdapterCatalog.register`）：

1. 每个 `launch: 'script'` 的种类都要有 `kind: 'target.self-launch'` 的例外，且 `scope` 包含该种类，否则拒绝注册。
2. `supports` 不能为空，同一种类不能重复。
3. 数值形式的 `exitGraceSeconds` 必须介于 0 至 3600；函数形式的返回值在使用时截到这个范围。
4. `games` 写了就不能为空，每一项须是「游戏」或「游戏:区服」的标识格式。标识不在目录里不拒绝注册，因为登记它的插件可能还没启用。

### 2.3 游戏配置（GameProfile）

游戏的安装路径、可执行文件、启动参数只存在宿主的游戏配置里，多个托管、多个账号可以引用同一份。专项不再自己设计"游戏路径"字段。

```ts
// server/targets.ts
export type GamePlatform = 'android' | 'pc' | 'cloud'

export type GameProfile = Row & {
  name: string; enabled: boolean; timeoutSeconds: number
  platform: GamePlatform
  /** 就绪后再等待的秒数（原版 WaitTime），默认 0。 */
  settleSeconds?: number
  // android
  packageName?: string; activity?: string; address?: string; adbPath?: string
  // android / pc
  /** 哪个游戏、哪个区服，例如 'genshin:cn'，见 §2.11。Starward 和云游戏由 gameBiz、service 决定，不另存。 */
  identity?: string
  // pc
  launcher?: 'exe' | 'starward' | 'url'
  /** exe：启动程序。经启动器拉起时这里是启动器。 */
  command?: string; args?: string[]; cwd?: string
  /** 游戏本体进程，与 command 不同时填写（经启动器拉起、Starward）。绝对路径，或只填文件名按进程名匹配。 */
  windowExecutable?: string
  waitForWindow?: boolean
  gameBiz?: string; installPath?: string
  /** url：启动链接，例如 steam://rungameid/123。仅适用于 Windows。 */
  url?: string
  // cloud
  /** 云游戏服务，取值见 cloudServices 和已注册的 CloudProvider。 */
  service?: string
}
```

- 旧的 `kind: 'adb' | 'desktop' | 'starward'` 删除，对应 `platform: 'android'`、`platform: 'pc', launcher: 'exe'`、`platform: 'pc', launcher: 'starward'`。不做数据迁移，旧配置需要重新保存。
- `launcher: 'exe'` 且填了 `windowExecutable`：宿主启动 `command`，启动器提前退出不算失败；以 `windowExecutable` 的新进程作为本轮的游戏进程，等待它（和它的窗口，如需要）出现。
- `launcher: 'url'`：宿主用当前用户注册的协议打开 `url`，只接受自定义协议，拒绝 `http`、`https`、`file` 等网页和文件地址。须填写 `windowExecutable`，宿主靠它判断游戏是否已打开、等待就绪和收尾。
- Starward 没填安装目录和游戏进程时，按区服对应的游戏文件名匹配进程。
- 桌面进程匹配（`TargetHost.desktop`）支持"只填文件名"：按映像名匹配，互斥键用小写文件名。

### 2.4 选择与运行快照

- 托管保存 `emulatorId`、`gameId`、`targetClose`（关闭策略）和 `targetRunning`（游戏已打开时怎么办）。后两项空表示跟随专项。
- 托管型模拟器配置（MuMu、雷电、ModAVD 等驱动）就是一个具体实例：编辑器必须选「模拟器实例」（选项源 `emulators.form-instances`，按多开器程序列出实例，已被同一多开器其他配置占用的实例禁用），保存为 `instanceIndex`，同一驱动和多开器程序下一个实例只能属于一个配置。托管和账号只选配置，不再单独选实例。自动发现为每个实例各建一个配置；从原版迁移时，同一个原版模拟器按脚本用到的实例拆成多个配置（`<原 id>-<实例>`）。
- 账号保存 `emulatorId`、`gameId`，仅当 `targets.perAccount !== false` 时可编辑；`forAccount` 一并覆盖 `gameId`。账号留空的一半继承托管；账号选了桌面或云游戏时不再继承托管的模拟器，账号选了模拟器而托管用的是桌面或云游戏时不再继承该游戏（`accountTarget`，server/execution.ts），所以账号可以换用另一种目标。
- 保存时校验：选的模拟器 / 游戏的种类必须在 `supports` 里（安卓游戏算 `emulator`，pc 游戏算 `pc`，云游戏算 `cloud`），引用的配置必须存在（否则报"关联的模拟器不存在""关联的游戏不存在"）。下拉框只列出支持的平台；已保存但被过滤掉的选择仍列出，并标注"已停用""平台不受支持""不是该专项的游戏"或"配置已删除"，以便用户看清并改选。
- 表单不提供的字段在保存时清空：专项不支持模拟器时清空 `emulatorId`，不支持任何游戏平台时清空 `gameId`，只支持 `other` 时清空 `targetClose`，不支持 pc 时清空 `targetRunning`。这样旧数据里专项不支持的关联不会让托管或账号无法保存。
- 选的游戏能认出是哪个游戏，而专项的 `games` 不包含它时拒绝保存和运行（§2.11）。
- 「结束后关闭」和「游戏已在运行时」的「跟随专项」选项取值 `'adapter'`（Element Plus 把空字符串当作未选择），保存为未设置。
- `prepareRun` 把选择解析成 `script.target: TargetPlan`，取代原来的 `script.emulator` / `script.game` 快照：

```ts
// server/targets.ts
export type TargetPlan = {
  kind: TargetKind
  /** pc / cloud 按声明；emulator 恒为 'host'（设备）；other 为 'script'。 */
  launch: 'host' | 'script'
  close: TargetClose
  /** 运行前 pc 游戏已打开时：关闭后重新打开，或继续使用。 */
  running: TargetRunning
  emulator?: EmulatorProfile
  /** 托管型模拟器的实例编号，取自模拟器配置的 `instanceIndex`。 */
  instance?: string
  game?: GameProfile
}
```

  未选目标时 `kind: 'other'`。专项不支持 `other` 又没选目标时，`configurationIssues` 报 `kind: 'target'` 的问题"请选择启动目标"，运行前拒绝。

### 2.5 运行时交付：`options.target`

```ts
// server/run-lifecycle.ts
export type AdbEndpoint = { serial: string; adbPath: string; serverPort?: number; env?: Record<string, string> }
export type TargetProcess = { pid?: number; windowHandle?: number; started: boolean }

export type RunTarget =
  | { kind: 'other' }
  | { kind: 'emulator'; adb: AdbEndpoint
      emulator?: { id: string; name: string; driver: string; instance?: string }
      app?: { gameId: string; name: string; packageName?: string; activity?: string; identity?: GameIdentity; started: boolean } }
  | { kind: 'pc'; launch: 'host' | 'script'; close: TargetClose
      game: { id: string; name: string; launcher: 'exe' | 'starward' | 'url'; executable?: string; args: string[]; cwd?: string
        windowExecutable?: string; installPath?: string; gameBiz?: string; url?: string; identity?: GameIdentity }
      process?: TargetProcess }
  | { kind: 'cloud'; launch: 'host' | 'script'; close: TargetClose
      game: { id: string; name: string; service: string; executable?: string; args: string[]; identity?: GameIdentity }
      process?: TargetProcess; session?: Record<string, unknown> }

export type RunOptions = {
  // ...现有字段
  /** 宿主解析并准备好的启动目标。总是提供；未选目标时为 { kind: 'other' }。 */
  target?: RunTarget
}

export type PreparedTargets = { script: Script; target: RunTarget; close: (outcome: RunOutcome) => Promise<void> }
```

规则：

1. **专项只读 `options.target`。** 不再读 `script.address`、`script.adbPath`、`script.windowHandle`、`script.emulator`、`script.game`，也不在自己的字段里保存 ADB 地址或窗口句柄。`mas/before-targets` 监听者可以读 `script.target`（计划，尚未启动）。
2. **宿主不再写两处。** `selectedScript` 删除；唯一保留的写入是把 `adb.env`（非默认 ADB 服务端口）合并进 `script.env`，让专项启动的任何进程都连到同一个 ADB 服务。
3. **`launch: 'script'` 时**宿主不启动游戏，但照常解析游戏配置、加互斥键、按关闭策略收尾；`game` 里的路径、程序和参数照常交付，专项必须把脚本能接收的部分交给它，而不是另存一份；§3.3 列出各专项交了什么。脚本接收不了的部分（例如三月七不接受启动参数）在 `target.self-launch` 例外里写明，运行时游戏配置填了这样的内容就在运行日志里记一行。只在本轮生效：写脚本自己的配置要走 `options.files`，结束后还原。同理，maaend 选模拟器时宿主只启动并占用设备，MaaEnd 按实例自己的设备设置连接，说明里要求两者指向同一设备。
4. **互斥键只由宿主计算**（`Games.resourceKeys`，基于 `TargetPlan`）。execution.ts 里按 `address` / `windowHandle` 临时算键的代码删除。新增 `target:cloud:<service>`；`windowExecutable` 也生成 `target:desktop:` 键。
5. **重试不重新准备目标**，和现在一样。

### 2.6 宿主启动流程（pc）

1. 按可执行文件（有 `windowExecutable` 时按它）查找已运行的进程，找到时按 `running` 处理。取值顺序：托管的 `targetRunning` → 专项的 `running` → `'restart'`。直接启动、Starward、启动链接和 `launch: 'script'` 用同一规则。
   - `restart`：结束全部匹配的进程，确认退出后再启动，这样每轮都从刚打开的状态开始。15 秒内没有退出，或权限不足无法结束时，运行失败并提示手动关闭、以管理员身份运行或改为「继续使用」。
   - `reuse`：唯一一个时借用（`started: false`）；有多个但其中恰好一个有窗口时借用这个（例如崩溃残留的无窗口进程）；否则报错。`launch: 'script'` 时宿主不动它，由脚本自己接管。
   - 只结束游戏进程，不结束启动器。用 Steam 这类平台客户端启动时必须填写 `windowExecutable`，否则宿主会把平台客户端当作游戏。
   - 一次运行只在开始时处理一次，重试不再重开。
2. 要启动时先调用专项的 `beforeLaunch`，它返回的 `args` 替换游戏配置的参数（专项只应追加，例如 OK-WW 的 `-krqlv=hd`、OK-NTE 的 `/autoplay`）。
3. 启动、等待进程（和窗口，见 `window` 声明或 `waitForWindow`）、再等 `settleSeconds`。
4. 收尾（`close(outcome)`）：
   - 成功且 `exitGraceSeconds` 大于 0：先等游戏自行退出，最多这么多秒。只等关闭策略会关闭的进程：`never` 时不等；`started` 时不等借用的进程，只等本轮启动的或运行期间新出现的。
   - 然后按关闭策略：`started` 只关本轮启动的进程（含启动器）；`always` 连借用的也关；`never` 不关。
   - 关闭策略取值顺序：托管的 `targetClose` → 专项的 `close` → `'started'`。

Starward 和启动链接的窗口等待由 `window` 声明决定，`starwardWindow` 里的专项 id 列表删除。

### 2.7 云游戏

```ts
// server/targets.ts
/** 内置的服务名单，只用于显示；启动能力由插件提供。 */
export const cloudServices = [
  { value: 'cloud-genshin', label: '云·原神' },
  { value: 'cloud-starrail', label: '云·星铁' },
  { value: 'cloud-zzz', label: '云·绝区零' },
]

export type CloudProvider = {
  service: string; label: string
  /** 启动或连接云游戏，失败时抛错；需要收尾的动作推入 undo。 */
  prepare(profile: GameProfile, options: TargetRunOptions, undo: (() => Promise<void>)[]): Promise<{ pid?: number; windowHandle?: number; session?: Record<string, unknown> }>
}

export class Games {
  // ...
  registerCloud(provider: CloudProvider): () => void
}
```

- 游戏配置页的"云游戏"平台列出 `cloudServices` 与已注册服务的并集。
- 专项声明 `{ kind: 'cloud', launch: 'host' }` 而所选服务没有已注册的提供方时，`configurationIssues` 报"云游戏「X」没有可用的启动插件"。
- `launch: 'script'`（例如三月七自己连云·星铁）不需要提供方，宿主只加 `target:cloud:<service>` 互斥键。
- 目前没有云游戏提供方插件，见 §4。

### 2.8 桌面分身

> **仅支持 Windows。** 桌面分身是 Windows 的子会话，其他系统没有对应功能。

非 Windows 上的行为：

- 执行位置为桌面分身的运行和队列预检由 `desktopSessionIssue` 直接拒绝，原因写明仅支持 Windows 和当前系统，不要求先启用桌面分身插件，也不改到主桌面运行。
- 桌面分身插件仍可启用（它还提供电源动作等功能），启用时在日志中告警。`DesktopSession` 中需要分身的方法抛出错误。`deferStartup` 返回 `undefined`，表示不等待。
- 游戏配置的「在桌面分身中运行」不能打开。已打开的配置保留原值并显示该选项，用户可以关闭。保存其他字段不会改变它。

各系统通用的规则：

- 一次运行整体在主桌面或整体在分身中。队列的执行位置选了桌面分身，或所选桌面游戏勾选了「在桌面分身中运行」（`GameProfile.desktopSession`）时，运行进入分身。后者由 `prepareRun` 把快照的 `executionTarget` 置为 `desktop-session`，因此判断执行位置要看 `prepareRun` 的结果。
- 宿主在调用 `DesktopSession.ready` 之前检查：当前系统是 Windows，专项声明了 `desktopSession: true`，目标为 `pc` 或 `other`。`emulator` 与 `cloud` 不能进入分身。检查由 `desktopSessionIssue`（server/adapters.ts）完成，运行准备和队列预检都调用它，预检按 `prepareRun` 得到的目标种类判断。
- 插件的 `ready()` 只检查会话本身（在 Windows 上，已连接或有保存的密码），不认识专项 id。运行准备随后调用 `open(signal)`，未连接时自动连接。
- `host(base)` 返回在分身中启动、查找和打开程序的 `EnvironmentHost`，其余能力沿用 `base`。宿主把它交给 `Environment.prepare` 的 `place` 参数，借用、等待窗口、就绪后等待和关闭策略与主桌面相同。`options.target.process` 中的窗口句柄只在分身内有效，专项须把使用它的程序交给 `options.launchProcess`。
- 宿主默认的 `desktop()` 只返回本会话的进程，主桌面与分身互不借用、互不关闭对方的游戏。互斥键不区分会话，同一游戏不会在两边同时运行。
- `beforeLaunch` 的 `options.executionTarget` 表示游戏将在哪里启动。专项自己结束进程时只处理运行所在会话的进程，主桌面和分身中的同名程序互不影响。
- 分身由桌面分身插件创建和注销，专项和它运行的脚本只在其中运行。插件只接管和注销自己创建的分身；其他程序（例如 BetterGI）创建的分身存在时运行报错，不借用。
- 分身中的运行不触发 `mas/before-targets`，虚拟显示器等针对主桌面的准备不适用于分身。
- 宿主删除 server/desktop-session.ts 中未使用的 `WindowsDesktopSession` 和 server/desktop-session-native.ts，只保留 `DesktopSession` 接口。

### 2.9 可声明的例外

| kind | 含义 | 宿主怎么处理 | 当前用例 |
|---|---|---|---|
| `target.self-launch` | 选定的 pc / cloud 游戏由脚本自己启动 | 照常解析游戏配置、交付 `options.target`、加互斥键、按关闭策略收尾；专项详情页显示"游戏由脚本启动" | zenless（一条龙登录与切号）、maaend（`LaunchGamePC` 设置区服 / HDR / 分辨率）、hsr（三月七 / SRA 自行启动本地游戏和云·星铁）、whimbox（一条龙按账号轮换重启游戏） |

`scope` 写上种类，例如 `['pc', 'cloud']`。

### 2.10 实现细节

- 一次运行只有一种目标：模拟器只能与安卓游戏一起选，选了 pc / 云游戏时不能再选模拟器。账号覆盖后的组合同样要满足声明。
- 安卓游戏没有关联模拟器时必须填 ADB 地址（不论是否填包名），否则 `configurationIssues` 报"安卓游戏缺少 ADB 地址"，因为 `options.target.adb` 总要给出。
- 关闭策略对所有宿主管理的目标生效。模拟器和安卓应用默认只关闭本轮启动、并且收尾时仍能确认是同一个的进程；用户可以改为「总是关闭」（连运行前已打开的也关）或「不关闭」（模拟器留着给下一个托管用）。真机或没有配置启动程序的 ADB 设备不会被关闭。
- 模拟器和安卓应用在运行前已打开时总是继续使用，`running` 不作用于它们。
- 云游戏的关闭由提供方推入的 `undo` 完成，`never` 时不执行；由脚本连接的云游戏（`launch: 'script'`）没有提供方，宿主不关闭，界面在「结束后关闭」的说明里注明。
- `other` 目标宿主什么也不做，也不执行关闭策略和 `exitGraceSeconds`。脚本按自身配置启动游戏时，收尾仍由专项负责：bettergi 结束后关闭原神客户端（原版默认行为），zenless 带 `-c` 时兜底结束游戏进程，oknte 带 `-e` 时等游戏自行退出最多 90 秒再交给下一个账号。选了 pc 游戏配置时这些收尾交给宿主。
- pc 的 `started`：宿主启动时是本轮启动的进程（直接启动的进程、启动器和经启动器出现的游戏进程）；`launch: 'script'` 和不等待窗口的 Starward、启动链接启动时，是运行期间新出现的游戏进程（按 `windowExecutable` 或启动程序匹配，运行前已在的不算）。`always` 关闭所有匹配的进程。
- 结束进程用 `TargetHost.terminate(pid)`；借用的进程在 `started` 下不会被关闭。
- Starward 和启动链接启动前也调用 `beforeLaunch`，返回的 `args` 被忽略（链接不带参数）。
- `games.options` 的 `platforms`、`games` 可以是字符串数组，也可以是逗号分隔的字符串；托管与账号表单通过 `fixed` 传入，只列出专项支持的平台和游戏。

### 2.11 游戏与区服

```ts
// server/environment/game-catalog.ts
export type GameIdentity = { game: string; server?: string }
export type GameDefinition = {
  id: string; name: string
  servers?: readonly { id: string; name: string; packages?: readonly string[] }[]
  /** 能唯一认出这个游戏的桌面程序文件名。通用的文件名（例如 Client-Win64-Shipping.exe）不写。 */
  executables?: readonly string[]
}
// GameRegistry.registerGame(definition): () => void
```

- 目录只记录游戏本身的事实（名称、区服、程序名、包名），不写哪个专项支持它。内置目录之外的游戏由插件用 `registerGame` 登记，同一标识不能登记两次。
- 标识写作「游戏」或「游戏:区服」，例如 `genshin`、`genshin:cn`。
- 判断一份游戏配置是哪个游戏，依次看：用户选的 `identity`、Starward 的 `gameBiz`、云游戏的 `service`、程序文件名、安卓包名。认不出就是未知。旧配置不用重新保存。
- 用户选的游戏与程序文件名或包名认出的不同，保存游戏配置时报错。
- 专项声明了 `games` 时：认得出且不在其中的游戏从下拉框去掉，选中时不能保存、不能运行；未知的游戏照常列出和运行，专项仍可在 `validateRun` 里检查。声明限定了区服而配置的区服未知时放行。
- 结果放进 `options.target` 的 `identity`，专项不自己从路径猜区服。

## 3. 迁移计划

不做兼容层和数据迁移：游戏配置要按新平台重新保存，专项里删掉的游戏字段需要用户改为选择游戏配置。

### 3.1 宿主

- server/adapters.ts：新增 `AdapterTargets` 等类型、注册检查和 `desktopSessionIssue`；删除 `usesAccountAdbTarget`；`general` 声明 `supports: emulator / pc / cloud / other`、`desktopSession: true`。
- server/targets.ts：新 `GameProfile`、`TargetPlan`、`CloudProvider`、`registerCloud`、`cloudServices`；`prepare(script, options, targets?)` 返回 `RunTarget`；`windowExecutable` / 按名匹配 / `settleSeconds` / `beforeLaunch` / 关闭策略 / `exitGraceSeconds`；删除 `selectedScript`、`explicit`、`starwardWindow` 的 id 列表、`stage` 的 id 列表。游戏配置表单按平台重排。
- server/script-manager.ts：删除 `supportsAccountEmulator`；账号 `gameId`；按声明校验；`prepareRun` 生成 `script.target`；`configurationIssues` 增加 `target` 问题。
- server/execution.ts：`forAccount` 覆盖 `gameId`；删除按 `address` / `windowHandle` 算键；`target` 交给专项；`close(outcome)`。
- server/workspace.ts：托管与账号的"关联设备"按声明显示字段，新增"游戏已在运行时"和"结束后关闭"。
- server/builtin-plugins/execution.ts、server/builtin-plugins/scheduler.ts（队列预检）、server/desktop-session.ts：见 §2.8。
- server/migration/targets.ts：导入生成新形态的游戏配置（原版 `Client` → `pc` / `exe`，`ProcessName` → `windowExecutable`，`WaitTime` → `settleSeconds`，`IfForceClose` → 托管 `targetClose: 'always'`）。
- web/plugin-pages/TargetsPage.vue：按 `platform` / `launcher` 显示。
- SDK：`packages/plugin-sdk/src/server/targets.ts`、`adapters.ts`、`run-lifecycle.ts` 导出新类型。

### 3.2 专项

每个专项都用 `games` 声明自己运行的游戏（§2.11）：maa `arknights`、baah `blue-archive`、src 和 hsr `starrail`、maaend `endfield`、m9a `reverse-1999`、mss `stella-sora`、okww `wuthering-waves`、oknte `neverness-to-everness`、bettergi `genshin`、zenless `zenless`、whimbox `infinity-nikki`。maafw 和通用脚本不限定游戏。没有专项声明 `running: 'reuse'`：安卓专项的模拟器本来就会复用，桌面专项都从刚打开的游戏开始。

| 专项 | 声明 | 改动 |
|---|---|---|
| maa | emulator、other（note：由 MAA 按自身设备配置连接） | `--addr` 和原生模式的连接地址改读 `options.target.adb.serial` |
| maafw、m9a、mss | emulator、pc、other；`window` 按控制器是否为 Win32 判断（mss 只支持 Win32 控制器，恒为 true）；`desktopSession: true` | 删除托管与账号的 `address`、`adbPath`、`windowHandle` 字段，改读 `options.target`（`adb`、`process.windowHandle`）；`fromLegacy` 不再映射设备字段 |
| baah | emulator、other | 删除 `usesAccountAdbTarget`；设备地址读 `options.target` |
| src | emulator、other | 删除 `usesAccountAdbTarget` 和保存在托管里的 `address`；`before-targets` 改读 `script.target`；运行时地址读 `options.target` |
| maaend | emulator、pc（script）、other；`target.self-launch`；`desktopSession: true` | 启动器路径按 §3.3 交给 MaaEnd。MaaEnd 没有接收设备的接口，说明中写明所选模拟器须与 MaaEnd 实例指向同一设备 |
| okww | pc（host）、other；`window: () => true`；`beforeLaunch` 追加 `-krqlv=hd`；`exitGraceSeconds: 90`；`desktopSession: true` | 删除 `gameEnabled` 等四个字段与 `startGame` / 收尾逻辑；`validateRun` 检查所选游戏是 `Client-Win64-Shipping.exe`；说明建议「就绪后等待」60 秒（原 `gameWait` 默认值） |
| oknte | pc（host）、other；`window: () => true`；`beforeLaunch` 关掉常驻启动器、追加 `/autoplay`；`exitGraceSeconds` 在账号带 `-e`（exitOnFinish）时为 90，否则为 0；`desktopSession: true`；不支持 Starward 和启动链接，因为启动器需要参数 | 删除六个游戏字段和 `launchGame` / `settleGame`；用户建游戏配置：启动程序选启动器，游戏进程填 `HTGame.exe`，「就绪后等待」建议 60 秒；`other` 目标且带 `-e` 时插件自己等游戏退出 |
| bettergi | pc（host）、other；`close: 'always'`；`beforeLaunch` 关掉同一会话中路径不同的原神客户端，在分身中补充无边框 1920×1080 参数；`desktopSession: true`，分身中以 `--instance childSession` 启动（BetterGI 0.63 以上） | 删除账号 `gamePath`、托管 `closeGame` 字段和 `ensureGame`；混服账号改为账号单独选游戏配置；`other` 目标结束后插件自己关闭原神客户端 |
| zenless | pc（script）、other；`close` 随 `afterDone`；`target.self-launch`；`desktopSession: true` | 删除账号 `gamePath`，`game_path` 改写 `options.target.game.executable`；`validateRun` 检查所选游戏配置指向 `ZenlessZoneZero.exe`，原生配置模式拒绝选择游戏配置；兜底 taskkill 只在 `other` 目标时保留 |
| hsr | pc（script）、cloud（script）、other；`perAccount: false`；`target.self-launch`；`desktopSession: true` | 游戏路径按 §3.3 交给三月七和 SRA；三月七在分身中经 `options.launchProcess` 执行，且要求 MASC 以管理员身份运行（非管理员时三月七经自己的计划任务启动工作进程，会落在主桌面） |
| whimbox | pc（script）、other；`perAccount: false`；`target.self-launch` | 启动器路径按 §3.3 交给奇想盒 |
| desktop-session | — | `ready()` 删除专项 id 与目标检查；提供 `open()` 与 `host()` |
| virtual-display | — | 改读 `script.target?.kind === 'pc'` |
| node-module | 不声明（等于只支持 other，不显示目标选择） | 无 |
| emulator-mumu / ldplayer / modavd、maafw-projects | — | 无（驱动接口不变） |

### 3.3 由脚本启动时交给脚本的内容

| 专项 | 路径和程序 | 启动参数 |
|---|---|---|
| zenless | 游戏本体写进实例的 `game_path` | 写进实例的高级启动参数并打开「启用启动参数」；账号填了启动参数时以账号为准 |
| hsr（三月七） | 游戏本体写进 `config.yaml` 的 `game_path`。三月七账号单独设置了客户端时以那个为准 | 三月七不接受 |
| hsr（SRA） | 写进本轮临时档案的 `startGame`，并关闭「使用全局路径」 | SRA 的参数在全局设置里，不随档案传入，不接受 |
| maaend | 启动程序是 `Launcher.exe` 时写进「启动游戏」前置任务的启动器路径 | MaaEnd 经启动器界面启动，不接受 |
| whimbox | 启动程序是 `launcher.exe` 时写进 `config.json` 的 `launcher_path` | 奇想盒经启动器界面启动，不接受 |

## 4. 将来 / 待定

- **云游戏提供方插件**：本契约只定义 `CloudProvider` 和互斥键。第一个提供方（例如米哈游云游戏 PC 客户端）要解决登录态、排队和时长，单独立项。
- **启动器识图登录**：OK-NTE 经启动器界面登录、OK-WW 经官方启动器进入都依赖 OCR，不在宿主范围内。
