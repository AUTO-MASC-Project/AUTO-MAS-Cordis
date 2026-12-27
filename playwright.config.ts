import './scripts/legacy-plugin-imports.mjs'
import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  globalSetup: './e2e/warmup.ts',
  use: { launchOptions: { executablePath: process.env.MAS_BROWSER_EXECUTABLE } },
})
