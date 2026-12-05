# 官方插件拆仓交付清单

主仓维护 19 个插件，八个功能仓维护 42 个插件。首次迁移保留了 61 个插件的 ID 和 npm 包名。下表中的候选版本对应已打包的归档，正式分发使用公共 npm 验过摘要的版本。

## 源码与构建

| 维护仓 | 插件数 | 源码提交 |
| --- | ---: | --- |
| [AUTO-MAS-Cordis-Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters) | 15 | [`f85836f0`](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/commit/f85836f08bb0fd2a69c502cb8d2a79bb1906f464) |
| [AUTO-MAS-Cordis-Community](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Community) | 1 | [`433d1116`](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Community/commit/433d11167808856f54f3bd34bf43592b7eb37719) |
| [AUTO-MAS-Cordis-Console](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Console) | 6 | [`2d809836`](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Console/commit/2d809836c92ede7cdbcbc7b1f7b981dfab3bcc7b) |
| [AUTO-MAS-Cordis-Devices](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Devices) | 7 | [`a31adbc4`](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Devices/commit/a31adbc405f99516f06d4f8f204d84ded955c353) |
| [AUTO-MAS-Cordis-MCP](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-MCP) | 1 | [`355bff4f`](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-MCP/commit/355bff4f9d8716a90d68d714409798d2c19de23e) |
| [AUTO-MAS-Cordis-Notifications](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Notifications) | 7 | [`1db34a4e`](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Notifications/commit/1db34a4e6a8738d46ce611d0870ac6d4ad7ca10d) |
| [AUTO-MAS-Cordis-Storage](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Storage) | 3 | [`6184da97`](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Storage/commit/6184da976002a58de9ea7b704be13e2b70178992) |
| [AUTO-MAS-Cordis-Workflows](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Workflows) | 2 | [`464ef190`](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Workflows/commit/464ef190904139bf7ca18b72536ad4055e45f1c2) |

## 逐包版本与安装方式

“默认”表示在 Runtime 默认包清单内，独立于功能是否启用。三种外部数据库驱动额外提供离线引导归档。安装向导的选择保存在 `auto-mas.yml`。

