# C1 配置隔离契约（设计稿）

> 所属契约体系与例外原则见 [README.md](README.md)。

> 状态：已实现（宿主 `server/managed-files.ts`，2026-12-15）。下文接口以代码为准。
> 目标读者：宿主（server/）与所有专项适配插件（external/plugin-*）的维护者。

## 0. 一句话

**在 MASC 里跑过一次脚本以后，用户单独打开这个脚本，看到的配置、行为必须和没跑过一样。**
专项适配的配置由 MASC 自己保存。启动时交给脚本，结束后脚本目录恢复原样，崩溃以后也要能恢复。

## 1. 现状与问题

### 1.1 七种写法

目前每个专项各写了一套"改配置 → 跑 → 还原"，可以归成四类：

| 模式 | 含义 | 风险 |
|---|---|---|
| ① 参数 / 内存 / 临时副本 | 配置走命令行参数，或者在临时目录生成一份交给脚本，不碰脚本目录 | 无 |
| ② 原地改 + 日志 + 启动恢复 | 只改托管键，改前写日志，结束还原，崩溃后启动时恢复 | 低 |
| ③ 原地改 + 仅 finally 还原 | 正常结束会还原，进程被强杀就留在被改过的状态 | 中 |
| ④ 永久改写 | 改了不还原 | 高 |

### 1.2 各适配器审计结果（2026-12-15，external/ 最新代码）

| 适配器 | 写入位置 | 模式 | 问题 |
|---|---|---|---|
| maa（CLI / WPF）、maafw、m9a、mss、maafw-projects | 参数或临时目录 | ① | — |
| hsr（M7A / SRA） | M7A 走参数；SRA 的 profile 写到 MASC 临时目录 | ① | — |
| okww 源码版 | 参数 | ① | — |
| baah | 原地托管键 + 明文日志 + 插件启动时恢复 | ② | 样板实现之一 |
| src | 原地文本替换 + 加密日志 + 启动时恢复 | ② | 启动恢复不检查 SRC 是否正在运行 |
| oknte | 整目录快照 + 标记 | ② | 只在下次运行时才恢复 |
| okww 打包版 configs/ | 整目录快照 + 标记 + 运行检查 | ② | 只在下次运行时才恢复 |
| **okww 打包版 app.json** | `configureLauncher` 改 `auto_start` / `update_method`（okww-game.ts:93） | ④ | 下游限制，不改就无法无窗口自启；问题在于**未声明**，应声明 `isolation.persistent` |
| **zenless（默认 selected 模式）** | `applyAccount` 把账号、明文密码、启动参数、app_list 写进 `config/<NN>/*.yml`（zenless.ts:131、zenless-instance.ts:124） | ④ | 明文是下游限制（一条龙登录只能读明文），应声明 `isolation.plaintext`；但**运行后不还原**是缺陷 |
| maaend | 整文件还原 + 懒恢复；日志打包成功后临时打开 MaaEnd 的 `autoClearLogsOnLaunch`（overlay.ts:309） | ②/③ | 整文件覆盖会丢掉脚本运行中自己写的内容；MaaEnd 启动时会清掉用户自己的日志 |
| whimbox（托管模式） | 整文件还原，日志放在**脚本自己的** `configs/` 里 | ②/③ | 日志写进了脚本目录；懒恢复 |
| bettergi | 原地托管键 + 日志 + 启动恢复（本轮新写的 `bettergi-session.ts`） | ② | 原型实现，会被本契约取代 |
| 宿主 general-extras `withAccountConfig` | 整文件交换 + 回存，备份放在系统临时目录 | ③ | 没有日志，崩溃后原文件丢失 |

### 1.3 根本原因

`docs/adapter-contract.md` §7 只写了一句"由适配器自己恢复，参考 BAAH、SRC"，结果：

- 每个专项重新实现一遍日志格式、加密、BOM、恢复时机、并发检查，质量参差不齐。
- 没有"不许永久改写"的硬约束，审查时也没有统一的检查方法。
- 恢复时机不统一：有的在插件启动时恢复，有的在下次运行时，有的不恢复。
- 宿主看不到适配器改了什么，无法在 UI 上提示"上次的配置还没还原"。

