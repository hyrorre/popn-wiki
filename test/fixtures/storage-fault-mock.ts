import { appendFileSync, existsSync, readFileSync, renameSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import type { Client, InArgs, InStatement } from '@libsql/client'
import { db } from '@nuxthub/db'
import { defineNitroPlugin, useStorage } from 'nitropack/runtime'

// 一時 SQLite の指定した読み取りを一度だけ止め、別のリクエストを確実に先行させる。
export default defineNitroPlugin((nitroApp) => {
  const flag = process.env.NUXT_TEST_API_FAULT_PATH
  if (!flag) return
  nitroApp.hooks.hook('request', (event) => {
    if (!existsSync(flag + '.kv')) return
    const purge = async () => {
      if (existsSync(flag + '.kv')) appendFileSync(flag + '.kv', 'workers\n')
      return { success: true }
    }
    Object.assign(event.context, { cloudflare: { context: { cache: { purge } } } })
  })

  nitroApp.hooks.hookOnce('request', () => {
    const driver = useStorage().getMount('cache:recent:comments:version').driver
    const setItem = driver.setItem!.bind(driver)
    driver.setItem = (key, value, options) => {
      if (key.endsWith('recent:comments:version') && existsSync(flag + '.kv')) {
        appendFileSync(flag + '.kv', 'failed\n')
        throw new Error('Temporary KV write failure')
      }
      return setItem(key, value, options)
    }
  })

  const client = (db as unknown as { $client: Client }).$client
  const execute = client.execute.bind(client)
  client.execute = async (stmt: InStatement, args?: InArgs) => {
    const sql = typeof stmt === 'string' ? stmt : stmt.sql
    if (existsSync(flag + '.kv') && sql.startsWith('select "id", "name", "avatar" from "users"')) {
      throw new Error('Profile read unavailable after commit')
    }
    const result = typeof stmt === 'string' ? await execute(stmt, args) : await execute(stmt)
    const pause = flag + '.pause'
    const pending = flag + '.pending'
    if (existsSync(pause) && sql.toLowerCase().includes(readFileSync(pause, 'utf8'))) {
      renameSync(pause, pending)
      for (let i = 0; i < 500 && existsSync(pending); i++) await delay(20)
      if (existsSync(pending)) throw new Error('Timed out waiting for concurrent test request')
    }
    return result
  }
})
