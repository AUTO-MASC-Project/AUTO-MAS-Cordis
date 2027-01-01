# 生命周期与依赖

插件会被启用、停用和热重载很多次。每次停用都要把自己留下的东西收干净。

## 声明依赖

| 写法 | 含义 | 服务不在时 |
| --- | --- | --- |
| `inject` | 必需 | 插件不启动，已启动的会停下 |
| `want` | 可选 | 插件照常工作 |
| `provide` | 提供给别人 | 无 |

```ts
import { definePlugin } from '@auto-mas/plugin-sdk/server/features'

export default definePlugin({
  name: 'auto-mas-plugin-example',
  inject: ['mas.database'],
  want: {
    'mas.ui': ctx => registerPages(ctx),
  },
  apply(ctx) {},
})
```

`want` 里的函数在服务出现时运行，服务消失时撤掉它注册的内容。注册要写在函数收到的 `ctx` 上，写在外层的 `ctx` 上就撤不掉。

缺少可选服务时，功能可以变少，权限不能放宽。

## 释放资源

通过 `ctx` 注册的页面、事件和服务会自动撤销。自己创建的定时器、子进程、文件监听，用 `ctx.effect` 包起来，返回清理函数：

```ts
apply(ctx) {
  ctx.effect(() => {
    const timer = setInterval(refresh, 60_000)
    return () => clearInterval(timer)
  })
}
```

::: warning 模块顶层不要放状态
不要在文件顶层启动定时器或保存可变数据。热重载会重新执行模块，旧的还在，新的又来一份。
:::

## 常用服务

| 服务 | 用途 |
| --- | --- |
| `mas.ui` | 页面、查询、操作、HTTP 路由 |
| `mas.database` | 保存数据 |
| `mas.files` | 插件自己的文件目录 |
| `mas.network` | 访问互联网 |
| `mas.notifications` | 发送通知、注册渠道 |
| `mas.settings` | 在全局设置里增加分组 |
| `mas.environment` | 模拟器、游戏和脚本程序 |
| `mas.scripts` | 托管和账号 |
| `mas.adapters` | 注册专项 |
| `mas.theme` | 注册主题 |

## 常用事件

| 事件 | 什么时候 |
| --- | --- |
| `mas/run-stage` | 运行进入新的阶段 |
| `mas/before-script`、`mas/after-script` | 脚本运行前后，按顺序执行，设备仍被占用 |
| `mas/run-finished` | 一次运行结束并保存后 |
| `mas/queue-finished` | 一个队列结束 |
| `mas/scheduler-idle` | 所有队列和运行都结束 |

细节见[依赖声明契约](./contracts/dependencies)和[运行与调度](./reference/scheduling)。
