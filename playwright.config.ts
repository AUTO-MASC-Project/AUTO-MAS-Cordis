import './scripts/legacy-plugin-imports.mjs'
import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  // 每个 worker 各带一个浏览器和一个后端。按默认的半数核心并发会把机器占满，用例随机超时。
  workers: 4,
  globalSetup: './e2e/warmup.ts',
  use: { launchOptions: { executablePath: process.env.MAS_BROWSER_EXECUTABLE } },
})
