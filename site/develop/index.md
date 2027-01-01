# 架构与概念

MASuzuran 是一组 [Cordis](https://github.com/cordiverse/cordis) 插件。主程序只负责把它们装配起来，托管、调度、通知、主题和控制台都由插件提供。

## 四层

| 层 | 做什么 | 例子 |
| --- | --- | --- |
| 桌面端 | 运行 Runtime 的外壳，提供托盘和开机启动 | AUTO-MAS-Cordis-Desktop |
| Runtime | 装配插件，不包含具体功能 | `@auto-mas/runtime` |
| 中间件 | 设计好的公共能力 | 通知中心、调度器、计划表、运行环境 |
| 插件 | 具体的功能 | Server 酱渠道、MAA 专项 |

多数插件基于中间件开发，也可以直接使用 Runtime 的服务。选哪一层取决于要做的事：

| 我想 | 写什么 | 从哪里开始 |
| --- | --- | --- |
| 接入一个游戏脚本 | 专项 | [专项适配教程](./adapter) |
| 把通知发到新的地方 | 通知渠道 | [通知渠道教程](./notification-channel) |
| 加一个页面或小工具 | 普通插件 | [写第一个插件](./quick-start) |
| 换配色和背景 | 主题 | [主题](./reference/themes) |
| 给工作流加积木 | 普通插件 | [工作流节点契约](./contracts/workflow-nodes) |
| 支持新的多开模拟器 | 模拟器驱动 | [运行与调度](./reference/scheduling) |

## 一个插件长什么样

```ts
import { definePlugin } from '@auto-mas/plugin-sdk/server/features'

export default definePlugin({
  name: 'auto-mas-plugin-example',
  inject: ['mas.ui'],
  apply(ctx) {
    ctx.logger('example').info('插件已启动')
  },
})
```

- `inject` 列出必需的服务。服务都就绪后才会调用 `apply`。
- `apply(ctx)` 里注册页面、监听事件。`ctx` 是这个插件自己的作用域，停用时注册的内容一起撤销。

## 契约

中间件和插件之间的约定写成契约：类型、规则、谁负责什么，以及允许的例外。原则是：

1. 契约覆盖常见情况，插件不用自己造轮子。
2. 下游脚本确实做不到时，可以例外，但要在代码里声明改了什么、为什么。
3. 没有声明就越界，算缺陷。

教程讲怎么上手，契约是最终依据。两者不一致时以[契约](./contracts/overview)为准。

## 包和仓库

| 包 | 用途 |
| --- | --- |
| `@auto-mas/runtime` | 主程序，提供 `masuzuran` 命令 |
| `@auto-mas/plugin-sdk` | 插件用的类型和工具函数 |
| `@auto-mas/auto-mas-plugin-<名称>` | 官方插件 |
| `auto-mas-plugin-<名称>` | 社区插件，也可以带作用域 |

插件只从 SDK 导入，不引用主仓的源码路径。

## 需要的环境

Node.js 24 以上、Git，代码使用 TypeScript 和 ESM。Windows 是首要平台，只在某个系统可用的功能要探测并标明。

接下来：[写第一个插件](./quick-start)。
