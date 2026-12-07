import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  export interface ProvidedContext {
    integrationDataDir: string
  }
}

// NuxtHub's build-time migration leaves its libsql connection open in the test worker until the
// worker exits, and Windows cannot delete an open SQLite file. Global teardown runs after the
// workers have exited, so the data directory is removed here instead of in the test file.
export default function setup(project: TestProject) {
  const dataDir = mkdtempSync(join(tmpdir(), 'popn-wiki-api-test-'))
  project.provide('integrationDataDir', dataDir)

  return () => rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
