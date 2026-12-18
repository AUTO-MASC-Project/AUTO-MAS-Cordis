# C8 脚本程序契约

> 状态：已实现（Runtime 0.11.8、SDK 0.1.8）。
> 实现：`server/environment/installations.ts`、`server/environment/installation-pages.ts`、`server/mirrorchyan.ts`。

## 0. 一句话

用户装好的脚本程序（MAA、BAAH、MaaFramework 项目、MaaEnd 等）由「运行环境」插件统一登记一次，多个托管引用同一份。版本检查、Mirror酱 / GitHub 更新和运行前更新由宿主完成，专项只描述「怎样识别、从哪里更新、怎样安装」。

## 1. 解决的问题

- 程序路径散落在各专项的托管字段里（`command`、`projectPath`、`guiCommand`、BAAH 目录……），同一份安装在多个托管里各填一次。
- 每个专项各写一套更新：MaaFramework 项目的托管副本和 Mirror酱客户端、BAAH 的更新器、独立的 `maa-updates` 插件。CDK 存放、下载校验、回滚和资源互斥各不相同。
- 更新和运行没有共同的互斥键，手动更新可能与正在运行的托管撞在一起。

## 2. 契约

### 2.1 数据

集合 `installations`，一行一份安装：

```ts
type Installation = {
  id: string; name: string
  kind: string            // 提供者 ID，如 'maa-cli'、'baah'、'maafw-project'；宿主自带 'executable'
  path: string            // 安装目录，或文件型提供者的可执行文件
  enabled: boolean
  version?: string        // 最近一次识别或安装的版本
  update: { source: 'none' | 'mirrorchyan' | 'github'; channel: 'stable' | 'beta' | 'alpha'; cdk?: SealedField; beforeRun: boolean }
  lastCheck?: { at: number; source?: UpdateSource; latest?: string; available?: boolean; error?: string; note?: string }
}
```

- 每份安装的 Mirror酱 CDK 由宿主密封（`FieldSecrets`，所有者 `{ kind: 'installation', id }`）。留空时使用 Mirror酱插件里的全局 CDK。
- 托管行保存 `installationId`。运行快照携带 `script.installation: { id, name, kind, path, version? }`，运行前更新后会刷新其中的 `version`。

### 2.2 提供者

专项插件注入 `mas.environment`，调用 `environment.installations.register(kind, provider)`。`kind` 须匹配 `/^[a-z][a-z\d-]{0,47}$/`，插件停用时随 effect 注销。

```ts
type InstallationProvider = {
  label: string
  pathKind: 'file' | 'directory'
  pathHint?: string
  inspect(path, signal): Promise<{ version?: string; name?: string }>     // 识别不了就抛错
  mirrorchyan?(installation): MirrorResource | undefined                   // { rid, os?, arch? }
  github?(installation): GithubResource | undefined                        // { repository, asset(name) }
  compareVersions?(remote, current): number                                // 默认按 Mirror酱 的语义化规则
  preserve?: readonly string[]                                             // 更新时不删除、不覆盖的相对路径
  install?(installation, artifact, context): Promise<void>                 // 替代默认的解压覆盖
  afterUpdate?(installation, context): Promise<void>                       // 程序已最新时也会运行，如 MaaCore 资源更新
  discover?(signal): Promise<{ name: string; path: string }[]>
  actions?: readonly InstallationAction[]                                  // 行内的额外操作，如准备 Agent 环境
}
```

- `install` 收到 `context.installArchive(file, type)`（默认方式：解压后整体替换或增量打补丁，带回滚，遵守 `preserve`）和 `context.extract(file)`（只解压到工作目录，供只替换个别文件的提供者使用，如 maa-cli）。
- 没有 `mirrorchyan` 和 `github` 的提供者只登记路径，页面上不显示更新设置。
- 提供者不得自己保存 CDK、拼接下载地址或写日志输出完整 URL。

### 2.3 更新流程

