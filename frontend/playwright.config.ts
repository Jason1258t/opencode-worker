import { defineConfig } from '@playwright/test'
export default defineConfig({
  testDir: 'tests',
  testMatch: '**/*.spec.ts',
  workers: 3,
  timeout: 20000,
  use: {
    baseURL: 'http://127.0.0.1:5188',
    viewport: { width: 1440, height: 900 },
    timezoneId: 'Europe/Moscow',
    locale: 'ru-RU',
    screenshot: 'only-on-failure',
  },
  webServer: [
    { command: 'npm run dev -- --port 5188 --strictPort --bypass-lock', url: 'http://127.0.0.1:5188' },
    {
      command: 'npm run dev:api -- --port 5189 --strictPort --bypass-lock',
      url: 'http://127.0.0.1:5189',
    },
  ],
})
