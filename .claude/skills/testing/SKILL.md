---
name: testing
description: 为 AUTO-MASC 写测试、跑验证、做浏览器或端到端验收时使用。
---

# 测试与验证

## 测试用例归谁提交

- 可以在本地新增和运行测试。
- 新增或改动的测试用例只由专门的 E2E 会话提交。其他会话需要端到端测试时调用 E2E 会话，合适的用例由它提交。改动让已跟踪的测试失败时，在本地修好后交给 E2E 会话。
- 临时测试、脚本、临时 tsconfig 放仓库外的临时目录，用完删掉。做完检查 `git status --short`，没有多余文件。
- 已跟踪的测试继续维护，拆仓前遗留的专项、社区、日志测试仍由主仓运行。删掉主仓里和插件仓重复的实现时，它的测试一起搬到插件仓。

## 主仓验证

```sh
corepack yarn prepare:plugins
corepack yarn test
corepack yarn typecheck
corepack yarn build
corepack yarn test:browser
```

- 打包相关改动先 `prepare:plugins`。浏览器测试可用 `MAS_BROWSER_EXECUTABLE` 指定已有浏览器。
- 浏览器测试装的是 `dist/official-plugins` 里的构建产物。官方插件改过源码但还没发布时，会因产物过期而失败：先在插件仓构建，再用 `MAS_OFFICIAL_PLUGIN_WORKSPACES` 指向它。
- 独立插件仓运行自己的 `typecheck` 和 `build`，并验证加载、功能探测和打包。
- 工作流改动按[固定的引擎测试和两个 e2e](../../../docs/testing.md#工作流验收样例)验收。
- 权限改动用 2 级账号预览，并直接发请求确认被拒。

## 运行实例

用独立的 `MAS_DATA_DIR` 和 `MAS_PORT`，不碰日常数据。测试账号和令牌不写进仓库和提交。

## 汇报

写清跑了哪些命令、结果如何、哪些没验证（真实设备、账号、Windows 安装、子会话等）。失败就如实贴出，区分本次引入的和原来就有的。
