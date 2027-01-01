# 安装

Windows 用户推荐桌面版。服务器或习惯命令行的用户可以通过 npm 运行。

## Windows 桌面版

1. 打开[桌面版下载页](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Desktop/releases)，在最新版本的 Assets 里选择文件：

   | 文件名结尾 | 说明 |
   | --- | --- |
   | `win-x64-setup.exe` | 安装版 |
   | `win-x64-portable.exe` | 便携版，不用安装 |

   同一页也有 macOS 的 `dmg` 和 Linux 的 `AppImage`。多数游戏脚本只支持 Windows，在其他系统上能用的专项较少。

2. 打开程序，选择 npm 下载源，再勾选需要的专项。程序会下载 Runtime 和这些插件，请保持联网。
3. 「桌面强化」默认勾选，它提供托盘图标和开机自启。

没有勾选的专项以后可以在[插件市场](./plugins)里安装。升级桌面版不会自动更换 Runtime，两者分别更新。

## 通过 npm 运行

需要 [Node.js 24](https://nodejs.org/) 或更高版本。Windows、Linux 和 macOS 都可以。

第一次先创建运行环境：

```sh
npx --package=@auto-mas/runtime masuzuran --init-environment
```

之后每次启动只用这一条：

```sh
npx --package=@auto-mas/runtime masuzuran
```

启动后在浏览器打开 <http://127.0.0.1:5141>。端口被占用时会依次尝试到 `5150`，实际地址以终端输出为准。

::: tip 创建环境时一起装插件
在第一条命令后面加上插件的完整包名，就能一起安装，例如 `@auto-mas/auto-mas-plugin-adapter-maa`。
:::

::: details 不创建运行环境可以吗
可以直接运行第二条命令，基础控制台能用。这时依赖由你自己用 npm 管理，不能在控制台里安装和更新插件。
:::

## 第一次打开控制台

先注册超级管理员，设置用户名和密码。这个账号拥有全部权限，请用不容易猜到的密码。

如果页面要求填写「主机注册码」，到数据目录打开 `admin-registration.key`，复制里面的内容。远程访问或使用已有数据目录时会出现这一步。注册码在后端重启后会变，注册成功后失效。

数据目录默认是用户目录下的 `.cordis-mas`。

## 接下来

[配置第一个托管](./first-run)。
