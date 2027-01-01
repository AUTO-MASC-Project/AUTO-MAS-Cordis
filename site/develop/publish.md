# 发布插件

发布到 npm 后，用户就能在插件市场里找到并安装。

## 发布前检查

1. 类型检查和构建通过。
2. 走一遍：启用、使用、重新加载、停用。
3. 包里没有账号、密码和本机路径。

## 填写 package.json

脚手架已经填好大部分内容，重点检查这些：

```json
{
  "name": "auto-mas-plugin-hello",
  "version": "0.1.0",
  "author": { "name": "你的名字" },
  "keywords": ["auto-mas-plugin"],
  "engines": { "node": ">=24" },
  "peerDependencies": {
    "@auto-mas/plugin-sdk": "~0.6.0",
    "@auto-mas/runtime": "^0.16.0"
  },
  "devDependencies": {
    "@auto-mas/plugin-sdk": "0.6.0"
  },
  "mas": {
    "status": "beta",
    "category": "utility",
    "description": { "zh": "我的第一个插件" },
    "services": { "required": ["mas.ui"] },
    "levels": [
      { "kind": "page", "label": "你好", "detail": "/hello", "level": 2 }
    ]
  }
}
```

| 字段 | 说明 |
| --- | --- |
| `name` | 必须是 `auto-mas-plugin-<名称>` 或 `@作用域/auto-mas-plugin-<名称>` |
| `peerDependencies` | 支持的 Runtime 版本。用了新接口时，下限写首次提供它的版本 |
| `os` | 只支持 Windows 时写 `["win32"]` |
| `mas.status` | `stable`、`beta`、`testing-welcome`、`developing`、`discouraged` |
| `mas.category` | `adapter`、`theme`、`notification`、`game-management`、`information`、`core`、`utility` |
| `mas.levels` | 页面和操作的等级，安装前展示给用户 |

`mas.levels` 不用手写：启用插件后，在「插件详情 → 权限等级」点「复制为发布清单」，粘贴进来。

脚手架不会自动加上 SDK。代码里导入了 `@auto-mas/plugin-sdk` 时，像上面这样同时写进 `peerDependencies` 和 `devDependencies`；Cordis 也一样。自己用的库写进 `dependencies`，不要打包 `node_modules`。

## 打包并验证

```sh
npm install
npm pack
```

看一下生成的 `.tgz` 里有没有多余的文件，再到一个空的 npm 项目里安装，确认依赖没有冲突：

```sh
npm install --strict-peer-deps <插件包路径>
```

## 第一次发布

新包要先在本机手动发布一次：

```sh
npm publish --access public
```

之后可以用 GitHub Actions 自动发布。脚手架带有 `.github/workflows/publish.yml`，在 npm 上把仓库登记为可信发布者后，推送和版本号一致的标签就会发布，例如 `v0.1.1`。不需要保存 npm 令牌。

## 出现在市场里

市场按包名发现插件。新版本需要一段时间才会被收录，这期间可以用「按包名安装」。

想暂时隐藏，把 `mas.hidden` 设为 `true` 再发一个版本。

官方插件和 Runtime 的发布流程见[构建与发布](./reference/build-and-release)。