| 插件 ID | 源码 | 候选版本 | 安装 |
| --- | --- | --- | --- |
| `storage` | [主仓](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis/tree/master/packages/plugins/storage) | `0.1.2` | 默认 |
| `storage-mysql` | [Storage](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Storage/tree/6184da976002a58de9ea7b704be13e2b70178992/plugins/storage-mysql) | `0.1.1` | 离线驱动 |
| `storage-postgres` | [Storage](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Storage/tree/6184da976002a58de9ea7b704be13e2b70178992/plugins/storage-postgres) | `0.1.1` | 离线驱动 |
| `storage-mongodb` | [Storage](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Storage/tree/6184da976002a58de9ea7b704be13e2b70178992/plugins/storage-mongodb) | `0.1.1` | 离线驱动 |
| `webui` | [主仓](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis/tree/master/packages/plugins/webui) | `0.4.1` | 默认 |
| `setup` | [主仓](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis/tree/master/packages/plugins/setup) | `0.1.3` | 默认 |
| `logger` | [Console](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Console/tree/2d809836c92ede7cdbcbc7b1f7b981dfab3bcc7b/plugins/logger) | `0.1.3` | 默认 |
| `script-manager` | [主仓](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis/tree/master/packages/plugins/script-manager) | `0.2.3` | 默认 |
| `emulators` | [主仓](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis/tree/master/packages/plugins/emulators) | `0.3.2` | 默认 |
| `emulator-mumu` | [Devices](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Devices/tree/a31adbc405f99516f06d4f8f204d84ded955c353/plugins/emulator-mumu) | `0.1.1` | 可选 |
| `emulator-ldplayer` | [Devices](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Devices/tree/a31adbc405f99516f06d4f8f204d84ded955c353/plugins/emulator-ldplayer) | `0.1.2` | 可选 |
| `emulator-modavd` | [Devices](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Devices/tree/a31adbc405f99516f06d4f8f204d84ded955c353/plugins/emulator-modavd) | `0.1.2` | 可选 |
| `games` | [主仓](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis/tree/master/packages/plugins/games) | `0.2.4` | 默认 |
| `execution` | [主仓](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis/tree/master/packages/plugins/execution) | `0.2.3` | 默认 |
| `general` | [主仓](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis/tree/master/packages/plugins/general) | `0.2.4` | 默认 |
| `maafw` | [Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/tree/f85836f08bb0fd2a69c502cb8d2a79bb1906f464/plugins/maafw) | `0.2.4` | 可选 |
| `maa` | [Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/tree/f85836f08bb0fd2a69c502cb8d2a79bb1906f464/plugins/maa) | `0.2.4` | 可选 |
| `baah` | [Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/tree/f85836f08bb0fd2a69c502cb8d2a79bb1906f464/plugins/baah) | `0.2.3` | 可选 |
| `bettergi` | [Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/tree/f85836f08bb0fd2a69c502cb8d2a79bb1906f464/plugins/bettergi) | `0.2.3` | 可选 |
| `zenless` | [Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/tree/f85836f08bb0fd2a69c502cb8d2a79bb1906f464/plugins/zenless) | `0.2.3` | 可选 |
| `okww` | [Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/tree/f85836f08bb0fd2a69c502cb8d2a79bb1906f464/plugins/okww) | `0.2.3` | 可选 |
| `oknte` | [Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/tree/f85836f08bb0fd2a69c502cb8d2a79bb1906f464/plugins/oknte) | `0.2.3` | 可选 |
| `whimbox` | [Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/tree/f85836f08bb0fd2a69c502cb8d2a79bb1906f464/plugins/whimbox) | `0.2.3` | 可选 |
| `m9a` | [Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/tree/f85836f08bb0fd2a69c502cb8d2a79bb1906f464/plugins/m9a) | `0.2.3` | 可选 |
| `mss` | [Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/tree/f85836f08bb0fd2a69c502cb8d2a79bb1906f464/plugins/mss) | `0.2.3` | 可选 |
| `hsr` | [Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/tree/f85836f08bb0fd2a69c502cb8d2a79bb1906f464/plugins/hsr) | `0.2.3` | 可选 |
| `maaend` | [Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/tree/f85836f08bb0fd2a69c502cb8d2a79bb1906f464/plugins/maaend) | `0.1.4` | 可选 |
| `src` | [Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/tree/f85836f08bb0fd2a69c502cb8d2a79bb1906f464/plugins/src) | `0.1.4` | 可选 |
| `node-module` | [Workflows](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Workflows/tree/464ef190904139bf7ca18b72536ad4055e45f1c2/plugins/node-module) | `0.1.4` | 可选 |
| `maa-updates` | [Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/tree/f85836f08bb0fd2a69c502cb8d2a79bb1906f464/plugins/maa-updates) | `0.1.3` | 可选 |
| `maafw-projects` | [Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/tree/f85836f08bb0fd2a69c502cb8d2a79bb1906f464/plugins/maafw-projects) | `0.2.3` | 可选 |
| `devices` | [Devices](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Devices/tree/a31adbc405f99516f06d4f8f204d84ded955c353/plugins/devices) | `0.1.3` | 默认 |
| `settings` | [Console](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Console/tree/2d809836c92ede7cdbcbc7b1f7b981dfab3bcc7b/plugins/settings) | `0.1.3` | 默认 |
| `appearance` | [Console](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Console/tree/2d809836c92ede7cdbcbc7b1f7b981dfab3bcc7b/plugins/appearance) | `0.1.3` | 默认 |
| `theme-suzuran` | [Console](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Console/tree/2d809836c92ede7cdbcbc7b1f7b981dfab3bcc7b/plugins/theme-suzuran) | `0.1.3` | 可选 |
| `notifications` | [Notifications](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Notifications/tree/1db34a4e6a8738d46ce611d0870ac6d4ad7ca10d/plugins/notifications) | `0.2.3` | 可选 |
| `notification-center` | [主仓](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis/tree/master/packages/plugins/notification-center) | `0.1.2` | 默认 |
| `notification-windows` | [Notifications](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Notifications/tree/1db34a4e6a8738d46ce611d0870ac6d4ad7ca10d/plugins/notification-windows) | `0.1.3` | 可选 |
| `notification-smtp` | [Notifications](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Notifications/tree/1db34a4e6a8738d46ce611d0870ac6d4ad7ca10d/plugins/notification-smtp) | `0.1.3` | 可选 |
| `notification-satori` | [Notifications](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Notifications/tree/1db34a4e6a8738d46ce611d0870ac6d4ad7ca10d/plugins/notification-satori) | `0.1.3` | 可选 |
| `notification-qqbot` | [Notifications](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Notifications/tree/1db34a4e6a8738d46ce611d0870ac6d4ad7ca10d/plugins/notification-qqbot) | `0.1.3` | 可选 |
| `notification-serverchan` | [Notifications](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Notifications/tree/1db34a4e6a8738d46ce611d0870ac6d4ad7ca10d/plugins/notification-serverchan) | `0.1.3` | 可选 |
| `notification-cmcc` | [Notifications](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Notifications/tree/1db34a4e6a8738d46ce611d0870ac6d4ad7ca10d/plugins/notification-cmcc) | `0.1.3` | 可选 |
| `obs-replay` | [Devices](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Devices/tree/a31adbc405f99516f06d4f8f204d84ded955c353/plugins/obs-replay) | `0.1.3` | 可选 |
| `virtual-display` | [Devices](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Devices/tree/a31adbc405f99516f06d4f8f204d84ded955c353/plugins/virtual-display) | `0.1.3` | 可选 |
| `mcp` | [MCP](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-MCP/tree/355bff4f9d8716a90d68d714409798d2c19de23e/plugins/mcp) | `0.1.3` | 可选 |
| `home` | [Console](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Console/tree/2d809836c92ede7cdbcbc7b1f7b981dfab3bcc7b/plugins/home) | `0.1.3` | 默认 |
| `scripts` | [主仓](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis/tree/master/packages/plugins/scripts) | `0.2.3` | 默认 |
| `plans` | [主仓](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis/tree/master/packages/plugins/plans) | `0.1.2` | 默认 |
| `desktop` | [主仓](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis/tree/master/packages/plugins/desktop) | `0.2.3` | 可选 |
| `desktop-session` | [Devices](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Devices/tree/a31adbc405f99516f06d4f8f204d84ded955c353/plugins/desktop-session) | `0.1.3` | 可选 |
| `scheduler` | [主仓](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis/tree/master/packages/plugins/scheduler) | `0.2.3` | 默认 |
| `blockly` | [Workflows](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Workflows/tree/464ef190904139bf7ca18b72536ad4055e45f1c2/plugins/blockly) | `0.1.3` | 可选 |
| `history` | [主仓](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis/tree/master/packages/plugins/history) | `0.2.3` | 默认 |
| `plugins` | [主仓](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis/tree/master/packages/plugins/plugins) | `0.2.2` | 默认 |
| `market` | [Console](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Console/tree/2d809836c92ede7cdbcbc7b1f7b981dfab3bcc7b/plugins/market) | `0.3.1` | 默认 |
| `community` | [Community](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Community/tree/433d11167808856f54f3bd34bf43592b7eb37719/plugins/community) | `0.2.3` | 可选 |
| `updates` | [主仓](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis/tree/master/packages/plugins/updates) | `0.1.3` | 可选 |
| `data-management` | [主仓](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis/tree/master/packages/plugins/data-management) | `0.1.2` | 默认 |
| `auth` | [主仓](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis/tree/master/packages/plugins/auth) | `0.2.0` | 默认 |
| `hmr` | [主仓](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis/tree/master/packages/plugins/hmr) | `0.1.2` | 默认 |

