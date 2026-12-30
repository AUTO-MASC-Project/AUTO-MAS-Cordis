# 插件依赖声明契约

> 所属契约体系见 [README.md](README.md)。

插件和别的插件、中间件之间的关系写成三样，「插件管理」据此展示，Runtime 据此装配。

| 声明 | 含义 | 服务不在时 | 谁处理 |
| --- | --- | --- | --- |
| `inject` | 必需依赖，Cordis 原有写法 | 插件不启动，已启动的停下 | Cordis |
| `want` | 可选依赖 | 插件照常工作 | SDK |
| `provide` | 本插件提供的服务 | — | Cordis |

类型和 `definePlugin` 来自 `@auto-mas/plugin-sdk/server/features`，实现在 `server/features.ts`。

## 1. 两种写法

**只做声明**：写服务名数组，用到时再读。适合「调用时看一眼」的依赖。

```ts
export default definePlugin({
  inject: ['mas.database'],
  want: ['mas.desktop-session'],
  apply(ctx) {
    const open = () => ctx.get('mas.desktop-session') // 没有时是 undefined
  },
})
```

**自动接上**：写「服务名 → 接线函数」。服务出现时运行函数，消失时撤掉它登记的内容，再出现时重新运行。适合注册页面、节点、通知目录这类「对方在就挂上去」的逻辑。

```ts
import { definePlugin } from '@auto-mas/plugin-sdk/server/features'

export default definePlugin({
  name: 'example',
  inject: ['mas.database'],
  provide: 'example',
  want: {
    'mas.ui': (ctx, store: Store) => registerPages(ctx, store),
    'mas.notifications': true,
  },
  apply(ctx) {
    const store = new Store(ctx)
    ctx.provide('example', store)
    return store // 交给接线函数
  },
})
```

值写 `true` 表示只做声明，同数组写法。

## 2. 规则

1. `want` 写在传给 `definePlugin` 的对象上。内置插件的 `Feature.component` 和外部插件的默认导出都用同一种写法。不带接线函数时可以不套 `definePlugin`。
2. 接线函数的 `ctx` 是这项依赖自己的作用域。注册都要登记在它上面，不要登记在外层的 `ctx` 上，否则服务消失时撤不掉。
3. 接线函数的第二个参数是 `apply` 的返回值。`apply` 返回函数时仍按 Cordis 的清理函数处理。用了接线函数时，`apply` 不要写成生成器。
4. 接线函数返回函数时，按清理函数处理。
5. 一个接线函数只等一个服务。还要等第二个时，在函数里用 `ctx.inject([...], …)`，并把第二个服务在 `want` 里写成 `true`。
6. 同一个服务不要同时写进 `inject` 和 `want`。
7. 缺少可选服务只能让功能变少，不能放宽权限。例如没有 `mas.access` 时按只有管理员可用处理。
8. 「插件管理」的插件详情把 `want` 显示为「可选依赖」。它写在插件模块里，Runtime 不为了显示去载入停用的插件：内置插件和本机载入过的外部插件停用后仍能看到（内容是上次载入时的声明），从未载入过的外部插件要启用或读取声明后才显示。`want` 不参与装配顺序，也不算缺依赖。

## 3. 可声明的例外

无。服务名要到运行时才能确定时（例如按用户配置决定依赖哪个），直接用 `ctx.inject`，并在插件说明里写明。