## 2. 契约

### 2.1 隔离等级声明

每个专项必须在 `AdapterSpec` 里声明自己的隔离方式，审查和测试都以它为准：

| 声明 | 允许做什么 |
|---|---|
| `'arguments'` | 只通过命令行参数 / 环境变量 / stdin 传配置，不写任何文件 |
| `'copy'` | 只往 MASC 的数据目录或临时目录写（`PluginFiles.work()` 等），脚本通过参数指向那里 |
| `'managed'` | 必须写进脚本目录时才用。**所有写入都必须经过宿主的 `ManagedFiles` 会话**，不许直接用 `fs` 写脚本目录 |

优先级：`arguments` > `copy` > `managed`。只有脚本不支持指定配置路径时，才允许 `managed`。

### 2.2 硬性规则

1. **不永久改写**：脚本目录下任何文件，运行结束后必须回到运行前的状态。脚本运行期间自己写的内容除外，见规则 3；声明了 `isolation.persistent` 例外的范围除外，见 §2.5。
2. **改前先记录**：任何改动之前，先把原值写进宿主的日志并落盘。日志是先写的（write-ahead）。
3. **只还原自己的值**：键级还原时，只有当前值仍等于 MASC 写入的值才还原。如果脚本运行中自己改了这个键（比如 BetterGI 保存窗口位置），保留脚本的值，并记一条日志。
4. **保留格式**：保留 BOM、缩进风格、换行符和 YAML 注释。JSON 按原缩进重新序列化，YAML 用 `yaml` 的 Document API 修改节点。
5. **敏感数据**：日志里的原值可能含密码或令牌，所以整份日志要密封存储。运行时写进脚本目录的凭据，结束后同样要还原或删除。
6. **新建的东西要登记**：运行时在脚本目录新建的文件或文件夹（临时 profile、注入的 JS 脚本、切号配置组），创建**前**必须 `track`，结束时删除。
7. **不碰脚本的自有状态**：日志、缓存、截图等不在托管范围内，适配器不得删除或改写，也不得借脚本自己的开关去删除。确有必要时声明 `isolation.tool-state` 例外。maaend 临时打开 `autoClearLogsOnLaunch` 的做法属于这一类，见 §6。

### 2.3 由宿主保证的时机

| 时机 | 宿主行为 |
|---|---|
| 运行开始 | 为本次运行创建 `ManagedFiles` 会话，传给 `run()`。创建前先尝试恢复同一安装目录遗留的日志（见 §2.4） |
| 运行结束 | `run()` 返回或抛出后，宿主在 `finally` 中调用 `session.restore()`。适配器也可以在停止脚本后提前调用，重复调用无副作用 |
| 还原失败 | 保留日志，发出 `isolation-restore` 失败通知，运行记录上标注"配置未还原" |
| 宿主 / 插件启动 | 对每份遗留日志执行恢复（受 §2.4 的空闲检查约束） |

适配器只需遵守一条：**`run()` 返回前必须确保自己启动的脚本进程已经退出。** 否则脚本可能在还原之后再把配置写回去。现有适配器基本都在 finally 中停止脚本，这一点需要在迁移时逐个确认。

### 2.4 恢复与空闲检查

- 日志按专项归属。同一专项的恢复和会话操作由宿主串行执行；本进程内仍在进行的会话不会被当成遗留日志恢复。
- 适配器可以提供 `isolation.idle(files)`，参数是遗留日志涉及的文件，用来判断这些文件所属的脚本是否正在运行（例如检查 BetterGI.exe、OK-WW 进程）。返回原因字符串时跳过本次恢复，等下次再试。
- **同一安装目录有未恢复的日志时，宿主拒绝启动新的运行**，并提示原因。否则第二次运行会把第一次留下的托管值当成"原值"记下来，原值就永远找不回来了。
- 适配器插件被卸载后，遗留日志保留在宿主数据目录。插件重新装上后再恢复，或由用户放弃。
- 用户确认不需要还原时（如已手动改好，或安装目录已删除），可在「设置 → 数据管理 → 未还原的脚本配置」放弃。放弃后保留脚本当前的配置，删除日志和其中的原值与备份，该专项可以重新运行。运行中的会话不能放弃。宿主接口是 `pending()` 与 `discard(adapter, id)`，适配器不调用。

