# 写第一个插件

从一个空目录开始，做出一个能在控制台里打开的页面。需要 Node.js 24 和 Git。

## 1. 准备主仓

```sh
git clone https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis.git
cd AUTO-MAS-Cordis
corepack yarn install --immutable
corepack yarn prepare:plugins
```

## 2. 生成插件

```sh
npm run plugin:new -- "hello" --description "我的第一个插件"
```

插件生成在 `external/plugin-hello/`，是一个独立的 Git 仓库：

```text
external/plugin-hello/
├─ index.ts          后端入口
├─ client/index.ts   页面
├─ client/style.css
├─ package.json      包信息和市场信息
└─ AGENTS.md         给开发者和 AI 的约定
```

::: tip 名称
插件名会变成包名 `auto-mas-plugin-hello`，插件市场靠这个前缀发现它。用 `@team/hello` 可以带上 npm 作用域。
:::

## 3. 加载

```sh
npm run dev
```

打开终端里显示的地址，默认是 `http://127.0.0.1:5173`。进入「插件管理 → 加载插件」，选择你的插件，确认信任后加载并启用。

侧栏会出现新页面，里面有一个计数按钮。

::: warning 数据目录
`npm run dev` 默认使用 `~/.cordis-mas`，和正式版是同一份数据。同一个数据目录只能有一个后端，先退出正在运行的 MASuzuran，或者用 `MAS_DATA_DIR` 指定另一个目录。
:::

## 4. 改一改

脚手架生成的页面用浏览器代码绘制。多数插件用不着，声明要显示什么就够了。把 `index.ts` 换成：

<<< ../examples/hello.ts

保存后插件会自动重新加载，刷新页面就能看到表格和按钮。

这段代码做了三件事：

1. 声明一个页面，包含一个表格和一个表单。
2. 提供查询 `hello.list`，表格用它取数据。
3. 提供操作 `hello.add`，表单提交时调用。

最后的 `level: 2` 表示 2 级用户就能使用。不写时只有管理员能看到。

## 5. 检查停用

在「插件管理」停用再启用插件，确认页面消失又出现，没有报错。定时器、监听这类资源怎么释放，见[生命周期与依赖](./lifecycle)。

## 接下来

- [配置声明](./config)：让用户填写设置。
- [页面与操作](./pages)：更多组件和权限。
- [发布插件](./publish)：让别人也能安装。
