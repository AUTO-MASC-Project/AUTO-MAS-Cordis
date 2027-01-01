# 游戏与脚本

MASuzuran 负责调度，游戏里的操作由脚本完成。先按脚本自己的说明装好并跑通，再来这里接入。

## 已有专项的游戏

| 游戏 | 脚本 | 接入前要知道的 |
| --- | --- | --- |
| 明日方舟 | [MAA](https://github.com/MaaAssistantArknights/MaaAssistantArknights) | 可用图形版或 maa-cli，由登记的程序决定。 |
| 明日方舟：终末地 | MaaEnd | 先在 MaaEnd 里建好实例，账号里留空的项沿用实例。 |
| 原神 | [BetterGI](https://www.bettergi.com/) | 0.45.3 以上，先建好一条龙配置。仅 Windows。 |
| 崩坏：星穹铁道 | [三月七小助手](https://m7a.top/)、SRA | 可以只用一个，也可以按顺序组合两个。 |
| 崩坏：星穹铁道 | [StarRailCopilot](https://github.com/LmeSzinc/StarRailCopilot) | 运行账号所选的 SRC 配置，队列进入等待后结束。 |
| 绝区零 | 一条龙（OneDragon） | 运行指定实例。仅 Windows。 |
| 鸣潮 | [OK-WW](https://github.com/ok-oldking/ok-wuthering-waves) | 支持打包版和源码版。「就绪后等待」建议 60 秒。 |
| 异环 | OK-NTE | 使用独立本体。「就绪后等待」建议 60 秒。仅 Windows。 |
| 蔚蓝档案 | [BAAH](https://github.com/BlueArchiveArisHelper/BAAH) | 先在 BAAH 里建好配置。 |
| 重返未来：1999 | [M9A](https://github.com/MAA1999/M9A) | 官服支持切号。电脑端可以由 MASuzuran 打开游戏。 |
| 星塔旅人 | [MaaStellaSora](https://github.com/MaaStellaSora/MaaStellaSora) | 接管已经打开的 Windows 游戏窗口。 |
| 无限暖暖 | [奇想盒](https://github.com/nikkigallery/Whimbox) | 需要管理员权限。运行完会关闭游戏。 |

每个专项的最新说明在插件市场的「插件详情」里。托管详情页的「本专项的特殊行为」会列出它对脚本做的特殊处理。

## 没有专项的脚本

新建托管时，「通用执行器」里有三种选择。

### 通用脚本

运行任意程序或命令行脚本。填好可执行文件和启动参数后，用日志判断成功还是失败：

| 设置 | 作用 |
| --- | --- |
| 成功日志 | 退出码为 0，并且日志里出现这段内容，才算成功。 |
| 失败日志 | 日志里一出现就停止，并记为失败。 |
| 日志文件 | 程序只把日志写进文件时填写。 |
| 追踪进程名 | 启动器退出后，继续等待真正干活的程序。 |
| 配置文件或文件夹 | 配合账号的「账号配置来源」，每个账号换用自己的配置，运行后还原。 |

脚本需要满足两点：启动后能自己开始干活，并且有日志或退出码可以判断结果。

### MaaFramework

运行任意支持 ProjectInterface V2 的 MaaFramework 项目，也就是目录里有 `interface.json` 的那类。

### Node.js 工作流节点

运行一个本机的 JavaScript 模块，适合自己写小工具的人。

## 你的脚本设置不会被改乱

脚本原来的配置是模板，MASuzuran 里的设置是覆盖。运行时才把覆盖写进去，结束后还原。单独打开脚本时，看到的仍是你自己的配置。

程序意外退出时，下次启动或运行前会自动还原。还原失败会发通知，也可以在「全局设置 → 数据管理 → 未还原的脚本配置」里处理。

个别脚本做不到完全还原，专项会在「本专项的特殊行为」里说明。

## 想接入新的脚本

先试通用脚本。需要读任务进度、切换账号这类更细的功能时，可以[写一个专项](/develop/adapter)，也可以[让 AI 来写](/develop/with-ai)。