## 升级与回退验证

- 使用旧宿主创建托管并产生运行历史，保存调度配置、停用首页，并用旧包名安装 Webhook。新宿主读回 61 个 ID、原运行记录、配置与启停状态。
- 用插件市场将 Webhook 从 0.2.2 升至 0.2.3，重启后回退至 0.2.2。损坏已选版本的入口后，宿主自动加载上一版本。`MAS_IGNORE_PLUGIN_RELEASES=1` 恢复随包版。
- 第三方 Ping 经工作区注册后完成真实回环 ICMP、重载和停用。MCP 协议客户端列出七个工具，带凭据的查询成功，未登录请求被拒绝，停用后路由释放。
- Webhook 通过了回环 HTTP 的成功和 503 错误场景。SMTP 通过了本地 TLS 投递和 550 拒收场景。三家模拟器驱动均可注册和注销，通用 ADB 继续可用。

每个官方包的文件名与 SHA-512 见本次发行目录中的 `npm/index.json`。外仓包另外记录来源仓与完整提交。


## 验收记录

| 范围 | 实际验证 |
| --- | --- |
| 八个插件仓 | 从各自的干净 Git 检出，用公共 npm 源执行 Yarn immutable 安装、类型检查、构建和打包。实际加载 42 个归档工厂，核对插件 ID、资源、版本和 SHA-512。 |
| 主仓独立检出 | 只检出宿主并按已发布的 42 个版本安装，类型检查通过，生成 19 个主仓插件、42 个外仓插件、SDK 与 Runtime 共 63 份归档。默认和完整兼容发行分别在空 npm 项目中启动，首页与健康检查返回 HTTP 200。 |
| Node 与浏览器 | 宿主 148 项 Node 用例通过 135 项，拆分前通过 134 项。其余 13 项拆分前亦失败。历史插件用例 57 项全部通过。Edge 的 32 项场景与基线均为 18 项通过、14 项失败，失败项及断言位置相同。 |
| WebUI 与开发 | 在 Edge 实际挂载市场、日志、社区、Blockly 和 MAA 账号编辑器。在宿主运行期间改动独立仓的首页源码，Cordis 重新应用组件，清除开发覆盖并重启后恢复归档页面。 |
| 数据库 | MySQL 8.3、PostgreSQL 18、MongoDB 8.0.16 各使用独立临时实例。用 0.1.1 驱动从 SQLite 迁入，禁止数据进程下载、仅从归档缓存冷启，再迁回 SQLite，核对迁移前后的数据。 |
| 市场目录 | 在独立目录从公共 npm 重新生成目录，42 个旧版外仓包各只有一条记录，版本历史可查。本次访问官方 Pages 的 `index.json` 返回 HTTP 404。 |
| 设备与账号 | 验证模拟器驱动注册/卸载、通用 ADB 的可用性及通知渠道的本机投递。真实游戏、模拟器进程、OBS、虚拟显示器和第三方账号登录仍需相应设备、软件或账号。 |

