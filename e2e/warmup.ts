import { startApp } from './auth.ts'

/**
 * Playwright 的工作进程只读不写转译缓存，插件模块又是启动应用时才动态导入的，不预热的话每个工作进程每次
 * 都在主线程上重新转译几百个文件。并行时事件循环会堵几十秒，紧跟着的首次注册就超过测试时限。
 * 开跑前在运行器进程里启动一次应用，让它们进缓存。
 */
export default async function warmup() {
  const app = await startApp()
  await app.close()
}
