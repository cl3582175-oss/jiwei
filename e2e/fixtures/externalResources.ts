/**
 * Playwright skip guards for local-only resources. Paths and environment
 * variables are documented in `externalResourcePaths.ts`.
 *
 * Call at the top of a spec file (file-level skip) or inside a test.
 */
import { test } from '@playwright/test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { LLAMA_RUNTIME_ENV, REAL_FIXTURES_ENV, llamaRuntimePath, realManifestPath } from './externalResourcePaths'

export function skipWithoutLlamaRuntime(path = llamaRuntimePath()) {
  test.skip(
    !existsSync(join(path, 'llama-server')),
    `Local llama.cpp runtime not found at ${path}; set ${LLAMA_RUNTIME_ENV} to a directory containing llama-server`
  )
}

export function skipWithoutRealManifest(path = realManifestPath()) {
  test.skip(!existsSync(path), `Frozen real-file manifest not found at ${path}; set ${REAL_FIXTURES_ENV} or JIWEI_HEALTH_REAL_MANIFEST`)
}
