# 文档站

面向用户和插件开发者的文档，使用 [VitePress](https://vitepress.dev/)。它是独立的包，不属于主仓的 Yarn 工作区。

```sh
cd site
corepack yarn install
corepack yarn dev      # 本机预览
corepack yarn build    # 构建到 .vitepress/dist，遇到死链会失败
corepack yarn preview  # 预览构建结果
```

| 目录 | 内容 |
| --- | --- |
| `guide/` | 使用指南 |
| `develop/` | 插件开发教程 |
| `develop/contracts/`、`develop/reference/` | 引用仓库 `docs/` 的原文，不在这里改。`docs/` 新增文件时，在这里加一个引用页并登记到 `.vitepress/config.ts` 的侧栏 |
| `examples/` | 教程里的示例代码，页面直接引用这些文件 |
| `public/images/` | 控制台截图，界面改动后重新截取 |
