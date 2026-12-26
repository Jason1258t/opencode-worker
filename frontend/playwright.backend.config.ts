import { defineConfig } from '@playwright/test'
const origin = 'http://127.0.0.1:5191'
const backend = 'http://127.0.0.1:5192'
export default defineConfig({
  testDir: 'tests',
  testMatch: 'backend.smoke.ts',
  use: { baseURL: origin },
  webServer: [
    {
      cwd: process.env.FORGE_BACKEND_DIR ?? '../backend',
      command:
        'go run -mod=readonly ./cmd/forge-backend -demo -listen 127.0.0.1:5192 -origin ' +
        origin +
        ' -db :memory:',
      url: backend + '/api/v1/projects',
    },
    {
      command: 'npm run dev:api -- --port 5191 --strictPort --bypass-lock',
      env: { FORGE_PROXY: backend },
      url: origin,
    },
  ],
})
