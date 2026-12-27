# 主题

## 主题插件

在「插件配置 → theme」可以找到独立的 `theme-suzuran`（铃兰黄）。在「全局设置 → 外观与语言」选择主题和显示模式。预览只应用于当前标签页，保存后所有已连接的控制台都会更新。

主题插件依赖 WebUI 提供的 `mas.theme` 服务，可注册 JSON 清单或使用相同结构的对象。将清单和图片随插件发布。

```js
import { fileURLToPath } from 'node:url'

export default {
  inject: ['mas.theme'],
  apply(ctx) {
    const root = fileURLToPath(new URL('./theme/', import.meta.url))
    ctx.get('mas.theme').register(ctx, 'theme.json', { root })
  },
}
```

```json
{
  "schemaVersion": 1,
  "id": "example",
  "label": "示例",
  "palettes": {
    "light": { "primary": "#386650" },
    "dark": { "primary": "#a3d4ae" }
  },
  "surfaces": {
    "panel": { "blur": 14, "opacity": 0.86 },
    "card": { "blur": 9, "opacity": 0.82 },
    "inset": { "blur": 5, "opacity": 0.9 }
  },
  "assets": {
    "brand.avatar": "avatar.png",
    "brand.favicon": "favicon.png",
    "nav.home": "icons/home.png",
    "background.workspace": "images/pattern.webp"
  },
  "portraitBackground": "images/pattern-portrait.webp"
}
```

颜色使用 `#RRGGBB`，支持 `primary`、`background`、`surface`、`text`、`muted`、`border`、`sidebar`、`sidebar-text`、`sidebar-active`、`console`、`console-text`、`focus`、`success`、`warning` 和 `danger`。业务页可通过对应的 `--mas-*` 变量使用这些颜色。主题图片支持 PNG、JPEG、WebP 或 ICO，路径相对于已登记的主题目录。

`assets` 中的 `background.workspace` 设置默认工作区背景。主题清单可用顶层字段 `portraitBackground` 指定竖屏背景，窗口高度大于或等于宽度时自动切换。省略竖屏图片时沿用默认背景。

工作区背景和竖屏背景除 PNG、JPEG、WebP 外，也可以使用 MP4 或 WebM 视频。视频循环播放且默认静音，标签页不可见时暂停，系统开启「减少动态效果」时停在当前画面。动态 WebP 按普通图片处理。素材接口支持分段请求。

`wallpaper` 调整背景效果：`blur` 为 0–32 像素的模糊，`dim` 为 0–1 的页面底色遮罩强度，省略时使用默认强度，`volume` 为 0–1 的视频音量，省略时静音。浏览器不允许页面在用户交互前自动播放声音，设置了音量的视频会先静音播放，用户首次点击或按键后出声。静态图片且未设置模糊时，背景仍是 `.main-shell` 的 CSS 背景图，其余情况在工作区后方的独立图层中渲染。

`mas.theme` 的 `register()` 返回 `{ update(manifest) }`。用对象注册的主题可在运行时调用它替换清单，例如用户修改了自定义主题的设置，ID 需保持不变。

声明式表单新增两种字段：`kind: 'upload'` 将用户选择的文件分片提交给 `upload` 指定的动作，每次调用传入 `{ uploadId, name, size, offset, data }`，其中 `data` 为 Base64，动作返回 `{ uploadId }`，上传完成后该字段的值即为此 `uploadId`，可用 `accept` 和 `maxBytes` 限制类型和大小。`kind: 'color'` 提供取色器，值为 `#RRGGBB`。

`surfaces` 可分别配置主面板（`panel`）、普通卡片（`card`）和内嵌卡片（`inset`）。`blur` 为 0–32 像素，`opacity` 为 0–1 的底色不透明度。单独设置非零模糊时，底色不透明度默认为 0.85。缺省的层级沿用原有样式。业务插件可在卡片元素上加 `data-mas-surface`，值为相应层级。

主题可用 `nav.<页面键>` 覆盖指定的侧栏图标，用 `page.<页面键>` 单独设置页面标题图标。WebUI 优先查找页面声明的 `themeIcon`，其次使用页面注册的 `id`。例如，概览页的图标键为 `home`，可用 `nav.home` 覆盖，旧主题的 `nav.dashboard` 也能继续使用。缺省或图片加载失败时显示页面默认图标。铃兰黄使用页面默认侧栏图标。开发模式下修改 JSON 清单或图片会触发外观刷新，停用插件会回收对应资源。
