# 配置声明

声明插件有哪些设置，控制台会生成表单、校验输入并保存。不需要写页面。

## 基本写法

```ts
import { definePlugin } from '@auto-mas/plugin-sdk/server/features'
import { Schema } from '@auto-mas/plugin-sdk/server/schema'

const Config = Schema.object({
  endpoint: Schema.string().role('link').required().description('服务地址'),
  token: Schema.string().role('secret').description('访问令牌'),
  interval: Schema.natural().min(1).max(60).default(5).description('刷新间隔（分钟）').level(3),
})

export default definePlugin({
  name: 'auto-mas-plugin-example',
  Config,
  apply(ctx, config) {
    ctx.logger('example').info('每 %d 分钟刷新一次', config.interval)
  },
})
```

启用后，设置出现在「全局设置」里这个插件的标签页。保存会用新配置重新运行 `apply`。

::: warning 从 SDK 导入 Schema
直接导入 `schemastery` 得到的是另一份，没有 `.level()` 等扩展。
:::

## 常用声明

| 写法 | 效果 |
| --- | --- |
| `.required()` | 必填，没填时插件不能启用 |
| `.default(值)` | 留空时使用的值 |
| `.description('…')` | 显示的说明 |
| `.role('secret')` | 密码框。已保存的值不会发回浏览器 |
| `.role('path')` | 路径选择器，选的是后端电脑上的路径 |
| `.role('slider')` | 滑块 |
| `.level(3)` | 能修改它的最低等级，默认 4 |

## 按条件显示

用 `union` 表示「选了这个才出现那个」：

```ts
const Config = Schema.intersect([
  Schema.object({
    retry: Schema.boolean().default(false).description('失败时重试'),
  }),
  Schema.union([
    Schema.object({
      retry: Schema.const(true).required(),
      attempts: Schema.natural().min(1).max(10).default(3).description('重试次数'),
    }),
    Schema.object({}),
  ]),
])
```

## 配置和字段是两套东西

`Config` 是插件自己的设置，全局一份。托管和账号里的设置用 `Field` 声明，见[专项适配教程](./adapter)和[声明式界面契约](./contracts/ui)。

更多用法见[插件开发细则](./reference/plugin-development#插件配置声明)。