### 2.5 可声明的例外

例外通过 `AdapterSpec.exceptions` 声明（格式见 [README.md §0.1](README.md)），`scope` 写明涉及的文件和键。宿主只放行声明范围内的写入。

| kind | 含义 | 宿主怎么处理 | 当前用例 |
|---|---|---|---|
| `isolation.persistent` | 永久改写脚本目录中的某些键，运行后不还原 | 只能通过 `files.persist()` 写入，且路径和键必须在 `scope` 内；写入记入"永久改动"清单，在专项详情页展示首次改动时间和原值 | OK-WW 打包版 `app.json` 的 `auto_start`、`update_method` |
| `isolation.plaintext` | 运行期间把明文凭据写进脚本目录 | 照常通过 `patch` / `swap` 写入并在结束时还原；日志里的原值和托管值都按凭据处理；专项详情页提示"运行期间脚本目录含明文凭据" | zenless 一条龙实例的账号、密码 |
| `isolation.tool-state` | 改动脚本的自有状态（日志、缓存等） | 只记录、展示，不还原 | maaend 清日志（待定） |

规则：

- 例外是**放宽**，不是豁免：除了声明的那部分，其余写入仍然要走 `ManagedFiles` 并在结束时还原。
- 永久改写只改需要的键，不得整文件覆盖。
- 永久改动在插件卸载时不自动撤销，但详情页提供"撤销 MASC 的永久改动"按钮（按记录的原值写回）。

### 2.6 运行期间锁定运行中的配置

**运行中的配置不能修改**，否则运行结束时的回存会把用户的修改盖掉。一次运行使用一个托管和至多一个账号（运行记录的 `scriptId`、`accountId`），运行记录状态为 `running` 期间（含暂停、收尾还原）：

| 对象 | 运行期间 |
|---|---|
| 正在运行的托管的设置（含通知、绑定的计划） | 拒绝保存 |
| 正在运行的账号的设置（含绑定的计划） | 拒绝保存 |
| 同一托管下没在运行的账号、新建或复制账号和托管 | 可以 |
| 启用开关、排序 | 可以，只影响之后的运行 |
| 计划内容 | 可以：运行开始时已取快照，下次运行生效 |
| 删除被引用的计划 | 可以，引用随之解除（[plans.md](plans.md) §2.5）；运行中的任务用快照，不受影响 |

- 宿主在 `ScriptManager.save` / `saveAccount` 和绑定计划时检查（`ScriptManager.assertEditable`），提示"账号「X」正在运行，运行结束后才能修改"。删除运行中的托管或其账号同样拒绝。
- 专项自己提供的写配置操作同样受约束：写账号副本的，该账号在运行时拒绝；写各账号共用的副本的，该托管在运行时拒绝；写脚本原生配置、或从原生目录读取作为来源的，先用 `runner.claimInstallation` 占用安装目录（运行中的任务已经占用它，操作自然被拒绝，原生目录里此时是某个账号换入的内容）。
- 队列在开始时就取好了所有排队账号的快照：排在后面的账号可以修改，改动从下一次队列运行生效。

## 3. SDK 接口草案

> 以下是类型草案，名字和细节可在评审中调整。

### 3.1 `AdapterSpec` 新增字段

```ts
// server/adapters.ts
export type IsolationMode = 'arguments' | 'copy' | 'managed'

export type AdapterIsolation = {
  mode: IsolationMode
  /**
   * 判断该安装目录下的脚本是否空闲，用于决定能否恢复遗留配置。
   * 返回 true 表示可以恢复；返回字符串表示暂不能恢复的原因。
   * 只对 mode: 'managed' 有意义，不提供时视为始终空闲。
   */
  idle?: (files: string[]) => Promise<true | string>
}

export type AdapterSpec = {
  // ...现有字段
  isolation: AdapterIsolation   // 必填：不声明就无法注册
}
```

