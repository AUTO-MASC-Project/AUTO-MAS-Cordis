---
name: plugin-release
description: 提升版本号、打包、发布 npm 包（SDK、Runtime、插件）、登记可信发布、插件市场元数据时使用。
---

# 发版与市场

推送、发版、提升版本号都只在用户明确要求时做。

## 发版顺序

发布由 GitHub Actions 可信发布（[publish.yml](../../../.github/workflows/publish.yml)）按标签执行。

1. 推 `sdk-v<SDK 版本>` 和 `plugins-v<Runtime 版本>` 标签。
2. 用 `npm view` 确认新版本能查到（入库可能要几分钟）。
3. 推 `v<Runtime 版本>` 标签发 Runtime。

不需要在第 2 步之外另做一轮预校验再发。外仓插件推与 `package.json` 版本一致的 `v<版本>` 标签。

- 新包 npm 上还不存在时，先由用户手动发布一次，再 `corepack yarn trust:npm <插件仓>` 登记（需要用户完成 2FA）。
- 已发布且内容相同的归档直接复用；内容变了要提版本。行尾影响归档摘要，按 `.gitattributes`。
- 发完后插件中心仓按发行记录重新生成目录并推送，本机运行 `corepack yarn prepare:plugins` 刷新开发缓存。

### 兼容范围整体上调时

宿主接口有破坏、各插件的 `@auto-mas/runtime` 范围都要改时：

- 顺序改为 `sdk-v…` → `npm view` 能查到 → 插件仓把开发依赖升到新 SDK、更新锁文件后推标签 → `plugins-v…` → `v…`。插件排在 Runtime 前面，否则用户升级时找不到兼容版本。
- SDK 发布前，插件仓只能先改版本号和兼容范围。主仓和插件仓的范围要一起改，否则本机开发环境拒绝加载插件。
- 停发或并入核心的插件，装着旧版的用户升级会被拦下。发版前问用户要不要发一个只声明 Runtime peer 的过渡空版本。
- 建议用户发版前从上一发布版做一次升级演练（做不做由用户定）：临时 npm 源只监听回环地址，每条 `publish` 显式带 `--userconfig` 和 `--registry`，不读真实的 `~/.npmrc`。npm 版本发出后不能覆盖。

## 版本与依赖

- 改版本同步更新锁文件。兼容范围和依赖写法见 `masuzuran-development`。
- 安装锁定确切版本和 SHA-512，严格 peer 校验，不用 `--legacy-peer-deps`。
- Desktop 只在桌面环境或启动协议变化时发版。

## 市场

- 包名：官方 `@auto-mas/auto-mas-plugin-<名称>`，第三方 `auto-mas-plugin-<名称>` 或带作用域。
- 目录是按发行记录生成的静态 JSON。升级保留配置和启停状态。第三方和新安装的插件默认停用，用户确认信任后启用。
- `package.json` 的 `mas` 字段（hidden、status、category、description、locales、services、levels）全部可选。status：stable、beta、testing-welcome、developing、discouraged。category：adapter、theme、notification、game-management、information、core、utility。改了元数据要发新版才生效。
- Node 版本、系统和架构写 `engines.node`、`os`、`cpu`；用到的 Cordis 服务写 `mas.services`，注册项的权限等级写 `mas.levels`。
- 包里不用 `autoMas.hostDependencies`，不打包 `node_modules`，预检会拒绝。
- 社区插件上架按插件中心仓库的 `docs/listing.md`，审核过的版本记在 `reviews.json`。

命令与细节见[开发文档](../../../docs/build-and-release.md#npm-可信发布)和[市场计划](../../../docs/plugin-market-plan.md)。