1. 计划：按 `update.source` 查询。Mirror酱 每次都带 `cdk` 参数，只有资源按平台拆分时才带 `os` / `arch`。Mirror酱没有下载地址（未填 CDK、CDK 失效、资源不可下载）且提供者有 GitHub 源时改用 GitHub，否则返回原因。GitHub 只使用带 SHA-256 摘要的发行资产。
2. 下载：下载到 `plugin-data/environment/updates/<uuid>`，校验大小，有 SHA-256 时校验摘要。GitHub 下载只接受 GitHub 的下载主机，日志和错误中不出现 CDK 或完整下载地址。
3. 安装：增量包失败时自动改用完整包。之后运行 `afterUpdate`，重新 `inspect` 记录版本。
4. 失败：旧版本保持安装，`lastCheck.error` 记录原因。工作目录总会被删除。

互斥：更新期间宿主占用 `installation:<id>` 和 `path:<安装根目录>` 两个资源键。运行同一程序的托管也会登记这两个键，所以手动更新和运行不会同时进行。删除正在更新或仍有运行的程序会被拒绝。

### 2.4 运行前更新

`update.beforeRun` 为真时，准备阶段最先执行「更新脚本程序」阶段（`installation`，30 分钟超时），在重试循环之外，一次运行只做一次。更新失败只记警告并沿用当前版本，取消则中止运行。

### 2.5 专项声明

```ts
type AdapterSpec = {
  installation?: { kinds: readonly string[]; required?: boolean }
  prepare?(input, previous, context?: { installation?: InstallationSnapshot }): Promise<Input>
}
```

- 声明了 `installation` 的专项，托管表单的「脚本程序」分组会出现 `installationId` 下拉框，只列出 `kinds` 内已启用的程序。
- `prepare` 通过第三个参数拿到所选程序，不得再把程序路径写进 `adapterConfig`。
- 运行、校验和归档读取 `script.installation`。选项源读取 `context.installation`，它来自表单里的 `installationId`，或已保存托管的程序。`profileOption` 的 `sourceBy` 可以是 `installationId`。
- `required` 为真时，没有选择程序的托管拒绝运行，提示「请在托管配置中选择脚本程序」。所选程序被删除或停用时提示「关联的脚本程序不可用」，并作为配置问题显示在调度中心。
- 原生配置解析器的第三个参数是所选程序，备份归档时一并传入。

### 2.6 页面

「工作台 → 脚本程序」（`/installations`）列出全部程序，支持登记、编辑、启停、检查更新、更新、提供者自定义操作、按类型自动发现和删除。删除时会解除托管上的关联。更新在后台进行，页面轮询显示进度。页面上有「获取 Mirror酱 CDK」链接。

## 3. 已接入的提供者

| kind | 插件 | 路径 | 更新 |
| --- | --- | --- | --- |
| `executable` | 宿主 | 可执行文件 | 不更新 |
| `maafw-project` | maafw-projects | 含 `interface.json` 的项目目录 | Mirror酱（`mirrorchyan_rid`）、GitHub（`interface.json` 的 `github`）；保留 `config`、`debug`、`cache`；操作：准备 Python / Node Agent |
| `baah` | baah | BAAH 目录 | Mirror酱 `BAAH`、GitHub `BlueArchiveArisHelper/BAAH`；自定义安装，先确认 BAAH 未运行 |
| `maaend` | maaend | MaaEnd 目录 | Mirror酱、GitHub；先确认 MaaEnd 未运行 |
| `maa-gui` | maa | 含 `MAA.exe` 的目录 | 不由宿主更新，MAA 自带更新（含 Mirror酱） |
| `maa-cli` | maa | maa-cli 可执行文件 | GitHub `MaaAssistantArknights/maa-cli`，只替换该文件；`afterUpdate` 运行 `maa update --batch`。取代已删除的 `maa-updates` 插件 |

## 4. 将来 / 待定

- okww、oknte、src、whimbox、bettergi、hsr、zenless 仍用各自的 `command` 字段，待逐个注册提供者。
- 原版 AUTO-MAS 迁移暂不创建脚本程序，迁移后需要在「脚本程序」页登记并在托管中重新选择。