### 3.2 `RunOptions` 新增字段

```ts
// server/run-lifecycle.ts
export type RunOptions = {
  // ...现有字段
  /** 仅当 isolation.mode === 'managed' 时提供。 */
  files?: ManagedFiles
}
```

### 3.3 `ManagedFiles` 会话

```ts
// server/managed-files.ts（新）
export type KeyPath = readonly (string | number)[]
export type ManagedFormat = 'json' | 'jsonc' | 'yaml'

export interface ManagedFiles {
  // 所有路径必须是绝对路径。会话不绑定单一安装目录：通用脚本的配置路径可以在任意位置。

  /**
   * 键级覆盖：把若干叶子设为指定值。
   * - 格式按扩展名推断，也可以用 format 指定。
   * - create: 文件或中间对象不存在时是否创建；创建的部分在还原时删除。
   * - 对同一个叶子重复 patch 只更新"托管值"，原值保留第一次的记录。
   * - 还原规则：当前值 === 托管值时恢复原值（或删除新建的键）；否则保留脚本自己的值。
   */
  patch(file: string, leaves: [KeyPath, unknown][], options?: { format?: ManagedFormat; create?: boolean }): Promise<void>

  /**
   * 文本级替换：用于无法安全解析的文件（例如 SRC 的 deploy.yaml 片段）。
   * 只替换第一处匹配；还原时只有当前文件仍包含替换后的文本才换回。
   */
  replace(file: string, pattern: RegExp, replacement: (matched: string) => string): Promise<void>

  /**
   * 整体交换：用 MASC 保存的副本（source，位于插件数据目录）替换脚本目录里的 target（文件或文件夹）。
   * - saveBack: 结束时先把 target 的最新内容回存到 source（例如保存登录态），再还原原件。默认 true。
   * - 原件备份放在宿主数据目录，并登记在日志里。
   */
  swap(target: string, source: string, options?: { saveBack?: boolean }): Promise<void>

  /**
   * 永久改写：只允许写声明了 isolation.persistent 例外、且在 scope 内的文件和键，否则抛错。
   * 不进入还原清单，原值写入宿主的永久改动记录。
   */
  persist(file: string, leaves: [KeyPath, unknown][], options?: { format?: ManagedFormat }): Promise<void>

  /** 登记一个运行中新建的文件或文件夹，结束时删除。必须在创建之前调用。 */
  track(path: string): Promise<void>

  /** track 之后原子写入新文件，是 track + writeFile 的便捷写法。 */
  create(path: string, content: string | Uint8Array): Promise<void>

  /** 立即还原本会话的全部改动，按相反顺序执行。可重复调用；宿主结束运行时还会再调用一次。 */
  restore(): Promise<RestoreReport>
}

export type RestoreReport = {
  restored: number
  /** 因为脚本自己改过而保留的叶子，仅用于日志。 */
  kept: { file: string; path?: KeyPath }[]
  failed: { file: string; error: string }[]
}
```

### 3.4 日志（宿主内部）

- 位置：`<dataDir>/managed-files/<adapter>/<sessionId>.journal`，用 `CredentialVault('plugin')` 加密，和 SRC 原来的做法一致。`swap` 的原件备份放在同级的 `<sessionId>/` 目录；永久改动记录在 `persistent.json`（同样加密）。
- 每个操作追加一条记录，记录落盘后才动文件：
  - `patch`：`{ kind, file, format, bom, existed, leaves: [{ path, original | absent, managed, added? }] }`
  - `replace`：`{ kind, file, before, after }`
  - `swap`：`{ kind, target, source, backup, existed, saveBack }`
  - `track`：`{ kind, path }`
- 恢复是幂等的：文件已经是原值就跳过。全部成功才删除日志，有失败就保留，下次再试。
- `swap` 的原件备份与日志放在同一目录，不再用系统临时目录。

