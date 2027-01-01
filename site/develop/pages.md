# 页面与操作

页面由三部分组成：声明要显示什么，提供查询数据的函数，提供用户能执行的操作。

## 一个完整的页面

```ts
ui.scope(ctx, page, queries, actions, { level: 2 })
```

<<< ../examples/hello.ts

导航、登录、权限检查和刷新由控制台负责。

## 常用组件

| `type` | 显示 | 关键属性 |
| --- | --- | --- |
| `text` | 一段文字 | `text` 或 `query` |
| `table` | 表格 | `query`、`columns`、`rowActions` |
| `form` | 表单 | `action`、`fields`、`submitLabel` |
| `metrics` | 一组数字 | `query` |

表格的开关列写成 `{ key: 'enabled', label: '启用', toggle: 'example.toggle' }`，切换时调用这个操作，传入 `{ id, value }`。

完整列表见[声明式界面契约](./contracts/ui)。

## 权限

页面、查询和操作都要声明最低等级。**不写就是 4 级**，只有管理员能用。

选择等级时按顺序问：

1. 它会让 MASuzuran 运行别的程序，或读写别的路径吗？会，用 4。
2. 它会影响别人的账号或抢占设备吗？会，用 3。
3. 它只关系到某个游戏账号自己吗？是，用 2。

2 级用户只能操作分配给自己的游戏账号。输入里带有 `scriptId` 或 `accountId` 时会自动检查归属。用其他标识时，要自己说明它属于谁，见[权限等级契约](./contracts/access)。

不要自己读取用户的等级做判断。

## 校验输入

操作可能来自页面，也可能来自 API 或 AI 助手。不要相信输入，无效时抛出错误，消息会显示给用户：

```ts
'hello.add': input => {
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name) throw new Error('请填写名称')
}
```

错误消息写清哪里不对、怎么改，不要带密码和令牌。

## 自己绘制页面

声明式组件做不到时，可以用浏览器代码绘制，例如画布或编辑器。脚手架生成的就是这种写法：`ui.client` 登记模块，`client/index.ts` 导出 `mount(element, context)`。

- 样式只作用于自己的容器，颜色使用 `--mas-*` 变量，这样能跟随主题。
- 离开页面时 `dispose()` 会被调用，在里面清理。
- 需要占满整个页面时，在页面声明里加 `layout: 'full'`。

见[插件业务页面](./reference/plugin-development#插件业务页面)。
