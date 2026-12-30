# 构建与发布

## 构建发行版和 npm 包

```sh
corepack yarn build:packages
corepack yarn pack:plugins
```

Runtime 通过 npm 依赖安装网络服务、Web 控制台、插件市场、托管与调度、计划、历史、数据管理、通用脚本与设备管理。通用模拟器负责通过 ADB 连接设备和启动前台程序。MuMu、雷电、ModAVD 的多开支持由各自的插件注册，可从市场按需安装。旧版本升级后，装好并启用 `emulator-mumu` 即可继续使用已有 MuMu 托管。Windows 安装包和便携版由桌面项目生成。

主仓在 `packages/plugins/<ID>` 维护 20 个宿主插件及 `@auto-mas/plugin-sdk`。其余 40 个官方插件按插件 ID 独立维护。开发者可以将所需仓库检出到 `external/plugin-<ID>/`，直接用 IDE 打开该目录。每个目录都有自己的 Git 历史、依赖锁文件和构建命令。主仓忽略 `external/`。下表的功能仓链接用于追溯现有发行归档的源码。

| 归档来源 | 独立插件 ID |
| --- | --- |
| [Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters) | maa、baah、bettergi、zenless、okww、oknte、whimbox、m9a、mss、hsr、maaend、src、maafw、maafw-projects |
| [Devices](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Devices) | devices、emulator-mumu、emulator-ldplayer、emulator-modavd、desktop-session、virtual-display、obs-replay |
| [Notifications](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Notifications) | notifications（Webhook）、notification-windows、notification-smtp、notification-satori、notification-qqbot、notification-serverchan、notification-cmcc |
| [Console](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Console) | home、market、logger、settings、appearance、theme-suzuran |
| [Storage](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Storage) | storage-mysql、storage-postgres、storage-mongodb |
| [Workflows](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Workflows) | node-module |
| [Community](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Community) | community |
| [MCP](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-MCP) | mcp |

普通构建只打包本仓 20 个插件、SDK 和 Runtime，共 22 个包。Runtime 的发行清单位于 `packages/runtime/package.json`，直接声明 npm 依赖和兼容范围。npm 在安装时解析依赖。本地构建产物和本次归档的摘要写入 `release/npm/` 与其中的 `index.json`。联调已有的外仓候选时，将 `MAS_PLUGIN_CANDIDATES` 指向包含全部 40 个归档与候选 `index.json` 的目录。

**从独立仓联合构建** 适用于新宿主接口还没有配套的公开版本时。将全部 40 个独立仓放在 `external/plugin-<ID>/`，逐仓安装依赖并构建，再从主仓执行下列命令。构建读取各仓现有的 `dist`，请在插件修改后先重新构建该插件。

```sh
corepack yarn build:packages --from-workspaces
corepack yarn pack:plugins
```

只准备源码调试缓存可用 `corepack yarn prepare:plugins --from-workspaces`。联合构建额外打包 40 个独立插件，共 62 个包。用户的实际依赖树由各自的 `package-lock.json` 记录。独立仓构建用的本地 SDK 开发版本可以和发行 peer 不同，候选验收须使用实际目标 SDK 和 Runtime。先在隔离的 npm 项目中用 `--strict-peer-deps` 安装候选，核对共享库、入口导入和服务状态。本地归档摘要只用于核对该次构建的产物。

在插件仓根目录运行 `corepack yarn install --immutable` 和 `corepack yarn build`。宿主按清单的开发入口加载后端源码，包含前端的插件需要重新构建浏览器资源。在宿主检出目录的 `.mas-data/official-plugin-workspaces.json` 中登记要联调的插件 ID 和仓根绝对路径，例如：

```json
{
  "notification-smtp": "<宿主检出目录>/external/plugin-notification-smtp"
}
```

在宿主运行 `corepack yarn dev`，打开「插件管理 → 加载插件」，搜索「本地源码」或插件名。源码沿用原插件 ID、配置表单和服务。首次使用 SMTP 时，在插件详情保存服务器、加密方式和邮箱，再从加载对话框启用。修改映射后重启宿主。源码覆盖默认使用 `~/.cordis-mas-official-dev` 作为数据目录，可以用 `MAS_DATA_DIR` 指定其他目录。

`MAS_OFFICIAL_PLUGIN_WORKSPACES` 的 JSON 映射优先于本地文件，也支持旧功能仓根目录。普通第三方插件仍可直接放入 `external/`，经信任确认后加载。公开版本已兼容当前宿主时，`prepare:plugins` 可通过 npm pack 获取开发缓存所需的归档。