## 4. 契约测试

> 开发约定不允许提交测试用例，所以下面的工具暂不入库。迁移各专项时，按这三种情况在仓库外写临时测试验证，用完删除。如果以后要把它作为 SDK 的公开能力，再单独评审。

设想中的通用测试工具：

```ts
// packages/plugin-sdk/src/testing/isolation.ts（新）
export async function assertIsolation(input: {
  spec: AdapterSpec
  /** 准备一个模拟的脚本安装目录，返回目录路径。 */
  fixture: () => Promise<string>
  script: Script
  /** 用桩代替真正的脚本进程：可以模拟脚本在运行中改写配置。 */
  launch?: RunOptions['launchProcess']
}): Promise<void>
```

它依次验证三种情况：

1. **正常结束**：运行前后对整个安装目录做快照比对，必须一致（`kept` 中的叶子除外）。
2. **抛错结束**：`run()` 中途抛错，结果同上。
3. **崩溃**：在子进程里运行，运行到一半 `process.exit`，然后新建宿主执行恢复，目录必须一致，日志必须清空。

声明了 `isolation.persistent` 的专项，比对时忽略 `scope` 内的键，但要断言它们只经过 `persist` 写入。

`mode: 'arguments'` / `'copy'` 也跑同一套测试，额外断言运行期间安装目录没有任何写入（快照前后一致，且没有调用 `files`）。

## 5. 迁移结果（2026-12-15）

不做兼容层，旧的各自实现全部删除。旧版本留在用户机器上的专项自带日志（如 `maaend-overlay/`、Whimbox 的 `configs/.masc-config-overlay.json`）不再识别。

| 适配器 | 声明 | 改动 |
|---|---|---|
| 宿主 | — | `server/managed-files.ts`；`adapterFeature` 负责启动恢复、运行前恢复、会话、结束还原；`isolation` 未声明时拒绝登记；通用脚本的账号配置换入改用 `swap` |
| zenless | managed + `isolation.plaintext`、`credential.handoff` | 运行时写入一条龙实例 YAML 改走 `patch`，结束后还原，脚本目录不留账号密码；运行日志打码。设置页里用户主动修改一条龙配置的操作不受影响 |
| okww | managed + `isolation.persistent` | 打包版配置改走 `patch`，进程检查迁到 `idle`；`app.json` 的 `auto_start`、`update_method` 走 `persist`。源码版只写 MASC 工作目录 |
| oknte | managed | 逐文件 `swap`（不回存）+ 计划覆盖走 `patch`；成功后的回写保持原有显式逻辑 |
| maaend | managed + `isolation.tool-state` | 覆盖改走 `patch`。清日志开关与原版 AUTO-MAS 一致（打包成功后让 MaaEnd 启动时清日志），保留并声明为例外 |
| whimbox | managed | 改走 `patch`，删除写在脚本目录里的日志 |
| src | managed | JSON 档案改走 `patch`，补上运行检查；原 deploy.yaml 文本替换从未被调用，已删除 |
| baah | managed | 托管键改走 `patch`，BOM 由宿主还原 |
| bettergi | managed + `isolation.tool-state` | 改走 `patch` + `track`，删除 `bettergi-session.ts`；切号脚本的订阅保留，声明为例外 |
| maa、maafw、m9a、mss、hsr | copy | 只补声明 |
| node-module | arguments | 只补声明 |

已知限制：

- 被整体替换的数组或对象叶子，还原后按 jsonc 的格式重新排版，内容一致但不一定逐字节一致。
- 运行时新建的空文件夹（如原本不存在的 `configs/`）还原后可能留下空目录。

## 6. 待决问题

