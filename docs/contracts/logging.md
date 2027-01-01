# C13 日志契约

> 所属契约体系与例外原则见 [README.md](README.md)。
> 状态：已实现，随下一个 Runtime 和 SDK 版本发布。
> 实现：`server/logging.ts`（等级、打码、运行日志）、`server/lifecycle-logs.ts`（终端输出）、`external/plugin-logger`（系统日志页面）。

## 0. 一句话

**后台发生的关键事情都按等级写进系统日志，终端和「系统日志」页面看到同一份内容；脚本程序的原始输出只进运行历史。**

## 1. 两种日志

| 日志 | 内容 | 写法 | 在哪里看 |
| --- | --- | --- | --- |
| 系统日志 | 程序自身和各插件发生的事 | `ctx.logger('插件 ID')`，运行中用 `options.logger` | 终端、「系统日志」 |
| 运行历史 | 某一次运行的完整过程，含脚本程序的原始输出 | `options.logger`、`options.log` | 「运行历史」、调度中心 |

## 2. 契约

### 2.1 等级

| 等级 | 什么时候用 | 例子 |
| --- | --- | --- |
| `error` | 操作失败，需要用户处理 | 运行最终失败；运行结束后脚本配置没能还原 |
| `warn` | 出了问题，但已经降级、会重试，或者用户的设置没有生效 | 第 1 次尝试失败准备重试；所选策略不存在，改用默认 |
| `info` | 用户关心的关键节点，一次运行大约 10 行以内 | 开始运行、用时和结果；选用的关卡；更新完成 |
| `debug` | 排查问题才需要的细节 | 阶段开始和结束、程序版本、可以忽略的清理失败 |

1. 用户主动取消记 `info`，不是错误。
2. 可有可无的文件不存在、探测没有结果等正常情况不记，或者只记 `debug`。
3. 捕获错误后继续运行的，至少记一条日志并写明原因，不要静默忽略。
4. 定时检查一类会反复失败的操作，同样的原因只记一次，恢复后再记。
5. 一句话说清发生了什么、有什么影响。不写「出错了」，也不贴堆栈。

### 2.2 普通插件

```ts
import { errorText } from '@auto-mas/plugin-sdk/server/logging'

const logger = ctx.logger('example') // 来源用插件 ID
logger.info('已同步 %d 条记录', count)
logger.warn('同步失败，10 分钟后重试：%s', errorText(error))
```

- 第一个参数是格式串，变量用 `%s`、`%d` 传入，不拼进格式串。
- 错误用 `errorText(error)` 转成文字：它带上错误链里的原因，去掉常见凭据，不带堆栈。
- 对象会显示成「[结构化参数已省略]」，因为其中可能有配置和凭据。只写需要的字段。
- 拿不到 `ctx` 的类，由创建者传入 `SystemLogger`。

### 2.3 专项适配的运行日志

```ts
import { errorText, runLogger } from '@auto-mas/plugin-sdk/server/logging'

async run(script, options) {
  const logger = runLogger(options)
  await closeRunningPrograms([command], { signal: options.signal, logger, executionTarget: script.executionTarget })
  logger.info(`使用关卡 ${stage}`)
  try { await backup() } catch (error) { logger.warn(`运行前归档失败，已跳过：${errorText(error)}`) }
}
```

- `options.logger` 的每条消息同时写两处：运行历史里以 `[DBG]`、`[INF]`、`[WRN]`、`[ERR]` 开头；系统日志里来源是专项 ID，开头是 `[托管 · 账号]`。专项不用自己加名字。
- 参数是完整的一句话，不是格式串，`%` 原样显示。
- `options.log` 只用来转交脚本程序的原始输出，只进运行历史。专项自己的话不用它写。
- `runLogger(options)` 在没有 `options.logger` 的场合（维护动作、单独测试）退回 `options.log`。启动目标的钩子和脚本程序更新的上下文也可以传给它。
- 要被 `parseTaskLog`、`observeLog` 读取的标记行是数据，仍然用 `options.log`。
- 子进程只能写标准输出时，可以让它自己的提示以 `[WRN] ` 这类标记开头，由父进程转给 `options.logger`。做法见 MaaFramework 专项的 `worker-log.ts`。

### 2.4 谁记什么

下面这些由 Runtime 和中间件统一记录，插件不重复写：

| 内容 | 谁记 |
| --- | --- |
| 运行开始、阶段、用时、结果、重试、取消 | 执行（来源为专项 ID） |
| `options.task` 上报的任务：完成、跳过记 `info`，失败记 `warn`，开始记 `debug` | 执行 |
| 当天的计划、脚本配置的还原和还原失败 | 执行 |
| 程序启动、退出和关闭已在运行的程序 | SDK 的 `runObservedProcess`、`closeRunningPrograms` |
| 模拟器和游戏的启动、关闭 | 运行环境 |
| 脚本程序的安装、检查更新、更新和维护动作 | 运行环境 |
| 队列触发、跳过、结束和前后脚本 | 调度器 |
| 通知发送失败 | 通知中心 |
| 插件载入和启动失败 | Runtime（来源 `plugins`） |

插件抛出的错误由调用它的中间件记录。已经抛出的错误不要再记一遍，除非合并后会丢掉原因。

### 2.5 打码

1. 终端和「系统日志」页面输出前走同一道打码：插件配置里声明为密钥的值；链接里的账号密码；以 `password`、`token`、`secret`、`cookie`、`cdk` 等名字出现的值。
2. 运行日志另外遮掉本次运行用 `options.credentials` 取出的凭据。
3. 打码认不出所有写法。密码、令牌、登录账号、CDK 和带 CDK 的下载地址不写进日志。需要指明账号时用账号的显示名。
4. 程序的启动参数可能含凭据，只记个数，不记内容。

### 2.6 显示

- 终端默认显示 `info` 及以上。启动时加 `--log-level error|warn|info|debug` 调整，`debug` 还会显示错误的调用位置。
- 「系统日志」页面保留最近 1000 条，含 `debug`，按等级和来源筛选。

## 3. 可声明的例外

没有。Loader 和 HMR 的消息只放行已知格式，因为它们可能引用插件配置。