外仓候选索引 SHA-256 为 `fa6aa40882a954388cfeadfe657e7e3bdffb72e9bea5de7ac8d578ce1d69ed25`。SDK 0.1.0 的归档 SHA-512 为 `HenXP6pHfQD6HY7UqpsH/5Zf2IeR45vJyVSTHPLaup2b/eyCBuyPWMMKdFbB9I4cujrKaktC33FS+Q3klabduQ==`，独立宿主检出复现了同一摘要。

## Desktop 1.0.4 候选

桌面候选使用 Runtime 0.11.0 和桌面插件 0.2.3，锁定拆仓后的同一组 npm 归档。[桌面候选提交](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Desktop/commit/772eac10e68944dde318ee526bf3f13b704ffbda)

Windows x64 已在独立环境完成全新安装和从公开版 1.0.3 覆盖升级。升级后可以离线启动，并保留外观设置。Windows 便携版也已实测启动。[Windows 安装与升级验收](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Desktop/actions/runs/47426533799)

| Windows 交付文件 | SHA-256 |
| --- | --- |
| `AUTO-MASC-1.0.4-win-x64-setup.exe` | `c2a07735c4a91bc6828c4116c9b6265eae565411d90fa856039ad8e97d99ba45` |
| `AUTO-MASC-1.0.4-win-x64-portable.exe` | `b2d4b944d650590ad087cb5345687175e0a9457562e4f07099e13f9fc4453cce` |

GitHub Actions 已生成并上传 Windows x64 安装包和便携版、Linux x64 AppImage、macOS Intel 与 Apple Silicon 两种 DMG。Apple Silicon 作业使用相同提交与候选归档重跑，通过生成、产物核对和上传。Linux 与 macOS 的验证范围为构建和产物检查。[四平台构建与归档](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Desktop/actions/runs/47426305977)

本次交付时，公共 npm 的 `@auto-mas/runtime` 正式版本为 0.10.0。Runtime 0.11.0、SDK 0.1.0 和 Desktop 1.0.4 已完成候选验收，等待正式发布窗口。