1. **BetterGI 注入的依赖是否算"托管"？** 切号脚本的订阅项、`User/JsScript/SwitchAccountMultipleMode`、`User/JsScript/MASOneDragon` 目前每次运行都会安装。
   - 方案 A：全部 `track`，运行后删除。最干净，但每次运行都要重新安装，订阅列表会在用户的 BetterGI 里闪现。
   - 方案 B：视为"MASC 安装的依赖"，保留在脚本目录，契约里单列一类"已声明的持久依赖"，必须在设置页列出并提供一键移除。
   - 倾向 A。如果安装成本可以接受，就不开例外。
   - 现状：`MASOneDragon` 和切号配置组按 A 处理（`track`）；订阅项和 BetterGI 自己检出的切号脚本按 B 处理，已声明为 `isolation.tool-state` 例外。
2. **YAML 格式保留的边界**：`yaml` 库的 Document API 能保留注释和大部分格式，但不保证逐字节一致。是否接受"语义一致 + 注释保留"作为 YAML 的验收标准？
3. ~~还原失败后的阻塞~~：在「设置 → 数据管理」提供「放弃还原」，见 §2.4。放在全局设置里，专项未安装时也能处理。
4. ~~swap 的回存冲突~~：运行期间锁定运行中的配置，见 §2.6。
5. ~~maaend 清日志~~：原版 AUTO-MAS（提交 5079b636c）同样这样做，已保留并声明为例外，仍由"保存日志包"选项控制。
6. ~~契约测试是否入库~~：按开发约定不入库，见 §4。

## 7. 模板与覆盖

> 状态：已实现（宿主 `server/config-overlay.ts`，2026-12-23）。各专项的情况见 §7.3。

### 7.1 规则

**任何专项、任何模式，脚本自己的配置是模板，MASC 里的设置是覆盖。** 运行时按键合并：MASC 填写过的键以 MASC 为准，其余键保持模板的值。

例：脚本配置是 `{作战1: 1, 作战2: 2, 作战3: 3}`，用户在 MASC 里只填了 `作战1: 22`，本次运行脚本看到的是 `{作战1: 22, 作战2: 2, 作战3: 3}`。

1. **所有模式一视同仁**：图形版 / 原生模式（用户在脚本自己的界面里编辑）、命令行模式、"沿用原配置"模式、实例 / 档案模式，都按同一条规则合并。不允许出现"某模式下这一组设置不生效"。
2. **留空即沿用**：MASC 字段未填写（`undefined`、`null`、`''`）表示"沿用模板"。界面上不得隐藏、禁用或悄悄忽略 MASC 字段；"图形版模式下该分组不生效"之类的提示一律删除，改为统一说明"填写的项优先，留空的项沿用脚本中的设置"。
3. **不用总开关**：不再用"覆写常规配置""配置来源：沿用原生 / MASC 配置""覆写关卡设置"这类开关决定 MASC 设置整组生效与否。是否覆盖由每个字段自己是否填写决定。原来带 `default` 的覆盖字段改为无默认值（开关类改为三态，见 §7.3）。
4. **覆盖只进副本**：覆盖写在 MASC 的托管副本、每账号工作副本或运行时副本上，或经 `ManagedFiles.patch` 临时写入并在结束时还原（§2），**不得写回用户单独打开脚本时使用的配置**。C1 的全部规则仍然成立。
5. **模板读最新的**：模板在每次运行时从脚本配置（或用户在脚本界面里编辑的每账号副本）现读，不使用保存账号时留下的快照。用户在脚本里改了模板，下次运行就生效。
6. **运行控制键不算覆盖**：为了让无人值守运行成立而必须写的键（自动退出、关闭脚本自带的定时 / 更新 / 重试、日志语言、连接地址、`PostActions` 等）照旧写入，不受"留空即沿用"约束，但只能是这类键，并在代码注释里写明理由。
7. **写不进去要说出来**：模板里找不到某个覆盖键的落点（例如脚本版本太旧没有该选项、实例里没有对应任务）时，不得静默丢弃：在运行日志里写一行说明哪项没有生效、为什么。

### 7.2 宿主接口

