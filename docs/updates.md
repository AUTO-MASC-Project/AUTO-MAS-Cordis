# 更新

## 应用更新发布源

将 MASuzuran 安装包及发行清单放在受信的 HTTPS 地址，在「应用更新」设置清单 URL。清单需要包含 `version` 和 `assets` 数组。每个 `assets` 项包含 `platform`、`arch`、`name`、`url`、`size`（字节）和 `sha256`（64 位十六进制字符）。`platform` 与 Node 的 `process.platform` 一致，如 `win32`、`darwin`、`linux`。`arch` 使用 `x64` 或 `arm64`。检查时会按宿主平台和版本选择安装包，文件大小和摘要核对通过后才提供下载。安装由用户关闭应用后运行对应安装包。

## Runtime 在线更新

Desktop 初次启动引导用户从 npm 选择 Runtime 和可选专项。独立命令行部署可用发行版 `masuzuran --init-environment`（0.15.1 起命令名由 `maszuran` 改为 `masuzuran`，旧命令名不保留）创建相同的受管项目，参数后可跟选装插件包名。普通源码调试实例不执行受管环境安装。

也可从源码仓执行 `corepack yarn plugin:version maa latest` 预检。第一个参数支持官方插件 ID、完整 npm 包名或 `@auto-mas/runtime`。使用管理员令牌 `MAS_TOKEN` 和相同的 `--url <WebUI 地址>` 访问目标实例。核对变更与警告后运行 `corepack yarn plugin:version --apply <预检 ID>`。新的可应用预检会替换旧计划，托盘的只读预检不会替换计划。

`corepack yarn plugin:version --rollback --confirm` 请求切换到上一整套程序，数据库和用户配置不会回滚。该命令无法单独回退一个插件。需要特定版本时可用 `corepack yarn plugin:version maa 0.4.0` 重新预检。

当前环境位于 `MAS_DATA_DIR/environment/releases/<ID>`，启动记录位于 `environment/state.json`。插件市场预检目标 Runtime 及选装插件的对等依赖，已锁定而不兼容的版本需要先处理。Runtime 通过 `npm view` 核对启动协议与插件元数据。要卸载的插件先用 `npm uninstall --package-lock-only` 从清单和锁文件里去掉，需要联动的未锁定插件再加入同一次 `npm install --package-lock-only --save-exact --strict-peer-deps`。解析前先核对将要安装的插件版本，与目标 Runtime 不兼容的逐个列出名称和原因；最新版仍不兼容的插件需要卸载或指定兼容版本，可以和升级在同一次预检里完成。确认后执行 `npm ci`，检查共享库并等待重启。应用更新页面只管理桌面发行版。

启动器在候选失败时保留旧环境。切回上一套程序不会撤销配置和数据库迁移。跨版本升级前备份数据目录及外部数据库，恢复时核对数据版本。

Runtime 的 `autoMasRuntime.launcher` 与 `server/environment-install.ts` 的 `launcherProtocol` 声明启动协议。修改启动环境、入口或 IPC 契约时验证 Desktop 和命令行启动器，并在不兼容变更时提升协议版本。