独立发布时先发布 SDK，再发布变更的插件。Runtime 发布前须在隔离项目中使用 npm 严格验证正式依赖可解析，并复核版本和归档摘要。Desktop 仅在桌面环境或启动协议发生变化时单独发版。

### npm 可信发布

所有包经 GitHub Actions 的可信发布（Trusted Publishing）上传，不需要 npm 令牌和 2FA 验证码，并自动附带来源证明。本仓的 `.github/workflows/publish.yml` 按标签发布：`sdk-v<SDK 版本>` 只发布 SDK；`plugins-v<Runtime 版本>`（同一版本重发时加 `-r<序号>`）只发布 npm 上已有发行记录的本仓插件；`v<Runtime 版本>` 构建本仓全部归档，依次发布 SDK、本仓插件和 Runtime，npm 上已有的版本会跳过，发布 Runtime 前用严格 peer 校验解析依赖。发版时先推 `sdk-v` 和 `plugins-v` 标签，用 `npm view` 确认新版本能查到（入库可能要几分钟）后再推 `v` 标签。已发布版本沿用 npm 上的原归档，因此不会误报摘要不一致。在 GitHub 的 Actions 页手动运行该工作流时，效果与 `v` 标签相同。外仓插件和脚手架生成的插件使用 `scripts/templates/publish.yml`，推送与 `package.json` 版本一致的 `v<版本>` 标签即可发布。

每个包需要在 npm 上登记一次可信发布者，即它所在的 GitHub 仓库和 `publish.yml`。仓库地址取自包清单的 `repository`，必须与执行发布的仓库一致，否则 npm 拒绝上传。登录 npm 官方源后运行：

```sh
npm login --registry https://registry.npmjs.org/ --auth-type=web
corepack yarn trust:npm
corepack yarn trust:npm external/plugin-maa external/plugin-home
```

不带参数时登记本仓的包，传入插件仓根目录时登记对应外仓插件。npm 登记可信发布者需要声明发布权限，脚本固定调用支持该参数的 npm 11.21.3，本机 npm 无需升级。每登记一个包都要通过一次 2FA，已登记过的包会报错，可只传入需要补登的插件。加 `--check` 时只列出各包在 npm 上的登记和期望的仓库，用于核对，同样需要 2FA。npm 只接受已存在的包，新插件需先在本机手动发布一次，再运行该命令。

发布到 npm 后，纯 Web 部署可运行 `npm exec --package=@auto-mas/runtime -- masuzuran`。本地测试可将 runtime 及它依赖的默认插件 tarball 一起安装到空 npm 项目，随后运行 `masuzuran`（0.15.1 起的命令名，0.15.0 是 `maszuran`）。

在受管环境中，管理员在「插件管理」更新或卸载 Runtime 和插件，在「插件市场」安装新插件。随 Runtime 安装的默认插件（Web 控制台、调度等）也能单独更新：只要新版本的对等依赖接受当前 Runtime，就不必发布或更新 Runtime。之后更新 Runtime 时，没有锁定的默认插件回到新 Runtime 自带的版本范围。默认插件不能卸载。预检会显示 Runtime、插件、级联变更与冲突，确认后在新目录安装。托盘的预检操作不会应用变更。数据库继续按插件 ID 保存配置和启停状态。

市场插件的 `search.endpoint` 默认从[官方插件中心目录](https://auto-masc-project.github.io/AUTO-MASC-Plugin-Center/index.json)读取名称、简介、关键词及版本历史。部署方可设置 `MASC_MARKET_DATA_CENTER_URL` 为数据中心文件的固定 `/download` 地址，市场插件优先访问该地址，获取失败时回退到 Pages。可用 `MASC_MARKET_PAGES_URL` 指定演练目录。两个环境变量均接受 HTTPS 或本机回环 HTTP 地址。目录按来源缓存一分钟，网络不可用时可使用数据目录中最近成功的快照。

在市场设置中填写自建 JSON 目录或 npm 搜索源，可将它设为唯一的搜索入口。旧格式目录只列出包名和版本时，市场会从配置的 npm 下载源补齐隐藏标记、简介和分类。旧目录缺少历史版本或按包名查找目录未收录的包时，也会从该 npm 源查询版本。目录失效且没有快照时，普通插件卡片会提示读取失败，仍可输入精确版本。使用「按包名安装」可从 npm 查询可用版本。市场的推荐更新使用 npm 源的 latest 标签。目录缓存只用于展示和发现，安装使用预检后生成的锁文件。

升级旧部署前先备份数据目录与外部数据库，重新核对旧插件清单及所需的数据库驱动。旧版缓存目录中的归档不会覆盖新环境的 npm 依赖。