```ts
// server/config-overlay.ts（新，纯函数，不依赖 node:*）
// SDK：@auto-mas/plugin-sdk/server/adapters 一并导出

/** 覆盖值是否表示"沿用模板"：undefined、null 或 ''。 */
export function inheritsTemplate(value: unknown): boolean

/**
 * 按键深合并：普通对象递归合并，数组与标量整体替换；inheritsTemplate 的值保留模板。
 * 不修改入参，返回新结构；跳过 __proto__ / constructor / prototype。
 * override 不是普通对象时：inheritsTemplate 则返回模板的副本，否则返回 override 的副本。
 */
export function overlay<T>(template: T, override: unknown): T

/**
 * overlay 实际改变的叶子，直接交给 ManagedFiles.patch。
 * - 只列出与模板不同的叶子；模板里不存在的对象整体作为一个叶子（已去掉沿用值）。
 * - base 是这棵子树在文件里的位置，例如 ['instances', 2, 'tasks']。
 */
export function overlayLeaves(template: unknown, override: unknown, base?: KeyPath): [KeyPath, unknown][]

/** 递归去掉沿用值；整棵都是沿用值时返回 undefined。用于判断"用户到底覆盖了什么"。 */
export function pruneOverride(override: unknown): unknown
```

- 空数组 `[]` 是一个值（替换为空列表），不是沿用。多选字段"留空即沿用"时，专项在调用前把空列表转成 `undefined`。
- 专项不再各自手写合并函数，改用上面这组函数。例外：
  - MaaFramework 的 `pipeline_override` 合并属于 MaaFramework 自己的语义。
  - `plugin-oknte` 的 `merge`（`oknte-config.ts`）：体力任务字段已在 `routinePatch()` 中去掉空值，而"补充覆写"是原样的 OK-NTE JSON（也从原版计划原样带入），其中 `''` 和 `null` 是真实的值（例如 `轮换起始日期: ''` 清空轮换日期）。用 `overlay` 会把它们当成沿用而跳过，所以保留按原值合并。

字段声明增加一项（`server/fields.ts`）：

```ts
export type Field = {
  // ...
  /**
   * 覆盖字段：留空沿用脚本中的设置。值是留空时显示的占位文字，例如 '沿用 MAA'。
   * - 不能与 default、required 同时使用（checkFields 报错）。
   * - boolean 显示为三态选择：<占位文字> / 开启 / 关闭，"沿用"即不保存该键。
   * - text / number / select / multiselect 显示占位文字并可清空。
   */
  inherit?: string
}
```

只改控件，不新增页面：`web/FieldInput.vue` 按 `inherit` 显示占位与三态开关，`WidgetSection.vue` 与计划表编辑器自动沿用。子表单（MAA 任务设置）用 `fields` 块的 `overrides` 标注改动过的项并提供整块还原，见 [ui.md](ui.md) §2.6。

### 7.3 各专项的模式与合并方式

