import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import base from '../electron.vite.config'

const main = base.main!
export default defineConfig({
  ...base,
  main: {
    ...main,
    build: {
      ...main.build,
      rollupOptions: {
        ...main.build?.rollupOptions,
        input: {
          ...(main.build?.rollupOptions?.input as Record<string, string>),
          index: resolve('e2e/fixtures/ragRerankerBenchmarkMain.ts')
        }
      }
    }
  }
})
