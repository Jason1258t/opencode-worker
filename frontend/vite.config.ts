import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
export default defineConfig(({ mode }) => ({
  cacheDir: 'node_modules/.vite-' + mode,
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    fs: { allow: ['.', '../contracts/fixtures'] },
    proxy: process.env.FORGE_PROXY
      ? { '/api/v1': { target: process.env.FORGE_PROXY, ws: true } }
      : undefined,
  },
  test: { include: ['tests/**/*.test.ts'] },
}))