| 专项 | 模式 | 模板 | 覆盖怎么落地 | 现状 |
|---|---|---|---|---|
| maa | 图形版（原生） | 每账号工作副本 `profileRoot/<脚本>/<账号>/editor/config/gui.new.json` 当前配置的 `TaskQueue` 与 `Gui`；每次"用 MAA 编辑"前先存一份模板备份（界面上叫"MAA 模板备份"） | 运行时副本（`runNative` 的 `run-*` 目录）上按任务类型逐键覆盖（`native-fight.ts` 的 `nativeTaskQueue`），覆盖开始唤醒、理智作战、基建、公招、信用、奖励的全部 MASC 字段 | 已实现。"自动启动游戏"不以 MAA 的"启动游戏"为模板：托管运行默认启动游戏（运行控制键，§7.1 第 6 条），任务编辑器按此显示 |
| maa | maa-cli + 外部任务文件（旧版沿用） | 运行时现读的 `tasks/<name>` 文件 | `compileManagedMaaTasks(settings, 模板, fight)` 逐键覆盖；剩余理智、剿灭照常插入任务；多条同类任务、条件 / 变体任务也覆盖 | 已实现。模板中缺少或无法显示的值，编辑器显示默认值并标为未知，选中默认值也保存为覆盖 |
| maa | maa-cli（MASC 任务） | MASC 内置默认任务 | 直接生成 | 符合 |
| maaend | MXU 实例 | 所选实例的 `instances[i]` | `ManagedFiles.patch`，只写填写过的键 | 已实现。所有字段逐字段沿用，没有总开关；任务开关留空时每个任务保持实例自己的勾选，开启时实例里同名任务都没勾选才勾上第一个；协议空间策略、基质刷取模式留空时，其下各项仍单独覆盖，只有填写了策略才改写协议空间的领取模式；"应急理智加强剂"写入理智任务自带的选项，写不进去时记日志 |
| whimbox | 原生配置 | `configs/config.json` | `whimboxConfigLeaves` + `patch` | 已实现。始终叠加 `oneDragon`，`runAllAccounts` 三态；数字、文本、列表项不显示资源模板的默认值，清空的列表视为沿用 |
| zenless | 按实例 / 原生直控 | 一条龙实例 YAML | `applyAccount` → `patch` | 已实现。原生直控对参与本次一条龙的实例逐键覆盖；启动参数逐键沿用；"自定义窗口标题"在开关留空时也单独覆盖 |
| src | 原生档案 | 所选 SRC 档案 JSON | `patch` | 已实现。逐字段沿用；只有填写了关卡时才关闭养成规划（运行控制键） |
| bettergi | 一条龙档案 / 配置组 | 所选一条龙档案 / BetterGI 全局配置 | 运行时临时档案 + `patch` | 已实现。配置组模式不读一条龙档案，一条龙覆盖项按 `isolation.partial-override` 声明并在日志说明；地脉花等全局设置和战斗执行层两种模式都生效（配置组模式下执行层先于配置组运行） |
| okww | 源码版 / 打包版 | OK-WW 原生配置 | 源码版复制配置目录后覆盖，打包版 `patch` | 符合（"留空沿用原生配置"）。子项（无音区序号、周常首领序号等）在上级选项留空时也可单独覆盖 |
| oknte | 原生 / 共享副本 / 独立副本 | 所选来源（副本由原生配置复制，可随时重置） | `swap` 后 `patch` | 符合；`oknte-config.ts` 的 `merge` 按 §7.2 的例外保留 |
| hsr | 三月七 / SRA / 组合 | 三月七 `config.yaml`、SRA 档案 | 三月七 `patch`，SRA 写临时档案 | 已实现。只填"连续挑战次数"时按三月七当前的副本类型写入，不暂停三月七的体力计划；副本名称的选项随类型而定，需要先选类型 |
| baah | BAAH 配置 | 所选 `BAAH_CONFIGS` 文件 | 只写运行控制键 | 符合（MASC 没有任务覆盖字段） |
| maafw、m9a、mss、maafw-projects | 直接运行项目 | 项目 `interface.json` 的默认值与所选预设 | 托管配置 → 账号配置逐层覆盖（`account-settings.ts:56`） | 符合；没有可继承的图形版配置 |

旧数据：本节实施前保存的账号里，原来带 `default` 的字段存着当时的默认值（例如 maaend 的任务开关与 `sanityStrategy`、zenless 的启动参数、src 的 `stage*`）。这些值现在都算覆盖。按测试阶段的约定不做迁移，需要用户在账号设置中清空这些项后重新保存；src 遇到旧的 `-` 时报错并指出要清空的字段。

### 7.4 可声明的例外

| kind | 含义 | 宿主怎么处理 | 当前用例 |
|---|---|---|---|
| `isolation.partial-override` | 某模式下，脚本根本不读取某些 MASC 字段所对应的配置，覆盖无处落地 | 只展示；`scope` 写 `<模式>:<字段键>`。专项必须在字段提示里写明，并在运行时用了这些字段时记一行日志 | bettergi 配置组模式下的一条龙覆盖项；zenless 原生直控有多个实例参与时的登录账号和密码（一份凭据不能写进多个实例，运行前报错） |

规则：

- 只有"脚本不读这项配置"才能声明。"适配器懒得做"、"合并麻烦"都不算。
- 能落地但语义复杂的情况（MAA 任务文件里的条件 / 变体任务、多条同类任务）不算例外，必须覆盖。
