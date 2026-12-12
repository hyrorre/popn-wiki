import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { IncomingMessage, ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { Socket } from 'node:net'
import { createEvent, useSession } from 'h3'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createClient, type Client } from '@libsql/client'
import { afterAll, beforeAll, describe, expect, inject, test } from 'vitest'
import { fetch, setup } from '@nuxt/test-utils/e2e'
import type { MDCElement, MDCNode } from '@nuxtjs/mdc'
import { ALL_DISCUSSIONS_TAG, HTML_CACHE_TAG, getDiscussionCacheTag, getHtmlPageCacheTag } from '../../shared/cacheTags'
import {
  MARKDOWN_RENDER_VERSION,
  MARKDOWN_TABLE_LAYOUT_VERSION,
  sanitizeUnknownMdcDocument
} from '../../utils/markdown-security'
import { mixedMarkdown } from '../fixtures/markdown-combinations'
import { imageMarkdown } from '../../shared/imageUrl'

type JsonRequestOptions = Omit<RequestInit, 'body'> & {
  body?: unknown
}

type PageResponse = {
  path: string
  title: string
  revision: number
  body: string
  bodyAst: string | null
  message: string | null
  minor: number | null
}

type CommentResponse = {
  id: number
  path: string
  body: string
  bodyAst: string | null
  userId: number
  replyTo: number | null
  profiles: { id: number; name: string; avatar?: string | null } | null
}

const rootDir = fileURLToPath(new URL('../..', import.meta.url))
const testDataDir = inject('integrationDataDir')
const databasePath = join(testDataDir, 'db', 'sqlite.db')
const emailCapturePath = join(testDataDir, 'resend.jsonl')
const resendMockPath = fileURLToPath(new URL('../fixtures/resend-mock.ts', import.meta.url))
const googleMockPath = fileURLToPath(new URL('../fixtures/google-mock.ts', import.meta.url))
const apiFaultMockPath = fileURLToPath(new URL('../fixtures/api-fault-mock.ts', import.meta.url))
const storageFaultMockPath = fileURLToPath(new URL('../fixtures/storage-fault-mock.ts', import.meta.url))
const apiFaultPath = join(testDataDir, 'api-faults.json')
const password = 'test-password'
const legacyBcryptHash = '$2y$04$abcdefghijklmnopqrstuuobFaEJANklW4I6zZpcLRbXjrME4Qa2m'

const users = {
  editor: { id: 101, name: 'Editor', email: 'editor@example.com', role: 'user' },
  other: { id: 102, name: 'Other', email: 'other@example.com', role: 'user' },
  admin: { id: 103, name: 'Admin', email: 'admin@example.com', role: 'admin' },
  unconfirmed: { id: 104, name: 'Pending', email: 'pending@example.com', role: 'user' },
  migration: { id: 105, name: 'Legacy', email: 'legacy@example.com', role: 'user' },
  deletable: { id: 106, name: 'Deletable', email: 'deletable@example.com', role: 'user' }
} as const

let database: Client
const sessions: Partial<Record<keyof typeof users, string>> = {}

async function requestJson<T>(path: string, options: JsonRequestOptions = {}) {
  const headers = new Headers(options.headers)
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json')
  }

  const response = await fetch(path, {
    ...options,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  })
  const payload = (await response.json()) as T

  return { response, payload }
}

function withSession(session: keyof typeof users, headers: HeadersInit = {}) {
  const cookie = sessions[session]
  if (!cookie) {
    throw new Error(`Missing test session: ${session}`)
  }

  return { ...Object.fromEntries(new Headers(headers)), cookie }
}

async function login(session: keyof typeof users, ip: string, loginPassword = password) {
  const user = users[session]
  const { response, payload } = await requestJson<{ id?: number; statusCode?: number }>('/api/auth/signin', {
    method: 'POST',
    headers: { 'cf-connecting-ip': ip },
    body: { email: user.email, password: loginPassword }
  })

  if (response.status !== 200) {
    throw new Error(`Failed to create ${session} session: ${response.status} ${JSON.stringify(payload)}`)
  }

  const setCookie = response.headers.get('set-cookie')
  if (!setCookie) {
    throw new Error(`Signin did not return a session cookie for ${session}`)
  }

  sessions[session] = setCookie.split(';', 1)[0]
  return payload
}

async function uploadImage(filename: string, data: Uint8Array, session?: keyof typeof users, ip = '203.0.113.60') {
  const formData = new FormData()
  const blobBytes = new Uint8Array(data.byteLength)
  blobBytes.set(data)
  formData.append('file', new Blob([blobBytes.buffer]), filename)
  const headers = session ? withSession(session, { 'cf-connecting-ip': ip }) : { 'cf-connecting-ip': ip }
  const response = await fetch('/api/image', { method: 'POST', headers, body: formData })
  const payload = (await response.json()) as { url?: string; filename?: string; message?: string }

  return { response, payload }
}

async function seedUsers() {
  await database.execute('DELETE FROM page_search_fts')
  await database.execute('DELETE FROM comments')
  await database.execute('DELETE FROM pages')
  await database.execute('DELETE FROM tokens')
  await database.execute('DELETE FROM users')

  const now = '2026-08-12T00:00:00.000Z'
  for (const [key, user] of Object.entries(users)) {
    await database.execute({
      sql: `
        INSERT INTO users (id, name, email, password, avatar, created_at, updated_at, confirmed, role)
        VALUES (?, ?, ?, ?, '', ?, ?, ?, ?)
      `,
      args: [user.id, user.name, user.email, legacyBcryptHash, now, now, key === 'unconfirmed' ? 0 : 1, user.role]
    })
  }
}

// 指定した API リクエストを、次に上書きするまで一時的な障害として失敗させる（test/fixtures/api-fault-mock.ts）。
function injectApiFaults(faults: Array<{ pathname: string; query?: Record<string, string>; status: number }>) {
  writeFileSync(apiFaultPath, JSON.stringify(faults))
}

async function interleaveAfterRead<T>(sqlFragment: string, request: () => Promise<T>, concurrent: () => Promise<void>) {
  const pause = apiFaultPath + '.pause'
  const pending = apiFaultPath + '.pending'
  writeFileSync(pause, sqlFragment.toLowerCase())
  const running = request()
  try {
    await expect.poll(() => existsSync(pending), { timeout: 4000 }).toBe(true)
    await concurrent()
  } finally {
    rmSync(pause, { force: true })
    rmSync(pending, { force: true })
    await running
  }
  return running
}

function capturedEmails() {
  if (!existsSync(emailCapturePath)) return []

  return readFileSync(emailCapturePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { url: string; payload: { to: string; subject: string; html: string } })
}

function responseCookie(response: Response, name: string) {
  return response.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith(`${name}=`))
    ?.split(';', 1)[0]
}

// nuxt-auth-utils binds each OAuth callback to the one-time state cookie issued when login starts.
async function startGoogleLogin() {
  const response = await fetch('/api/auth/google', { redirect: 'manual' })
  const state = new URL(response.headers.get('location') ?? '').searchParams.get('state')
  const cookie = responseCookie(response, 'nuxt-auth-state')
  if (!state || !cookie) {
    throw new Error('Google login did not issue an OAuth state')
  }

  return { state, cookie }
}

async function completeGoogleLogin(code: string) {
  const { state, cookie } = await startGoogleLogin()
  return fetch(`/api/auth/google?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, {
    redirect: 'manual',
    headers: { cookie }
  })
}

describe('API characterization', async () => {
  await setup({
    rootDir,
    dev: false,
    build: true,
    browser: false,
    setupTimeout: 120_000,
    nuxtConfig: {
      devtools: { enabled: false },
      fonts: {
        provider: 'local',
        providers: {
          adobe: false,
          bunny: false,
          fontshare: false,
          fontsource: false,
          google: false,
          googleicons: false,
          npm: false
        }
      },
      icon: {
        serverBundle: { collections: ['lucide'] },
        clientBundle: { sizeLimitKb: 0 }
      },
      nitro: {
        preset: 'node-server',
        plugins: [resendMockPath, googleMockPath, storageFaultMockPath],
        // Nitro は handlers のパスを正規化しないため、Windows でも import できるように / 区切りにする。
        handlers: [{ route: '', middleware: true, handler: apiFaultMockPath.replaceAll('\\', '/') }]
      },
      hub: {
        dir: testDataDir,
        blob: { driver: 'fs', dir: join(testDataDir, 'blob') },
        cache: { driver: 'memory' },
        kv: { driver: 'memory' },
        db: {
          dialect: 'sqlite',
          driver: 'libsql',
          connection: { url: `file:${databasePath}` },
          applyMigrationsDuringDev: false,
          applyMigrationsDuringBuild: true
        }
      }
    },
    env: {
      NODE_ENV: 'test',
      NUXT_SESSION_PASSWORD: 'test-session-password-with-at-least-thirty-two-characters',
      NUXT_RESEND_API_KEY: 're_test_api_key',
      NUXT_RESEND_FROM: 'test@example.com',
      NUXT_OAUTH_GOOGLE_CLIENT_ID: 'test-client',
      NUXT_OAUTH_GOOGLE_CLIENT_SECRET: 'test-secret',
      NUXT_TEST_EMAIL_CAPTURE_PATH: emailCapturePath,
      NUXT_TEST_API_FAULT_PATH: apiFaultPath,
      NUXT_CLOUDFLARE_ZONE_ID: '',
      NUXT_CLOUDFLARE_CACHE_PURGE_TOKEN: ''
    }
  })

  beforeAll(async () => {
    database = createClient({ url: `file:${databasePath}` })
    await seedUsers()
    await login('editor', '203.0.113.11')
    await login('other', '203.0.113.12')
    await login('admin', '203.0.113.13')
    await login('deletable', '203.0.113.14')
  })

  afterAll(() => {
    database.close()
  })

  describe.sequential('authentication contracts', () => {
    test('Google login confirms an existing pending account and survives session refresh', async () => {
      const now = new Date().toISOString()
      await database.execute({
        sql: `INSERT INTO users (name, email, password, created_at, updated_at, confirmed)
              VALUES (?, ?, ?, ?, ?, 0)`,
        args: ['Google pending', 'google-pending@example.com', legacyBcryptHash, now, now]
      })
      const response = await completeGoogleLogin('verified')
      expect(response.status).toBe(302)
      expect(response.headers.get('location')).toBe('/')
      const cookie = responseCookie(response, 'nuxt-session')
      expect(cookie).toBeTruthy()
      const refreshed = await requestJson<{ user?: { email: string } }>('/api/_auth/session', {
        headers: { cookie: cookie! }
      })
      expect(refreshed.payload.user?.email).toBe('google-pending@example.com')
      const record = await database.execute("SELECT confirmed FROM users WHERE email = 'google-pending@example.com'")
      expect(record.rows[0]?.confirmed).toBe(1)
    })

    test('Google login discards credentials registered before the address was verified', async () => {
      const email = 'google-preregistered@example.com'
      const now = new Date().toISOString()
      const inserted = await database.execute({
        sql: `INSERT INTO users (name, email, password, created_at, updated_at, confirmed)
              VALUES (?, ?, ?, ?, ?, 0) RETURNING id`,
        args: ['Preregistered', email, legacyBcryptHash, now, now]
      })
      const userId = Number(inserted.rows[0]?.id)
      await database.execute({
        sql: 'INSERT INTO tokens (user_id, token, type, expires_at) VALUES (?, ?, ?, ?), (?, ?, ?, ?)',
        args: [
          userId,
          'preregistered-verify',
          'verification',
          Date.now() + 60_000,
          userId,
          'preregistered-reset',
          'reset',
          Date.now() + 60_000
        ]
      })

      const response = await completeGoogleLogin(`verified:${email}`)
      expect(response.headers.get('location')).toBe('/')
      const cookie = responseCookie(response, 'nuxt-session')
      expect(cookie).toBeTruthy()
      const refreshed = await requestJson<{ user?: { email: string } }>('/api/_auth/session', {
        headers: { cookie: cookie! }
      })
      expect(refreshed.payload.user?.email).toBe(email)

      // The password chosen by whoever registered the address must stop working.
      const signin = await requestJson<{ message: string }>('/api/auth/signin', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.26' },
        body: { email, password }
      })
      expect(signin.response.status).toBe(401)

      const record = await database.execute({
        sql: 'SELECT confirmed, password, auth_version FROM users WHERE id = ?',
        args: [userId]
      })
      expect(record.rows[0]?.confirmed).toBe(1)
      expect(record.rows[0]?.auth_version).toBe(1)
      expect(String(record.rows[0]?.password)).not.toBe(legacyBcryptHash)
      const tokens = await database.execute({
        sql: 'SELECT count(*) AS count FROM tokens WHERE user_id = ?',
        args: [userId]
      })
      expect(tokens.rows[0]?.count).toBe(0)
    })

    test('Google login keeps the credentials of an already confirmed account', async () => {
      const email = 'google-confirmed@example.com'
      const now = new Date().toISOString()
      await database.execute({
        sql: `INSERT INTO users (name, email, password, created_at, updated_at, confirmed)
              VALUES (?, ?, ?, ?, ?, 1)`,
        args: ['Confirmed', email, legacyBcryptHash, now, now]
      })

      const response = await completeGoogleLogin(`verified:${email}`)
      expect(response.headers.get('location')).toBe('/')

      const record = await database.execute({
        sql: 'SELECT password, auth_version FROM users WHERE email = ?',
        args: [email]
      })
      expect(record.rows[0]?.password).toBe(legacyBcryptHash)
      expect(record.rows[0]?.auth_version).toBe(0)

      const signin = await requestJson<{ email?: string }>('/api/auth/signin', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.27' },
        body: { email, password }
      })
      expect(signin.response.status).toBe(200)
      expect(signin.payload.email).toBe(email)
    })

    test('Google login rejects unverified or missing email verification claims', async () => {
      for (const code of ['unverified', 'missing']) {
        const response = await completeGoogleLogin(code)
        expect(response.headers.get('location')).toBe('/signin?error=google_failed')
        expect(responseCookie(response, 'nuxt-session')).toBeUndefined()
      }
      const record = await database.execute("SELECT id FROM users WHERE email = 'google-unverified@example.com'")
      expect(record.rows).toHaveLength(0)
    })

    test('Google login rejects callbacks without the state issued when login started', async () => {
      const email = 'google-forged-state@example.com'
      const code = encodeURIComponent(`verified:${email}`)
      const { state, cookie } = await startGoogleLogin()
      const attempts: Array<{ query: string; cookie?: string }> = [
        { query: `code=${code}` },
        { query: `code=${code}&state=forged`, cookie },
        { query: `code=${code}&state=${encodeURIComponent(state)}` }
      ]

      for (const attempt of attempts) {
        const response = await fetch(`/api/auth/google?${attempt.query}`, {
          redirect: 'manual',
          headers: attempt.cookie ? { cookie: attempt.cookie } : {}
        })
        expect(response.headers.get('location')).toBe('/signin?error=google_failed')
        expect(responseCookie(response, 'nuxt-session')).toBeUndefined()
      }
      const record = await database.execute({ sql: 'SELECT id FROM users WHERE email = ?', args: [email] })
      expect(record.rows).toHaveLength(0)
    })

    test('rejects invalid credentials without disclosing which field was wrong', async () => {
      const { response, payload } = await requestJson<{ message: string }>('/api/auth/signin', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.20' },
        body: { email: users.editor.email, password: 'wrong-password' }
      })

      expect(response.status).toBe(401)
      expect(payload.message).toBe('Invalid email or password')
    })

    test('rejects an unconfirmed account', async () => {
      const { response, payload } = await requestJson<{ message: string }>('/api/auth/signin', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.21' },
        body: { email: users.unconfirmed.email, password }
      })

      expect(response.status).toBe(403)
      expect(payload.message).toBe('Email not verified. Please check your inbox.')
    })

    test('migrates a legacy bcrypt hash after successful signin', async () => {
      await login('migration', '203.0.113.22')

      const result = await database.execute({
        sql: 'SELECT password FROM users WHERE id = ?',
        args: [users.migration.id]
      })

      expect(String(result.rows[0]?.password)).toMatch(/^\$scrypt\$/)
    })

    test('never overwrites a concurrent reset during legacy password migration', async () => {
      const email = 'overlap@example.com'
      const headers = { 'cf-connecting-ip': '203.0.113.143' }
      const now = new Date().toISOString()
      await database.execute({
        sql: `INSERT INTO users (name, email, password, created_at, updated_at, confirmed)
              VALUES ('Overlap', ?, ?, ?, ?, 1)`,
        args: [email, legacyBcryptHash, now, now]
      })
      const signin = (password: string) =>
        requestJson('/api/auth/signin', { method: 'POST', headers, body: { email, password } })
      const concurrentLogin = await interleaveAfterRead(
        'from "users" where',
        () => signin(password),
        async () => {
          expect((await signin(password)).response.status).toBe(200)
        }
      )
      expect(concurrentLogin.response.status).toBe(200)

      await database.execute({ sql: 'UPDATE users SET password = ? WHERE email = ?', args: [legacyBcryptHash, email] })
      await database.execute({
        sql: `INSERT INTO tokens (user_id, token, type, expires_at)
              SELECT id, 'concurrent-reset', 'reset', ? FROM users WHERE email = ?`,
        args: [Date.now() + 60000, email]
      })
      const replacement = 'brand-new-password!'
      const staleLogin = await interleaveAfterRead(
        'from "users" where',
        () => signin(password),
        async () => {
          const reset = await requestJson('/api/auth/reset', {
            method: 'POST',
            headers,
            body: { token: 'concurrent-reset', password: replacement }
          })
          expect(reset.response.status).toBe(200)
        }
      )
      expect(staleLogin.response.status).toBe(401)
      expect(responseCookie(staleLogin.response, 'nuxt-session')).toBeUndefined()
      expect((await signin(password)).response.status).toBe(401)
      expect((await signin(replacement)).response.status).toBe(200)
    })

    test('verification tokens are valid only once even for concurrent requests', async () => {
      await database.execute({
        sql: 'INSERT INTO tokens (user_id, token, type, expires_at) VALUES (?, ?, ?, ?)',
        args: [users.unconfirmed.id, 'verify-once', 'verification', Date.now() + 60_000]
      })

      const results = await Promise.all([
        requestJson<{ message: string }>('/api/auth/verify?token=verify-once'),
        requestJson<{ message: string }>('/api/auth/verify?token=verify-once')
      ])
      const [success] = results.filter(({ response }) => response.status === 200)
      const [rejected] = results.filter(({ response }) => response.status === 400)

      expect(results.map(({ response }) => response.status).sort()).toEqual([200, 400])
      expect(success?.payload.message).toBe('Email verified successfully.')
      expect(rejected?.payload.message).toBe('Invalid or expired token')
    })

    test('a password reset confirms the account and is atomic for concurrent requests', async () => {
      await database.execute({
        sql: 'UPDATE users SET confirmed = 0 WHERE id = ?',
        args: [users.unconfirmed.id]
      })
      await database.execute({
        sql: 'INSERT INTO tokens (user_id, token, type, expires_at) VALUES (?, ?, ?, ?)',
        args: [users.unconfirmed.id, 'reset-once', 'reset', Date.now() + 60_000]
      })

      const results = await Promise.all([
        requestJson<{ message: string }>('/api/auth/reset', {
          method: 'POST',
          headers: { 'cf-connecting-ip': '203.0.113.23' },
          body: { token: 'reset-once', password: 'brand-new-password!' }
        }),
        requestJson<{ message: string }>('/api/auth/reset', {
          method: 'POST',
          headers: { 'cf-connecting-ip': '203.0.113.25' },
          body: { token: 'reset-once', password: 'brand-new-password!' }
        })
      ])
      const userResult = await database.execute({
        sql: 'SELECT confirmed, password, auth_version FROM users WHERE id = ?',
        args: [users.unconfirmed.id]
      })
      const tokenResult = await database.execute({
        sql: 'SELECT count(*) AS count FROM tokens WHERE token = ?',
        args: ['reset-once']
      })

      const [success] = results.filter(({ response }) => response.status === 200)
      const [rejected] = results.filter(({ response }) => response.status === 400)

      expect(results.map(({ response }) => response.status).sort()).toEqual([200, 400])
      expect(success?.payload.message).toBe('Password has been reset successfully.')
      expect(rejected?.payload.message).toBe('Invalid or expired token')
      expect(Number(userResult.rows[0]?.confirmed)).toBe(1)
      expect(Number(userResult.rows[0]?.auth_version)).toBe(1)
      expect(String(userResult.rows[0]?.password)).toMatch(/^\$scrypt\$/)
      expect(Number(tokenResult.rows[0]?.count)).toBe(0)
    })

    test('password reset revokes old and legacy cookies without affecting other users', async () => {
      const email = 'reset-revoke@example.com'
      const now = new Date().toISOString()
      const inserted = await database.execute({
        sql: `INSERT INTO users (name, email, password, created_at, updated_at, confirmed)
              VALUES ('Reset subject', ?, ?, ?, ?, 1) RETURNING id`,
        args: [email, legacyBcryptHash, now, now]
      })
      const userId = Number(inserted.rows[0]?.id)
      const signedIn = await requestJson<Record<string, unknown>>('/api/auth/signin', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.90' },
        body: { email, password }
      })
      expect(signedIn.response.status).toBe(200)
      expect(signedIn.payload.authVersion).toBe(0)
      const oldCookie = signedIn.response.headers.get('set-cookie')!.split(';', 1)[0]!

      // Seal the pre-migration cookie shape using the test session password.
      const request = new IncomingMessage(new Socket())
      request.url = '/'
      const response = new ServerResponse(request)
      const localSession = await useSession(createEvent(request, response), {
        name: 'nuxt-session',
        password: 'test-session-password-with-at-least-thirty-two-characters'
      })
      const legacyUser = { ...signedIn.payload }
      delete legacyUser.authVersion
      await localSession.update({ user: legacyUser })
      const cookieHeader = response.getHeader('set-cookie')!
      const legacyCookie = String(Array.isArray(cookieHeader) ? cookieHeader[0] : cookieHeader).split(';', 1)[0]!
      const beforeReset = await requestJson('/api/profile', { headers: { cookie: legacyCookie } })
      expect(beforeReset.response.status).toBe(200)

      await database.execute({
        sql: 'INSERT INTO tokens (user_id, token, type, expires_at) VALUES (?, ?, ?, ?)',
        args: [userId, 'revoke-old-sessions', 'reset', Date.now() + 60_000]
      })
      const reset = await requestJson('/api/auth/reset', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.91' },
        body: { token: 'revoke-old-sessions', password: 'fresh-security-password!' }
      })
      expect(reset.response.status).toBe(200)
      // A profile change must not upgrade an invalid session to the current version.
      await database.execute({ sql: "UPDATE users SET name = 'Changed subject' WHERE id = ?", args: [userId] })
      for (const cookie of [oldCookie, legacyCookie]) {
        const stale = await requestJson('/api/profile', { headers: { cookie } })
        expect(stale.response.status).toBe(401)
        const session = await requestJson<{ user?: unknown }>('/api/_auth/session', { headers: { cookie } })
        expect(session.payload.user).toBeUndefined()
      }
      const unrelated = await requestJson('/api/profile', { headers: withSession('editor') })
      expect(unrelated.response.status).toBe(200)
      const newLogin = await requestJson<{ authVersion: number }>('/api/auth/signin', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.92' },
        body: { email, password: 'fresh-security-password!' }
      })
      expect(newLogin.response.status).toBe(200)
      expect(newLogin.payload.authVersion).toBe(1)
      const fresh = await requestJson('/api/profile', {
        headers: { cookie: newLogin.response.headers.get('set-cookie')!.split(';', 1)[0]! }
      })
      expect(fresh.response.status).toBe(200)
    })

    test('rate limits repeated signin attempts per client IP', async () => {
      let lastStatus = 0
      for (let index = 0; index < 11; index += 1) {
        const { response } = await requestJson('/api/auth/signin', {
          method: 'POST',
          headers: { 'cf-connecting-ip': '203.0.113.99' },
          body: { email: 'nobody@example.com', password: 'wrong-password' }
        })
        lastStatus = response.status
      }

      expect(lastStatus).toBe(429)
    })

    test('keeps a fixed deadline across simultaneous attempts and starts a fresh window after expiry', async () => {
      const ip = '203.0.113.146'
      const key = createHash('sha256')
        .update('auth:signin:' + ip)
        .digest('hex')
      const attempt = () =>
        requestJson('/api/auth/signin', {
          method: 'POST',
          headers: { 'cf-connecting-ip': ip },
          body: { email: 'nobody@example.com', password: 'wrong-password' }
        })
      const counter = async () =>
        (
          await database.execute({
            sql: 'SELECT count, expires_at FROM rate_limits WHERE key = ?',
            args: [key]
          })
        ).rows[0]
      const setDeadline = (deadline: number) =>
        database.execute({ sql: 'UPDATE rate_limits SET expires_at = ? WHERE key = ?', args: [deadline, key] })
      expect((await attempt()).response.status).toBe(401)
      const deadline = Date.now() + 10000
      await setDeadline(deadline)
      const attempts = await Promise.all(Array.from({ length: 10 }, attempt))
      expect(attempts.filter(({ response }) => response.status === 401)).toHaveLength(9)
      expect(attempts.filter(({ response }) => response.status === 429)).toHaveLength(1)
      expect(await counter()).toEqual({ count: 10, expires_at: deadline })
      await setDeadline(Date.now())
      const next = await attempt()
      expect(next.response.status).toBe(401)
      expect(next.response.headers.get('x-ratelimit-remaining')).toBe('9')
      expect((await counter())?.count).toBe(1)
      expect(Number((await counter())?.expires_at)).toBeGreaterThan(deadline)
    })

    test('signout clears the client session cookie', async () => {
      const signedOut = await requestJson<{ message: string }>('/api/auth/signout', {
        method: 'POST',
        headers: withSession('migration')
      })
      const setCookie = signedOut.response.headers.get('set-cookie')
      const clearedCookie = setCookie?.split(';', 1)[0]

      expect(signedOut.response.status).toBe(200)
      expect(signedOut.payload).toEqual({ message: 'Signed out' })
      expect(clearedCookie).toBeTruthy()

      const profile = await requestJson('/api/profile', {
        headers: { cookie: clearedCookie ?? '' }
      })
      expect(profile.response.status).toBe(401)
    })

    test('rejects an existing session when the account is no longer confirmed', async () => {
      const staleCookie = sessions.editor
      if (!staleCookie) {
        throw new Error('Missing editor session')
      }

      await database.execute({
        sql: 'UPDATE users SET confirmed = 0 WHERE id = ?',
        args: [users.editor.id]
      })

      try {
        const profile = await requestJson('/api/profile', {
          headers: { cookie: staleCookie }
        })
        const session = await requestJson<Record<string, unknown>>('/api/_auth/session', {
          headers: { cookie: staleCookie }
        })

        expect(profile.response.status).toBe(401)
        expect(profile.response.headers.get('set-cookie')).toBeTruthy()
        expect(session.response.status).toBe(200)
        expect(session.payload).not.toHaveProperty('user')
        expect(session.response.headers.get('set-cookie')).toBeTruthy()
      } finally {
        await database.execute({
          sql: 'UPDATE users SET confirmed = 1 WHERE id = ?',
          args: [users.editor.id]
        })
      }
    })

    test('uses the current database role instead of stale administrator claims', async () => {
      const staleCookie = sessions.admin
      if (!staleCookie) {
        throw new Error('Missing admin session')
      }

      await database.execute({
        sql: "UPDATE users SET role = 'user' WHERE id = ?",
        args: [users.admin.id]
      })

      try {
        const adminRequest = await requestJson('/api/admin/backfill-comment-ast', {
          method: 'POST',
          headers: { cookie: staleCookie },
          body: { limit: 1 }
        })
        const session = await requestJson<{ user?: { role?: string } }>('/api/_auth/session', {
          headers: { cookie: staleCookie }
        })

        expect(adminRequest.response.status).toBe(403)
        expect(adminRequest.response.headers.get('set-cookie')).toBeTruthy()
        expect(session.response.status).toBe(200)
        expect(session.payload.user?.role).toBe('user')
        expect(session.response.headers.get('set-cookie')).toBeTruthy()
      } finally {
        await database.execute({
          sql: "UPDATE users SET role = 'admin' WHERE id = ?",
          args: [users.admin.id]
        })
        await login('admin', '203.0.113.24')
      }
    })
  })

  describe.sequential('registration and email delivery contracts', () => {
    const signupEmail = 'new-account@example.com'

    test('signup creates an unconfirmed account and sends a verification link without a session', async () => {
      const beforeEmails = capturedEmails().length
      const signup = await requestJson<{ message: string }>('/api/auth/signup', {
        method: 'POST',
        headers: {
          'cf-connecting-ip': '203.0.113.50',
          'x-forwarded-host': 'attacker.example',
          'x-forwarded-proto': 'http'
        },
        body: { name: 'New Account', email: signupEmail, password: 'safe-passphrase!' }
      })
      const user = await database.execute({
        sql: 'SELECT id, confirmed, password FROM users WHERE email = ?',
        args: [signupEmail]
      })
      const tokens = await database.execute({
        sql: 'SELECT token, type FROM tokens WHERE user_id = ?',
        args: [Number(user.rows[0]?.id)]
      })
      const emails = capturedEmails()

      expect(signup.response.status).toBe(200)
      expect(signup.response.headers.get('set-cookie')).toBeNull()
      expect(user.rows[0]).toMatchObject({ confirmed: 0 })
      expect(String(user.rows[0]?.password)).toMatch(/^\$scrypt\$/)
      expect(tokens.rows).toHaveLength(1)
      expect(tokens.rows[0]?.type).toBe('verification')
      expect(emails).toHaveLength(beforeEmails + 1)
      expect(emails.at(-1)?.payload).toMatchObject({
        to: signupEmail,
        subject: expect.stringContaining('メールアドレスの確認')
      })
      expect(emails.at(-1)?.payload.html).toContain(`https://popn.wiki/verify?token=${String(tokens.rows[0]?.token)}`)
      expect(emails.at(-1)?.payload.html).not.toContain('attacker.example')
    })

    test('duplicate signup does not create another token or send another email', async () => {
      const beforeEmails = capturedEmails().length
      const beforeTokens = await database.execute({
        sql: 'SELECT count(*) AS count FROM tokens JOIN users ON tokens.user_id = users.id WHERE users.email = ?',
        args: [signupEmail]
      })
      const duplicate = await requestJson<{ message: string }>('/api/auth/signup', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.50' },
        body: { name: 'Duplicate', email: signupEmail, password: 'another-passphrase!' }
      })
      const afterTokens = await database.execute({
        sql: 'SELECT count(*) AS count FROM tokens JOIN users ON tokens.user_id = users.id WHERE users.email = ?',
        args: [signupEmail]
      })

      expect(duplicate.response.status).toBe(400)
      expect(duplicate.payload.message).toBe('User already exists')
      expect(Number(afterTokens.rows[0]?.count)).toBe(Number(beforeTokens.rows[0]?.count))
      expect(capturedEmails()).toHaveLength(beforeEmails)
    })

    test('resending verification replaces the old token', async () => {
      await database.execute({
        sql: 'UPDATE users SET confirmed = 0 WHERE id = ?',
        args: [users.unconfirmed.id]
      })
      await database.execute({
        sql: 'DELETE FROM tokens WHERE user_id = ? AND type = ?',
        args: [users.unconfirmed.id, 'verification']
      })
      await database.execute({
        sql: 'INSERT INTO tokens (user_id, token, type, expires_at) VALUES (?, ?, ?, ?)',
        args: [users.unconfirmed.id, 'superseded-verification', 'verification', Date.now() + 60_000]
      })
      const beforeEmails = capturedEmails().length

      const resent = await requestJson<{ message: string }>('/api/auth/resend-verification', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.51' },
        body: { email: users.unconfirmed.email }
      })
      const tokens = await database.execute({
        sql: 'SELECT token FROM tokens WHERE user_id = ? AND type = ?',
        args: [users.unconfirmed.id, 'verification']
      })
      const oldToken = await requestJson<{ message: string }>('/api/auth/verify?token=superseded-verification')

      expect(resent.response.status).toBe(200)
      expect(tokens.rows).toHaveLength(1)
      expect(tokens.rows[0]?.token).not.toBe('superseded-verification')
      expect(oldToken.response.status).toBe(400)
      expect(capturedEmails()).toHaveLength(beforeEmails + 1)
    })

    test('forgot password has the same response for existing and unknown emails', async () => {
      const beforeEmails = capturedEmails().length
      const existing = await requestJson<{ message: string }>('/api/auth/forgot', {
        method: 'POST',
        headers: {
          'cf-connecting-ip': '203.0.113.52',
          'x-forwarded-host': 'attacker.example',
          'x-forwarded-proto': 'http'
        },
        body: { email: ` ${users.other.email.toUpperCase()} ` }
      })
      const unknown = await requestJson<{ message: string }>('/api/auth/forgot', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.53' },
        body: { email: 'unknown-account@example.com' }
      })
      const resetTokens = await database.execute({
        sql: 'SELECT token FROM tokens WHERE user_id = ? AND type = ?',
        args: [users.other.id, 'reset']
      })
      const emails = capturedEmails()

      expect(existing.response.status).toBe(200)
      expect(unknown.response.status).toBe(200)
      expect(existing.payload).toEqual(unknown.payload)
      expect(resetTokens.rows).toHaveLength(1)
      expect(emails).toHaveLength(beforeEmails + 1)
      expect(emails.at(-1)?.payload.to).toBe(users.other.email)
      expect(emails.at(-1)?.payload.html).toContain(
        `https://popn.wiki/reset?token=${String(resetTokens.rows[0]?.token)}`
      )
      expect(emails.at(-1)?.payload.html).not.toContain('attacker.example')
    })

    test('forgot password rejects malformed email payloads before lookup', async () => {
      const beforeEmails = capturedEmails().length
      const malformed = await requestJson<{ message: string }>('/api/auth/forgot', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.58' },
        body: { email: 'not-an-email' }
      })

      expect(malformed.response.status).toBe(400)
      expect(malformed.payload.message).toBe('Invalid payload.')
      expect(capturedEmails()).toHaveLength(beforeEmails)
    })

    test('expired verification and reset tokens are rejected', async () => {
      await database.execute({
        sql: 'INSERT INTO tokens (user_id, token, type, expires_at) VALUES (?, ?, ?, ?)',
        args: [users.editor.id, 'expired-verification', 'verification', Date.now() - 1]
      })
      await database.execute({
        sql: 'INSERT INTO tokens (user_id, token, type, expires_at) VALUES (?, ?, ?, ?)',
        args: [users.editor.id, 'expired-reset', 'reset', Date.now() - 1]
      })

      const verification = await requestJson<{ message: string }>('/api/auth/verify?token=expired-verification')
      const reset = await requestJson<{ message: string }>('/api/auth/reset', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.54' },
        body: { token: 'expired-reset', password: 'expired-token-pass!' }
      })

      expect(verification.response.status).toBe(400)
      expect(verification.payload.message).toBe('Invalid or expired token')
      expect(reset.response.status).toBe(400)
      expect(reset.payload.message).toBe('Invalid or expired token')
    })

    test('signup reports delivery failure while preserving an account that can retry verification', async () => {
      const failureEmail = 'delivery-failure@example.com'
      const failed = await requestJson<{ message: string }>('/api/auth/signup', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.55' },
        body: { name: 'Delivery Failure', email: failureEmail, password: 'retry-later-pass!' }
      })
      const stored = await database.execute({
        sql: `
          SELECT users.confirmed, count(tokens.id) AS tokens
          FROM users
          LEFT JOIN tokens ON tokens.user_id = users.id
          WHERE users.email = ?
          GROUP BY users.id
        `,
        args: [failureEmail]
      })

      expect(failed.response.status).toBe(502)
      expect(failed.payload.message).toBe('Failed to send verification email.')
      expect(stored.rows[0]).toMatchObject({ confirmed: 0, tokens: 1 })
    })
  })

  describe.sequential('profile privacy and update contracts', () => {
    test('forwards the session in the initial profile HTML and hides account controls for guests', async () => {
      const signedIn = await fetch('/profile', { headers: withSession('editor') })
      const html = (await signedIn.text()).split('<script type="application/json"')[0]!
      expect(signedIn.status).toBe(200)
      expect(html).toContain('ユーザー名')
      expect(html).toContain('value="Editor"')
      expect(html).not.toContain('Unauthorized')
      const guest = await (await fetch('/profile')).text()
      expect(guest).toContain('ログインが必要です')
      expect(guest).not.toContain('アカウントを削除')
      expect(guest).not.toContain(users.editor.email)
    })

    test('requires authentication to read or update a profile', async () => {
      const read = await requestJson('/api/profile')
      const update = await requestJson('/api/profile', {
        method: 'POST',
        body: { name: 'Anonymous', avatar: null }
      })

      expect(read.response.status).toBe(401)
      expect(update.response.status).toBe(401)
    })

    test('returns only public account fields after an update', async () => {
      const avatar = 'https://example.com/avatar.png'
      const updated = await requestJson<Record<string, unknown>>('/api/profile', {
        method: 'POST',
        headers: withSession('migration'),
        body: { name: 'Legacy Updated', avatar }
      })

      expect(updated.response.status).toBe(200)
      expect(updated.payload).toEqual({
        id: users.migration.id,
        name: 'Legacy Updated',
        email: users.migration.email,
        avatar
      })
      expect(updated.payload).not.toHaveProperty('password')
      expect(updated.payload).not.toHaveProperty('confirmed')
      expect(updated.payload).not.toHaveProperty('role')

      const setCookie = updated.response.headers.get('set-cookie')
      expect(setCookie).toBeTruthy()
      const refreshedCookie = setCookie?.split(';', 1)[0]
      const session = await requestJson<{ user?: { name?: string; avatar?: string | null } }>('/api/_auth/session', {
        headers: { cookie: refreshedCookie ?? '' }
      })
      expect(session.payload.user).toMatchObject({ name: 'Legacy Updated', avatar })
    })

    test('reads the updated avatar from the database instead of the stale session', async () => {
      const profile = await requestJson<Record<string, unknown>>('/api/profile', {
        headers: withSession('migration')
      })

      expect(profile.payload).toEqual({
        id: users.migration.id,
        name: 'Legacy Updated',
        email: users.migration.email,
        avatar: 'https://example.com/avatar.png'
      })
      expect(profile.payload).not.toHaveProperty('password')
    })

    test('rejects invalid profile payloads without changing stored data', async () => {
      const invalid = await requestJson('/api/profile', {
        method: 'POST',
        headers: withSession('migration'),
        body: { name: '', avatar: null }
      })
      const stored = await database.execute({
        sql: 'SELECT name, avatar FROM users WHERE id = ?',
        args: [users.migration.id]
      })

      expect(invalid.response.status).toBe(400)
      expect(stored.rows[0]).toMatchObject({
        name: 'Legacy Updated',
        avatar: 'https://example.com/avatar.png'
      })
    })

    test('clears a removed avatar from the session instead of keeping the previous value', async () => {
      const updated = await requestJson<{ avatar?: string | null }>('/api/profile', {
        method: 'POST',
        headers: withSession('migration'),
        body: { name: 'Legacy Updated', avatar: null }
      })
      expect(updated.response.status).toBe(200)
      expect(updated.payload.avatar).toBeNull()
      const cookie = updated.response.headers.get('set-cookie')?.split(';', 1)[0]
      expect(cookie).toBeTruthy()

      // A session that already matches the database must not be rewritten on every request.
      const profile = await requestJson<{ avatar?: string | null }>('/api/profile', { headers: { cookie: cookie! } })
      expect(profile.response.status).toBe(200)
      expect(profile.payload.avatar).toBeNull()
      expect(profile.response.headers.get('set-cookie')).toBeNull()

      const session = await requestJson<{ user?: { avatar?: string | null } }>('/api/_auth/session', {
        headers: { cookie: cookie! }
      })
      expect(session.payload.user?.avatar).toBeNull()
      expect(session.response.headers.get('set-cookie')).toBeNull()
    })
  })

  describe.sequential('account deletion contracts', () => {
    const path = 'characterization/deleted-account'

    test('requires authentication without changing any account', async () => {
      const before = await database.execute('SELECT count(*) AS count FROM users')
      const deleted = await requestJson('/api/user/delete', { method: 'POST' })
      const after = await database.execute('SELECT count(*) AS count FROM users')

      expect(deleted.response.status).toBe(401)
      expect(Number(after.rows[0]?.count)).toBe(Number(before.rows[0]?.count))
    })

    test('removes only the account and its tokens while preserving authored content', async () => {
      const staleCookie = sessions.deletable
      if (!staleCookie) {
        throw new Error('Missing deletable session')
      }

      await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('deletable'),
        body: { path, body: '# Deleted account page', baseRevision: 0 }
      })
      const comment = await requestJson<CommentResponse>('/api/comment', {
        method: 'POST',
        headers: withSession('deletable', { 'cf-connecting-ip': '203.0.113.45' }),
        body: { path, body: 'comment by a deleted account' }
      })
      await database.execute({
        sql: 'INSERT INTO tokens (user_id, token, type, expires_at) VALUES (?, ?, ?, ?)',
        args: [users.deletable.id, 'deletable-token', 'reset', Date.now() + 60_000]
      })

      const commentListUrl = `/api/comment?path=${encodeURIComponent(path)}&page=1&limit=11`
      const recentUrl = '/api/comment/recent?limit=17&page=1'
      const primedList = await requestJson<{ comments: CommentResponse[]; total: number }>(commentListUrl)
      const primedRecent = await requestJson<{
        data: Array<{ path: string; commenter: string }>
        total: number
      }>(recentUrl)
      const deleted = await requestJson<{ message: string }>('/api/user/delete', {
        method: 'POST',
        headers: withSession('deletable')
      })
      const afterList = await requestJson<{ comments: CommentResponse[]; total: number }>(commentListUrl)
      const afterRecent = await requestJson<{
        data: Array<{ path: string; commenter: string }>
        total: number
      }>(recentUrl)

      const stored = await database.execute({
        sql: `
          SELECT
            (SELECT count(*) FROM users WHERE id = ?) AS users,
            (SELECT count(*) FROM users WHERE id = ?) AS other_users,
            (SELECT count(*) FROM tokens WHERE user_id = ?) AS tokens,
            (SELECT count(*) FROM pages WHERE path = ?) AS pages,
            (SELECT count(*) FROM comments WHERE id = ?) AS comments
        `,
        args: [users.deletable.id, users.other.id, users.deletable.id, path, comment.payload.id]
      })

      expect(primedList.payload.comments[0]?.profiles).toMatchObject({ name: users.deletable.name })
      expect(primedRecent.payload.data).toContainEqual(
        expect.objectContaining({ path, commenter: users.deletable.name })
      )
      expect(deleted.response.status).toBe(200)
      expect(deleted.payload).toEqual({ message: 'User deleted.' })
      expect(stored.rows[0]).toMatchObject({ users: 0, other_users: 1, tokens: 0, pages: 1, comments: 1 })
      expect(afterList.payload.comments[0]).toMatchObject({ id: comment.payload.id, profiles: null })
      expect(afterRecent.payload.data).toContainEqual(expect.objectContaining({ path, commenter: '匿名' }))

      const setCookie = deleted.response.headers.get('set-cookie')
      expect(setCookie).toBeTruthy()
      const clearedCookie = setCookie?.split(';', 1)[0]
      if (!clearedCookie) {
        throw new Error('Account deletion did not clear the session cookie')
      }
      const afterClearedSession = await requestJson('/api/profile', {
        headers: { cookie: clearedCookie }
      })
      expect(afterClearedSession.response.status).toBe(401)

      const staleProfile = await requestJson('/api/profile', {
        headers: { cookie: staleCookie }
      })
      const staleSession = await requestJson<Record<string, unknown>>('/api/_auth/session', {
        headers: { cookie: staleCookie }
      })
      expect(staleProfile.response.status).toBe(401)
      expect(staleProfile.response.headers.get('set-cookie')).toBeTruthy()
      expect(staleSession.response.status).toBe(200)
      expect(staleSession.payload).not.toHaveProperty('user')
      expect(staleSession.response.headers.get('set-cookie')).toBeTruthy()
    })
  })

  describe.sequential('image API contracts', () => {
    const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
    const gifBytes = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00])

    test('requires authentication for multipart uploads', async () => {
      const uploaded = await uploadImage('anonymous.png', pngBytes)

      expect(uploaded.response.status).toBe(401)
      expect(uploaded.payload.message).toBe('Unauthorized.')
    })

    test('uploads a valid image with its original filename', async () => {
      const uploaded = await uploadImage('integration.png', pngBytes, 'editor', '203.0.113.61')

      expect(uploaded.response.status).toBe(200)
      expect(uploaded.payload).toEqual({ url: 'integration.png', filename: 'integration.png' })
    })

    test('rejects mismatched content, oversized files, and duplicate names', async () => {
      const mismatch = await uploadImage('mismatch.jpg', pngBytes, 'editor', '203.0.113.62')
      const oversized = await uploadImage(
        'oversized.png',
        new Uint8Array(5 * 1024 * 1024 + 1),
        'editor',
        '203.0.113.63'
      )
      const duplicate = await uploadImage('integration.png', pngBytes, 'editor', '203.0.113.64')

      expect(mismatch.response.status).toBe(400)
      expect(mismatch.payload.message).toBe('拡張子とファイル内容が一致しません。')
      expect(oversized.response.status).toBe(400)
      expect(oversized.payload.message).toBe('ファイルサイズは5MB以下にしてください。')
      expect(duplicate.response.status).toBe(409)
      expect(duplicate.payload.message).toContain('同名のファイルが既に存在します')
    })

    test('serves encoded filenames using the canonical name and rejects aliases', async () => {
      const uploaded = await uploadImage('encoded%20chart.png', pngBytes, 'editor', '203.0.113.80')
      expect(uploaded.response.status).toBe(200)
      expect(uploaded.payload.url).toBe('encoded chart.png')
      const served = await fetch(`/api/image/${encodeURIComponent(uploaded.payload.url!)}`)
      expect(served.status).toBe(200)
      expect(new Uint8Array(await served.arrayBuffer())).toEqual(pngBytes)
      const duplicate = await uploadImage('encoded chart.png', pngBytes, 'editor', '203.0.113.81')
      expect(duplicate.response.status).toBe(409)
    })

    test('allows only one of two concurrent uploads with the same filename', async () => {
      const results = await Promise.all([
        uploadImage('concurrent.png', pngBytes, 'editor', '203.0.113.66'),
        uploadImage('concurrent.png', pngBytes, 'other', '203.0.113.67')
      ])

      expect(results.map(({ response }) => response.status).sort()).toEqual([200, 409])
      expect(results.find(({ response }) => response.status === 409)?.payload.message).toContain(
        '同名のファイルが既に存在します'
      )
    })

    test('lists images with cursor pagination and public URLs', async () => {
      const second = await uploadImage('second.gif', gifBytes, 'other', '203.0.113.65')
      expect(second.response.status).toBe(200)

      const firstPage = await requestJson<{
        images: Array<{ name: string; url: string; created_at: string }>
        cursor?: string
        hasMore: boolean
      }>('/api/image?limit=2')
      const secondPage = await requestJson<{
        images: Array<{ name: string; url: string; created_at: string }>
        hasMore: boolean
      }>(`/api/image?limit=2&cursor=${encodeURIComponent(firstPage.payload.cursor ?? '')}`)
      const images = [...firstPage.payload.images, ...secondPage.payload.images]

      expect(firstPage.response.status).toBe(200)
      expect(firstPage.payload.hasMore).toBe(true)
      expect(firstPage.payload.cursor).toBeTruthy()
      expect(images).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'integration.png', url: '/api/image/integration.png' }),
          expect.objectContaining({ name: 'second.gif', url: '/api/image/second.gif' })
        ])
      )
    })

    test('resolves uploaded image Markdown on a nested page using the same URL as the image list', async () => {
      const filename = '譜面 [a] (試) #1.png'
      const uploaded = await uploadImage(filename, pngBytes, 'editor', '203.0.113.145')
      expect(uploaded.response.status).toBe(200)
      const markdown = imageMarkdown(
        { filename: uploaded.payload.filename!, url: uploaded.payload.url! },
        '/api/image/'
      )
      const path = 'characterization/nested/upload'
      const saved = await requestJson('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path, body: markdown, baseRevision: 0 }
      })
      expect(saved.response.status).toBe(200)
      const html = await (await fetch('/' + path)).text()
      const src = html.match(/<img[^>]+src="([^"]*%231\.png)"/)?.[1]
      expect(src).toMatch(/^\/api\/image\//)
      expect(decodeURIComponent(src!)).toBe('/api/image/' + filename)
      const list = await requestJson<{ images: { name: string; url: string }[] }>('/api/image')
      expect(list.payload.images.find((item) => item.name === filename)?.url).toBe(src)
      const served = await fetch(src!)
      expect(served.headers.get('content-type')).toContain('image/png')
      expect(new Uint8Array(await served.arrayBuffer())).toEqual(pngBytes)
    })

    test('resolves an encoded leading question mark as an image name instead of returning the list', async () => {
      expect((await fetch('/api/image/%3Fmissing.png')).status).toBe(404)
      expect((await fetch('/api/image?cursor=')).status).toBe(200)
    })

    test('redirects supported legacy image URLs while preserving filenames and queries', async () => {
      for (const prefix of ['/score/start/', '/_media/score/start/']) {
        for (const filename of [
          'integration.png',
          'second.gif',
          'photo.jpg',
          'photo.jpeg',
          'photo.webp',
          '日本語.GIF'
        ]) {
          const encodedFilename = encodeURIComponent(filename)
          const response = await fetch(`${prefix}${encodedFilename}?download=1`, { redirect: 'manual' })

          expect(response.status).toBe(301)
          expect(response.headers.get('location')).toBe(`/api/image/${encodedFilename}?download=1`)
        }
      }
    })

    test('does not redirect unrelated paths or unsupported legacy image extensions', async () => {
      for (const path of [
        '/score/second.gif',
        '/score/start/file.svg',
        '/_media/score/start/file.txt',
        '/score/start/second.gif/'
      ]) {
        const response = await fetch(path, { redirect: 'manual' })

        expect(response.headers.get('location')).toBeNull()
        expect(response.status).not.toBe(301)
      }
    })

    test('serves GIF bytes unchanged through both legacy image URLs', async () => {
      for (const path of ['/api/image/second.gif', '/score/start/second.gif', '/_media/score/start/second.gif']) {
        const response = await fetch(path)

        expect(response.status).toBe(200)
        expect(response.headers.get('content-type')).toBe('image/gif')
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(gifBytes)
      }
    })

    test('serves image bytes with content type and immutable browser caching', async () => {
      const response = await fetch('/api/image/integration.png')
      const bytes = new Uint8Array(await response.arrayBuffer())

      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('image/png')
      expect(response.headers.get('cache-control')).toBe('public, max-age=2592000, immutable')
      expect(response.headers.get('cloudflare-cdn-cache-control')).toBe('public, max-age=2592000, immutable')
      expect(bytes).toEqual(pngBytes)
    })
  })

  describe.sequential('admin API contracts', () => {
    const endpoints: Array<{ path: string; options?: JsonRequestOptions }> = [
      { path: '/api/admin/backfill-comment-ast', options: { method: 'POST', body: {} } },
      { path: '/api/admin/rebuild-page-search-fts', options: { method: 'POST', body: {} } },
      { path: '/api/admin/broken-links' }
    ]

    test('requires an administrator for every admin endpoint', async () => {
      for (const endpoint of endpoints) {
        const anonymous = await requestJson(endpoint.path, endpoint.options)
        const ordinaryUser = await requestJson(endpoint.path, {
          ...endpoint.options,
          headers: withSession('editor')
        })

        expect(anonymous.response.status).toBe(401)
        expect(ordinaryUser.response.status).toBe(403)
      }
    })

    test('backfills missing comment ASTs once and is idempotent', async () => {
      const path = 'characterization/admin-backfill'
      const now = new Date().toISOString()
      await database.execute({
        sql: `
          INSERT INTO comments (path, body, body_ast, reply_to, user_id, created_at, updated_at, deleted_at)
          VALUES (?, ?, NULL, NULL, ?, ?, ?, NULL)
        `,
        args: [path, '**backfill me**', users.editor.id, now, now]
      })

      const first = await requestJson<{
        scanned: number
        updated: number
        failed: unknown[]
        touchedPaths: string[]
      }>('/api/admin/backfill-comment-ast', {
        method: 'POST',
        headers: withSession('admin'),
        body: { limit: 9999, path: ` /${path} ` }
      })
      const second = await requestJson<{ scanned: number; updated: number }>('/api/admin/backfill-comment-ast', {
        method: 'POST',
        headers: withSession('admin'),
        body: { limit: 9999, path }
      })
      const stored = await database.execute({
        sql: 'SELECT body_ast FROM comments WHERE path = ?',
        args: [path]
      })

      expect(first.response.status).toBe(200)
      expect(first.payload).toEqual({ scanned: 1, updated: 1, failed: [], touchedPaths: [path] })
      expect(second.payload).toMatchObject({ scanned: 0, updated: 0 })
      expect(JSON.parse(String(stored.rows[0]?.body_ast))).toHaveProperty('body')
    })

    test('keeps concurrent backfills for different paths independent', async () => {
      const now = new Date().toISOString()
      const firstPath = 'characterization/first-backfill'
      const otherPath = 'characterization/other-backfill'
      for (const path of [firstPath, otherPath]) {
        await database.execute({
          sql: 'INSERT INTO comments (path, body, user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
          args: [path, 'Update this AST', users.editor.id, now, now]
        })
      }
      const run = (path: string) =>
        requestJson('/api/admin/backfill-comment-ast', {
          method: 'POST',
          headers: withSession('admin'),
          body: { path }
        })
      const first = await interleaveAfterRead(
        'json_valid(',
        () => run(firstPath),
        async () => {
          const other = await run(otherPath)
          expect(other.payload).toMatchObject({ updated: 1, touchedPaths: [otherPath] })
        }
      )
      expect(first.payload).toMatchObject({ updated: 1, touchedPaths: [firstPath] })
    })

    test('skips comments edited or deleted while their ASTs are being backfilled', async () => {
      const path = 'characterization/admin-backfill-race'
      const now = new Date().toISOString()
      const rows = await database.execute({
        sql: `INSERT INTO comments (path, body, user_id, created_at, updated_at)
              VALUES (?, 'Original', ?, ?, ?), (?, 'Deleted', ?, ?, ?) RETURNING id`,
        args: [path, users.editor.id, now, now, path, users.editor.id, now, now]
      })
      const [editId, deleteId] = rows.rows.map((row) => Number(row.id))
      const headers = withSession('editor', { 'cf-connecting-ip': '203.0.113.141' })
      const task = await interleaveAfterRead(
        'json_valid(',
        () =>
          requestJson('/api/admin/backfill-comment-ast', {
            method: 'POST',
            headers: withSession('admin'),
            body: { path }
          }),
        async () => {
          const edit = await requestJson('/api/comment', {
            method: 'PUT',
            headers,
            body: { id: editId, body: 'NewText' }
          })
          expect(edit.response.status).toBe(200)
          expect(
            (await requestJson('/api/comment?id=' + deleteId, { method: 'DELETE', headers })).response.status
          ).toBe(200)
        }
      )
      expect(task.payload).toEqual({ scanned: 2, updated: 0, failed: [], touchedPaths: [] })
      const stored = await database.execute({ sql: 'SELECT * FROM comments WHERE path = ? ORDER BY id', args: [path] })
      expect(stored.rows[0]?.body).toBe('NewText')
      expect(stored.rows[0]?.body_ast).toContain('NewText')
      expect(stored.rows[1]?.deleted_at).toBeTruthy()
      expect(stored.rows[1]?.body_ast).toBeNull()
    })

    test('backfills outdated comment ASTs and keeps current or newer ones', async () => {
      const path = 'characterization/admin-backfill-outdated'
      const now = new Date().toISOString()
      const emptyRoot = { body: { type: 'root', children: [] }, data: {} }
      const currentAst = JSON.stringify({
        ...emptyRoot,
        renderVersion: MARKDOWN_RENDER_VERSION,
        tableLayoutVersion: MARKDOWN_TABLE_LAYOUT_VERSION
      })
      const newerAst = JSON.stringify({
        ...emptyRoot,
        renderVersion: MARKDOWN_RENDER_VERSION + 1,
        tableLayoutVersion: MARKDOWN_TABLE_LAYOUT_VERSION
      })
      const rows = [
        { body: '**legacy**', bodyAst: JSON.stringify(emptyRoot) },
        { body: '**malformed**', bodyAst: '{' },
        { body: '**current**', bodyAst: currentAst },
        { body: '**newer**', bodyAst: newerAst }
      ]
      for (const row of rows) {
        await database.execute({
          sql: `
            INSERT INTO comments (path, body, body_ast, reply_to, user_id, created_at, updated_at, deleted_at)
            VALUES (?, ?, ?, NULL, ?, ?, ?, NULL)
          `,
          args: [path, row.body, row.bodyAst, users.editor.id, now, now]
        })
      }

      const first = await requestJson<{ scanned: number; updated: number; failed: unknown[] }>(
        '/api/admin/backfill-comment-ast',
        { method: 'POST', headers: withSession('admin'), body: { limit: 9999, path } }
      )
      const second = await requestJson<{ scanned: number; updated: number }>('/api/admin/backfill-comment-ast', {
        method: 'POST',
        headers: withSession('admin'),
        body: { limit: 9999, path }
      })
      const stored = await database.execute({
        sql: 'SELECT body, body_ast FROM comments WHERE path = ? ORDER BY id',
        args: [path]
      })
      const storedAst = (body: string) => String(stored.rows.find((row) => row.body === body)?.body_ast)

      expect(first.payload).toMatchObject({ scanned: 2, updated: 2, failed: [] })
      expect(second.payload).toMatchObject({ scanned: 0, updated: 0 })
      for (const body of ['**legacy**', '**malformed**']) {
        expect(JSON.parse(storedAst(body))).toMatchObject({
          renderVersion: MARKDOWN_RENDER_VERSION,
          tableLayoutVersion: MARKDOWN_TABLE_LAYOUT_VERSION
        })
        expect(storedAst(body)).toContain('"tag":"strong"')
      }
      expect(storedAst('**current**')).toBe(currentAst)
      expect(storedAst('**newer**')).toBe(newerAst)
    })

    test('rebuilds the search index repeatedly without duplicate rows', async () => {
      const first = await requestJson<{
        scanned: number
        indexed: number
        done: boolean
        reset: boolean
      }>('/api/admin/rebuild-page-search-fts', {
        method: 'POST',
        headers: withSession('admin'),
        body: { limit: 9999, reset: true }
      })
      const firstRows = await database.execute('SELECT count(*) AS count FROM page_search_fts')
      const second = await requestJson<{
        scanned: number
        indexed: number
        done: boolean
        reset: boolean
      }>('/api/admin/rebuild-page-search-fts', {
        method: 'POST',
        headers: withSession('admin'),
        body: { limit: 9999, reset: true }
      })
      const secondRows = await database.execute('SELECT count(*) AS count FROM page_search_fts')

      expect(first.response.status).toBe(200)
      expect(first.payload).toMatchObject({ done: true, reset: true })
      expect(first.payload.indexed).toBeGreaterThan(0)
      expect(second.payload).toEqual(first.payload)
      expect(Number(secondRows.rows[0]?.count)).toBe(Number(firstRows.rows[0]?.count))
    })

    test('rebuilds from the latest edits, deletions and restores committed after reading the path range', async () => {
      const headers = withSession('editor')
      const paths = ['edit', 'delete', 'restore'].map((name) => 'characterization/fts-race-' + name)
      const save = (path: string, body: string, baseRevision = 0) =>
        requestJson('/api/page', { method: 'PUT', headers, body: { path, body, baseRevision } })
      const remove = (path: string) =>
        requestJson('/api/page?path=' + encodeURIComponent(path) + '&baseRevision=1', { method: 'DELETE', headers })
      for (const path of paths) expect((await save(path, 'OriginalRaceText')).response.status).toBe(200)
      expect((await remove(paths[2]!)).response.status).toBe(200)
      const task = await interleaveAfterRead(
        'select distinct path from pages',
        () =>
          requestJson('/api/admin/rebuild-page-search-fts', {
            method: 'POST',
            headers: withSession('admin'),
            body: { reset: true, limit: 200 }
          }),
        async () => {
          expect((await save(paths[0]!, 'UpdatedRaceText', 1)).response.status).toBe(200)
          expect((await remove(paths[1]!)).response.status).toBe(200)
          const restored = await requestJson('/api/page/restore', {
            method: 'POST',
            headers,
            body: { path: paths[2], baseRevision: 2, targetRevision: 1 }
          })
          expect(restored.response.status).toBe(200)
        }
      )
      expect(task.payload).toMatchObject({ done: true })
      const rows = await database.execute(
        "SELECT path, revision, body FROM page_search_fts WHERE path LIKE 'characterization/fts-race-%' ORDER BY path"
      )
      expect(rows.rows).toEqual([
        { path: paths[0], revision: 2, body: 'UpdatedRaceText' },
        { path: paths[2], revision: 3, body: 'OriginalRaceText' }
      ])
    })

    test('checks an overlapping rebuild against its own cursor', async () => {
      const run = (cursor?: string) =>
        requestJson('/api/admin/rebuild-page-search-fts', {
          method: 'POST',
          headers: withSession('admin'),
          body: { limit: 1, cursor }
        })
      const first = await interleaveAfterRead(
        'select distinct path from pages',
        () => run(),
        async () => {
          const stale = await run('not-the-active-cursor')
          expect(stale.payload).toMatchObject({ reset: false, scanned: 0, skipped: expect.any(String) })
        }
      )
      expect(first.payload).toMatchObject({ reset: true })
      expect(first.payload).not.toHaveProperty('skipped')
    })

    test('finds existing pages before, during and after a multi-batch index rebuild', async () => {
      const path = 'zzz/partial-index'
      const headers = withSession('admin')
      const rebuild = (body: { limit: number; cursor?: string }) =>
        requestJson<{ done: boolean; nextCursor: string }>('/api/admin/rebuild-page-search-fts', {
          method: 'POST',
          headers,
          body
        })
      const artist = 'ＢＥＭＡＮＩ ＳＯＵＮＤ ＴＥＡＭ ＤＪ ＹＯＳＨＩＴＡＫＡ'
      const search = async () => {
        for (const q of [
          'PartialIndexMarker',
          'ＳＴＡＧＥ',
          'ｓｔａｇｅ',
          'Écœur',
          'écœur',
          'ＳＴＡＧＥ Marker',
          artist.toLowerCase()
        ]) {
          const result = await requestJson<{ total: number; items: { path: string }[] }>(
            '/api/search?q=' + encodeURIComponent(q)
          )
          expect(result.response.status).toBe(200)
          expect(result.payload.total, q).toBe(1)
          expect(result.payload.items[0]?.path, q).toBe(path)
        }
      }
      for (const key of ['aaa/before', path]) {
        const page = await requestJson('/api/page', {
          method: 'PUT',
          headers,
          body: {
            path: key,
            body: key === path ? 'PartialIndexMarker Ｓｔａｇｅ Écœur ' + artist : 'Other',
            baseRevision: 0
          }
        })
        expect(page.response.status).toBe(200)
      }
      await database.execute('DELETE FROM page_search_fts')
      await database.execute("UPDATE page_search_fts_state SET cursor = ''")
      await search()
      const first = await rebuild({ limit: 1 })
      expect(first.payload.done).toBe(false)
      await search()
      const skipped = await rebuild({ limit: 200, cursor: 'zzz/before' })
      expect(skipped.payload).toMatchObject({ done: false, scanned: 0, indexed: 0, skipped: expect.any(String) })
      expect(
        (await database.execute({ sql: 'SELECT path FROM page_search_fts WHERE path = ?', args: [path] })).rows
      ).toEqual([])
      await search()
      const last = await rebuild({ limit: 200, cursor: first.payload.nextCursor })
      expect(last.payload.done).toBe(true)
      expect((await database.execute('SELECT cursor FROM page_search_fts_state')).rows).toEqual([{ cursor: null }])
      expect(
        (await database.execute({ sql: 'SELECT path FROM page_search_fts WHERE path = ?', args: [path] })).rows
      ).toEqual([{ path }])
      await search()
    })

    test('rolls back a page revision when its search index update fails', async () => {
      const path = 'characterization/atomic-page-index'
      for (const suffix of ['a', 'b']) {
        await requestJson<PageResponse>('/api/page', {
          method: 'PUT',
          headers: withSession('editor'),
          body: {
            path: `${path}-${suffix}`,
            body: `# Fallback ${suffix}\nbounded fallback term`,
            baseRevision: 0
          }
        })
      }
      await database.execute('DROP TABLE page_search_fts')

      let failedWrite: Awaited<ReturnType<typeof requestJson>>
      let stored: Awaited<ReturnType<Client['execute']>>

      try {
        const fallbackSearch = await requestJson<{ total: number; items: unknown[] }>(
          '/api/search?q=bounded%20fallback&limit=1'
        )
        failedWrite = await requestJson('/api/page', {
          method: 'PUT',
          headers: withSession('editor'),
          body: { path, body: '# Must roll back', baseRevision: 0 }
        })
        stored = await database.execute({
          sql: 'SELECT count(*) AS count FROM pages WHERE path = ?',
          args: [path]
        })

        expect(fallbackSearch.response.status).toBe(200)
        expect(fallbackSearch.payload.total).toBe(2)
        expect(fallbackSearch.payload.items).toHaveLength(1)
      } finally {
        const rebuilt = await requestJson('/api/admin/rebuild-page-search-fts', {
          method: 'POST',
          headers: withSession('admin'),
          body: { limit: 9999, reset: true }
        })
        expect(rebuilt.response.status).toBe(200)
      }

      expect(failedWrite.response.status).toBe(500)
      expect(Number(stored.rows[0]?.count)).toBe(0)
    })

    test('reports missing internal pages and images without flagging an existing image', async () => {
      const path = 'characterization/admin-broken-source'
      const uploaded = await uploadImage(
        '旧画像 #1.gif',
        Uint8Array.from([71, 73, 70, 56, 57, 97, 0]),
        'editor',
        '203.0.113.147'
      )
      expect(uploaded.response.status).toBe(200)
      const legacyGif = '/score/start/' + encodeURIComponent('旧画像 #1.gif')
      await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: {
          path,
          body: [
            '# Broken source',
            '[missing page](/admin-missing-page)',
            '[検索](/search?q=foo)',
            '[検索とは別のWikiページ](/search/missing-wiki-page)',
            '[アンダースコア](/_missing_song)',
            '[相対画像](../score/start/integration.png)',
            '![既存の相対画像](../api/image/integration.png)',
            '[存在しない相対画像](../_media/score/start/missing-2.jpg)',
            '[方針](/privacy-policy)',
            '[旧画像](' + legacyGif + ')',
            '[旧JPEG](/_media/score/start/missing.JPEG)',
            '[旧WebP](/score/start/missing.webp)',
            '[旧PNG](/score/start/integration.png)',
            '[相対リンク](admin-broken-source#heading)',
            '![missing image](/api/image/admin-missing.png)',
            '![existing image](/api/image/integration.png)'
          ].join('\n'),
          baseRevision: 0
        }
      })

      const report = await requestJson<{
        totalChecked: number
        brokenLinks: Array<{ sourcePath: string; targetUrl: string; type: string }>
        warnings: string[]
      }>('/api/admin/broken-links', { headers: withSession('admin') })

      expect(report.response.status).toBe(200)
      expect(report.payload.totalChecked).toBeGreaterThan(0)
      expect(report.payload.warnings).toEqual([])
      const broken = report.payload.brokenLinks.filter((link) => link.sourcePath === path)
      expect(broken).toHaveLength(7)
      expect(broken).toContainEqual(
        expect.objectContaining({ targetUrl: '/search/missing-wiki-page', type: 'internal' })
      )
      expect(broken).toContainEqual(expect.objectContaining({ targetUrl: '/_missing_song', type: 'internal' }))
      expect(broken).toContainEqual(
        expect.objectContaining({ targetUrl: '../_media/score/start/missing-2.jpg', type: 'image' })
      )
      expect(broken).toContainEqual(
        expect.objectContaining({ targetUrl: '/_media/score/start/missing.JPEG', type: 'image' })
      )
      expect(broken).toContainEqual(expect.objectContaining({ targetUrl: '/score/start/missing.webp', type: 'image' }))
      expect(report.payload.brokenLinks).toContainEqual(
        expect.objectContaining({ sourcePath: path, targetUrl: '/admin-missing-page', type: 'internal' })
      )
      expect(report.payload.brokenLinks).toContainEqual(
        expect.objectContaining({ sourcePath: path, targetUrl: '/api/image/admin-missing.png', type: 'image' })
      )
      expect(report.payload.brokenLinks).not.toContainEqual(
        expect.objectContaining({ sourcePath: path, targetUrl: '/api/image/integration.png' })
      )
    })
  })

  describe.sequential('page lifecycle and cache contracts', () => {
    test('keeps revision source identical across an AST refresh, history and editing', async () => {
      const path = 'characterization/old-markdown'
      const raw = '# Example\n<style>old-style-marker</style>\nvisible text'
      await database.execute({
        sql: `INSERT INTO pages (path, body, title, revision, created_by, updated_by, created_at, updated_at)
              VALUES (?, ?, 'Example', 1, 101, 101, '2025-01-01', '2025-01-01')`,
        args: [path, raw]
      })
      const first = await requestJson<PageResponse>('/api/page?fresh=1&path=' + path)
      expect(first.payload.body).toBe(raw)
      expect(first.payload.bodyAst).not.toContain('old-style-marker')
      await expect
        .poll(
          async () =>
            (
              await database.execute({
                sql: 'SELECT body_ast FROM pages WHERE path = ?',
                args: [path]
              })
            ).rows[0]?.body_ast
        )
        .toBe(first.payload.bodyAst)
      const second = await requestJson<PageResponse>('/api/page?revision=1&path=' + path)
      expect(second.payload.body).toBe(raw)
      expect(second.payload.bodyAst).toBe(first.payload.bodyAst)
      const history = await requestJson<PageResponse[]>('/api/page/history?path=' + path)
      expect(history.payload[0]?.body).toBe(raw)
      const edit = await (await fetch('/edit/' + path, { headers: withSession('editor') })).text()
      expect(edit.match(/<textarea[^>]*>([\s\S]*?)<\/textarea>/)?.[1]).toContain(
        '&lt;style&gt;old-style-marker&lt;/style&gt;'
      )
    })

    test('uses the same path for saving, reading, editing and indexing URL-sensitive names', async () => {
      const headers = withSession('editor')
      const locs = []
      for (const name of ['A#B', 'C?D', '曲名 %23', 'slash']) {
        const path = 'editor/' + name
        const loc = '/editor/' + encodeURIComponent(name)
        locs.push(loc)
        const saved = await requestJson<PageResponse>('/api/page', {
          method: 'PUT',
          headers,
          body: { path: '/' + path, body: '# SpecialPathMarker', baseRevision: 0 }
        })
        expect(saved.payload.path).toBe(path)
        const page = await requestJson<PageResponse>('/api/page?path=' + encodeURIComponent(path))
        expect(page.payload.body).toBe('# SpecialPathMarker')
        const view = (await (await fetch(loc, { headers })).text()).split('<script type="application/json"')[0]!
        expect(view.match(/href="\/edit\/editor\/[^"]*"/)?.[0], name).toBe('href="/edit' + loc + '"')
        expect(view, name).toContain('href="https://popn.wiki' + loc + '"')
        expect(view, name).toContain('SpecialPathMarker')
        const edit = (await (await fetch('/edit' + loc, { headers })).text()).split(
          '<script type="application/json"'
        )[0]!
        expect(edit, name).toContain('href="' + loc + '"')
        expect(edit, name).toContain('# SpecialPathMarker')
      }
      const sitemap = await requestJson<{ loc: string }[]>('/api/sitemap')
      expect(sitemap.payload.map((entry) => entry.loc)).toEqual(expect.arrayContaining(locs))
      const xml = await (await fetch('/sitemap.xml')).text()
      for (const loc of locs) expect(xml).toContain(`<loc>https://popn.wiki${loc}</loc>`)
    })

    const path = 'characterization/page'
    const originalBody = '# Characterization title\n<script>alert(1)</script>\nbody keyword'
    const sanitizedBody = '# Characterization title\n\nbody keyword'

    test('requires authentication for writes', async () => {
      const { response } = await requestJson('/api/page', {
        method: 'PUT',
        body: { path, body: originalBody, baseRevision: 0 }
      })

      expect(response.status).toBe(401)
    })

    test('rejects malformed wiki paths before read or delete queries', async () => {
      const malformedPath = encodeURIComponent('../secret')
      const [page, history, comments, deletion] = await Promise.all([
        requestJson<{ message: string }>(`/api/page?path=${malformedPath}`),
        requestJson<{ message: string }>(`/api/page/history?path=${malformedPath}`),
        requestJson<{ message: string }>(`/api/comment?path=${malformedPath}`),
        requestJson<{ message: string }>(`/api/page?path=${malformedPath}&baseRevision=1`, {
          method: 'DELETE',
          headers: withSession('editor')
        })
      ])

      expect(page.response.status).toBe(400)
      expect(history.response.status).toBe(400)
      expect(comments.response.status).toBe(400)
      expect(deletion.response.status).toBe(400)
      expect(page.payload.message).toBe('Path is required.')
      expect(history.payload.message).toBe('Path is required.')
      expect(comments.payload.message).toBe('Path is required.')
      expect(deletion.payload.message).toBe('Invalid payload.')
    })

    test('regenerates outdated stored ASTs when reading a page and keeps newer ones', async () => {
      const outdatedPath = 'characterization/outdated-ast'
      const now = new Date().toISOString()
      const emptyRoot = { body: { type: 'root', children: [] }, data: {} }
      const newerAst = JSON.stringify({
        ...emptyRoot,
        renderVersion: MARKDOWN_RENDER_VERSION + 1,
        tableLayoutVersion: MARKDOWN_TABLE_LAYOUT_VERSION
      })
      const revisions = [
        { revision: 1, body: '**legacy**', bodyAst: JSON.stringify(emptyRoot) },
        { revision: 2, body: '**newer**', bodyAst: newerAst },
        { revision: 3, body: '**malformed**', bodyAst: '{' }
      ]
      for (const { revision, body, bodyAst } of revisions) {
        await database.execute({
          sql: `INSERT INTO pages (path, title, body, body_ast, revision, created_at, updated_at, created_by, updated_by)
                VALUES (?, 'Outdated AST', ?, ?, ?, ?, ?, ?, ?)`,
          args: [outdatedPath, body, bodyAst, revision, now, now, users.editor.id, users.editor.id]
        })
      }
      const storedAst = async (revision: number) => {
        const result = await database.execute({
          sql: 'SELECT body_ast FROM pages WHERE path = ? AND revision = ?',
          args: [outdatedPath, revision]
        })
        return String(result.rows[0]?.body_ast)
      }
      const currentVersions = {
        renderVersion: MARKDOWN_RENDER_VERSION,
        tableLayoutVersion: MARKDOWN_TABLE_LAYOUT_VERSION
      }

      const legacy = await requestJson<PageResponse>(`/api/page?path=${encodeURIComponent(outdatedPath)}&revision=1`)
      const newer = await requestJson<PageResponse>(`/api/page?path=${encodeURIComponent(outdatedPath)}&revision=2`)
      const latest = await requestJson<PageResponse>(`/api/page?path=${encodeURIComponent(outdatedPath)}&fresh=1`)

      for (const page of [legacy, latest]) {
        expect(page.response.status).toBe(200)
        expect(JSON.parse(page.payload.bodyAst ?? '{}')).toMatchObject(currentVersions)
        expect(page.payload.bodyAst).toContain('"tag":"strong"')
      }
      expect(newer.payload.bodyAst).toBe(newerAst)

      // The regenerated AST is written back after the response, so later reads skip the Markdown parse.
      for (const revision of [1, 3]) {
        await expect
          .poll(async () => JSON.parse(await storedAst(revision)), { timeout: 5_000 })
          .toMatchObject(currentVersions)
      }
      expect(await storedAst(2)).toBe(newerAst)
    })

    // Comments without a current AST are parsed while rendering. The built SSR bundle must still
    // detect EUC-JP links from the old wiki, or MDC throws URIError and the whole page returns 500.
    test('server-renders comments whose legacy links are not UTF-8', async () => {
      const discussionPath = 'characterization/legacy-comment-link'
      const legacyUrl = 'http://example.com/index.php?%B2%F2%CC%C0'
      const saved = await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path: discussionPath, body: '---\ndiscussion: true\n---\n\n# Legacy comment link', baseRevision: 0 }
      })
      expect(saved.response.status).toBe(200)
      const now = new Date().toISOString()
      await database.execute({
        sql: `
          INSERT INTO comments (path, body, body_ast, reply_to, user_id, created_at, updated_at, deleted_at)
          VALUES (?, ?, NULL, NULL, ?, ?, ?, NULL)
        `,
        args: [discussionPath, `[Old wiki link](${legacyUrl}) comment`, users.editor.id, now, now]
      })

      const response = await fetch(`/${discussionPath}`)
      const html = await response.text()

      expect(response.status).toBe(200)
      expect(html).toContain('Old wiki link')
      expect(html).toContain(`href="${legacyUrl}"`)
    })

    test('keeps HTML examples as literal source when saving pages and comments', async () => {
      const examplePath = 'characterization/code-examples'
      const body = '```html\n<script>example()</script>\n<img src="/example" onerror="example()">\n```'
      const saved = await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path: examplePath, body, baseRevision: 0 }
      })
      expect(saved.response.status).toBe(200)
      expect(saved.payload.body).toBe(body)
      const stored = await database.execute({ sql: 'SELECT body FROM pages WHERE path = ?', args: [examplePath] })
      expect(stored.rows[0]?.body).toBe(body)
      const comment = await requestJson<CommentResponse>('/api/comment', {
        method: 'POST',
        headers: withSession('editor', { 'cf-connecting-ip': '203.0.113.180' }),
        body: { path: examplePath, body }
      })
      expect(comment.response.status).toBe(200)
      expect(comment.payload.body).toBe(body)
      expect(JSON.stringify(JSON.parse(comment.payload.bodyAst ?? '{}').body)).not.toContain('"tag":"script"')
    })

    test('preserves combined Markdown through page edits, history, restore and comment edits', async () => {
      const mixedPath = 'characterization/mixed-markdown'
      const editedBody = mixedMarkdown.replace('label: 結合セル', 'label: 編集後のセル')
      const elements = (nodes: MDCNode[]): MDCElement[] =>
        nodes.flatMap((node) => (node.type === 'element' ? [node, ...elements(node.children)] : []))
      const assertDocument = (payload: PageResponse | CommentResponse, body: string, label: string) => {
        expect(payload.body).toBe(body)
        const document = sanitizeUnknownMdcDocument(JSON.parse(payload.bodyAst ?? '{}'))
        expect(document).not.toBeNull()
        expect(document!.data).toMatchObject({ title: '組み合わせの確認', discussion: true, label })
        const nodes = elements(document!.body.children)
        const firstCell = nodes.find((node) => node.tag === 'td')!
        expect(Number(firstCell.props?.colSpan)).toBe(2)
        expect(Number(firstCell.props?.rowSpan)).toBe(3)
        expect(JSON.stringify(firstCell.children)).toContain(label)
        expect(firstCell.props?.style).toContain('background-color: yellow')
        expect(nodes.some((node) => node.tag === 'span' && String(node.props?.style).includes('color: red'))).toBe(true)
        expect(nodes.filter((node) => ['script', 'iframe', 'style'].includes(node.tag))).toEqual([])
        expect(nodes.find((node) => node.tag === 'pre')?.props?.code).toContain('<script>example()</script>')
        return document
      }
      const create = await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path: mixedPath, body: mixedMarkdown, baseRevision: 0 }
      })
      expect(create.response.status).toBe(200)
      const originalDocument = assertDocument(create.payload, mixedMarkdown, '結合セル')
      const edit = await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path: mixedPath, body: editedBody, baseRevision: 1 }
      })
      expect(edit.response.status).toBe(200)
      assertDocument(edit.payload, editedBody, '編集後のセル')
      const history = await requestJson<PageResponse>(`/api/page?path=${mixedPath}&revision=1`)
      expect(history.response.status).toBe(200)
      expect(assertDocument(history.payload, mixedMarkdown, '結合セル')).toEqual(originalDocument)
      const restore = await requestJson<PageResponse>('/api/page/restore', {
        method: 'POST',
        headers: withSession('editor'),
        body: { path: mixedPath, targetRevision: 1, baseRevision: 2 }
      })
      expect(restore.response.status).toBe(200)
      expect(restore.payload.revision).toBe(3)
      expect(assertDocument(restore.payload, mixedMarkdown, '結合セル')).toEqual(originalDocument)
      const read = await requestJson<PageResponse>(`/api/page?path=${mixedPath}&fresh=1`)
      expect(read.response.status).toBe(200)
      expect(assertDocument(read.payload, mixedMarkdown, '結合セル')).toEqual(originalDocument)

      const comment = await requestJson<CommentResponse>('/api/comment', {
        method: 'POST',
        headers: withSession('editor', { 'cf-connecting-ip': '203.0.113.181' }),
        body: { path: mixedPath, body: mixedMarkdown }
      })
      expect(comment.response.status).toBe(200)
      assertDocument(comment.payload, mixedMarkdown, '結合セル')
      const updateComment = await requestJson<CommentResponse>('/api/comment', {
        method: 'PUT',
        headers: withSession('editor', { 'cf-connecting-ip': '203.0.113.181' }),
        body: { id: comment.payload.id, body: editedBody }
      })
      expect(updateComment.response.status).toBe(200)
      assertDocument(updateComment.payload, editedBody, '編集後のセル')
      const comments = await requestJson<{ comments: CommentResponse[] }>(`/api/comment?path=${mixedPath}&fresh=1`)
      expect(comments.response.status).toBe(200)
      expect(comments.payload.comments).toHaveLength(1)
      assertDocument(comments.payload.comments[0]!, editedBody, '編集後のセル')
    })

    test('creates revision 1, sanitizes Markdown, and updates the search index', async () => {
      const { response, payload } = await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: {
          path,
          body: originalBody,
          baseRevision: 0,
          message: ' first revision ',
          minor: 0
        }
      })
      const searchIndex = await database.execute({
        sql: 'SELECT path, title, body, revision FROM page_search_fts WHERE path = ?',
        args: [path]
      })

      expect(response.status).toBe(200)
      expect(payload).toMatchObject({
        path,
        title: 'Characterization title',
        revision: 1,
        body: sanitizedBody,
        message: 'first revision',
        minor: 0
      })
      expect(JSON.parse(payload.bodyAst ?? '{}')).toHaveProperty('body')
      expect(searchIndex.rows[0]).toMatchObject({ path, revision: 1 })
    })

    test('does not derive a page title from a heading inside a code fence', async () => {
      const fencedPath = 'characterization/fenced-title'
      const created = await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: {
          path: fencedPath,
          body: ['```md', '# Code example', '```', '# Visible title'].join('\n'),
          baseRevision: 0
        }
      })

      expect(created.response.status).toBe(200)
      expect(created.payload.title).toBe('Visible title')
    })

    test('returns public CDN headers for cached reads and no-store for fresh reads', async () => {
      const cached = await requestJson<PageResponse>(`/api/page?path=${encodeURIComponent(path)}`)
      const fresh = await requestJson<PageResponse>(`/api/page?path=${encodeURIComponent(path)}&fresh=1`)

      expect(cached.response.status).toBe(200)
      expect(cached.payload.revision).toBe(1)
      expect(cached.response.headers.get('cache-control')).toBe('no-store')
      expect(cached.response.headers.get('cloudflare-cdn-cache-control')).toBe('public, max-age=86400')
      expect(cached.response.headers.get('cache-tag')).toContain('popn-wiki:api:page')
      expect(fresh.response.headers.get('cloudflare-cdn-cache-control')).toBe('no-store')
    })

    test('rejects malformed revision identifiers', async () => {
      const malformed = await requestJson<{ message: string }>(
        `/api/page?path=${encodeURIComponent(path)}&revision=1abc`
      )
      const fractional = await requestJson<{ message: string }>(
        `/api/page?path=${encodeURIComponent(path)}&revision=1.5`
      )

      expect(malformed.response.status).toBe(400)
      expect(fractional.response.status).toBe(400)
      expect(malformed.payload.message).toBe('Invalid revision.')
      expect(fractional.payload.message).toBe('Invalid revision.')
    })

    test('rejects a stale base revision with the latest revision number', async () => {
      const { response, payload } = await requestJson<{ data: { latestRevision: number } }>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path, body: '# stale update', baseRevision: 0 }
      })

      expect(response.status).toBe(409)
      expect(payload.data.latestRevision).toBe(1)
    })

    test('creates a new revision and returns history newest first', async () => {
      const update = await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path, body: '# Updated title\nupdated keyword', baseRevision: 1, minor: 1 }
      })
      const history = await requestJson<PageResponse[]>(`/api/page/history?path=${encodeURIComponent(path)}`)
      const revisionOne = await requestJson<PageResponse>(`/api/page?path=${encodeURIComponent(path)}&revision=1`)

      expect(update.payload).toMatchObject({ revision: 2, title: 'Updated title', minor: 1 })
      expect(history.payload.map((entry) => entry.revision)).toEqual([2, 1])
      expect(revisionOne.payload.body).toBe(sanitizedBody)
      expect(revisionOne.response.headers.get('cloudflare-cdn-cache-control')).toBe(
        'public, max-age=2592000, immutable'
      )
    })

    test('paginates page history and rejects malformed offsets', async () => {
      const secondEntry = await requestJson<PageResponse[]>(
        `/api/page/history?path=${encodeURIComponent(path)}&limit=1&offset=1`
      )
      const invalidOffset = await requestJson<{ message: string }>(
        `/api/page/history?path=${encodeURIComponent(path)}&offset=1.5`
      )

      expect(secondEntry.response.status).toBe(200)
      expect(secondEntry.payload.map((entry) => entry.revision)).toEqual([1])
      expect(invalidOffset.response.status).toBe(400)
      expect(invalidOffset.payload.message).toBe('Invalid pagination.')
    })

    test('deletion creates a tombstone and removes the search result', async () => {
      const deleted = await requestJson<PageResponse>(`/api/page?path=${encodeURIComponent(path)}&baseRevision=2`, {
        method: 'DELETE',
        headers: withSession('editor')
      })
      const latest = await requestJson<PageResponse>(`/api/page?path=${encodeURIComponent(path)}&fresh=1`)
      const search = await requestJson<{ total: number }>('/api/search?q=keyword')

      expect(deleted.payload).toMatchObject({ revision: 3, body: '', message: 'ページ削除' })
      expect(latest.payload).toMatchObject({ revision: 3, body: '' })
      expect(search.payload.total).toBe(0)
    })

    test('restore copies an old body into a new latest revision', async () => {
      const restored = await requestJson<PageResponse>('/api/page/restore', {
        method: 'POST',
        headers: withSession('editor'),
        body: { path, targetRevision: 1, baseRevision: 3 }
      })
      const search = await requestJson<{ total: number; items: Array<{ path: string; revision: number }> }>(
        '/api/search?q=keyword'
      )

      expect(restored.payload).toMatchObject({
        path,
        revision: 4,
        body: sanitizedBody,
        title: 'Characterization title',
        message: 'Restore revision 1'
      })
      expect(search.payload.items).toContainEqual(expect.objectContaining({ path, revision: 4 }))
    })

    test('sitemap includes active pages, excludes tombstones, and is CDN-cacheable', async () => {
      const deletedPath = 'characterization/sitemap-deleted'
      await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path: deletedPath, body: '# Removed from sitemap', baseRevision: 0 }
      })
      await requestJson<PageResponse>(`/api/page?path=${encodeURIComponent(deletedPath)}&baseRevision=1`, {
        method: 'DELETE',
        headers: withSession('editor')
      })

      const sitemap = await requestJson<Array<{ loc: string; lastmod: string }>>('/api/sitemap')

      expect(sitemap.response.status).toBe(200)
      expect(sitemap.payload).toContainEqual(expect.objectContaining({ loc: `/${path}` }))
      expect(sitemap.payload).not.toContainEqual(expect.objectContaining({ loc: `/${deletedPath}` }))
      expect(sitemap.response.headers.get('cloudflare-cdn-cache-control')).toBe('public, max-age=86400')
      expect(sitemap.response.headers.get('cache-tag')).toContain('popn-wiki:api:sitemap')
    })
  })

  describe.sequential('concurrent page-write contracts', () => {
    test('accepts only one of two simultaneous page creations', async () => {
      const path = 'characterization/concurrent-create'
      const writes = await Promise.all(
        ['# First create', '# Second create'].map((body) =>
          requestJson<PageResponse & { data?: { latestRevision?: number } }>('/api/page', {
            method: 'PUT',
            headers: withSession('editor'),
            body: { path, body, baseRevision: 0 }
          })
        )
      )
      const statuses = writes.map(({ response }) => response.status).sort((left, right) => left - right)
      const rows = await database.execute({
        sql: 'SELECT revision, body FROM pages WHERE path = ? ORDER BY revision',
        args: [path]
      })

      expect(statuses).toEqual([200, 409])
      expect(rows.rows).toHaveLength(1)
      expect(Number(rows.rows[0]?.revision)).toBe(1)
      expect(['# First create', '# Second create']).toContain(String(rows.rows[0]?.body))
      expect(writes.find(({ response }) => response.status === 409)?.payload.data?.latestRevision).toBe(1)
    })

    test('accepts only one update for the same base revision', async () => {
      const path = 'characterization/concurrent-update'
      await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path, body: '# Base revision', baseRevision: 0 }
      })

      const writes = await Promise.all(
        ['# First update', '# Second update'].map((body) =>
          requestJson<PageResponse & { data?: { latestRevision?: number } }>('/api/page', {
            method: 'PUT',
            headers: withSession('editor'),
            body: { path, body, baseRevision: 1 }
          })
        )
      )
      const statuses = writes.map(({ response }) => response.status).sort((left, right) => left - right)
      const rows = await database.execute({
        sql: 'SELECT revision, body FROM pages WHERE path = ? ORDER BY revision',
        args: [path]
      })

      expect(statuses).toEqual([200, 409])
      expect(rows.rows.map((row) => Number(row.revision))).toEqual([1, 2])
      expect(['# First update', '# Second update']).toContain(String(rows.rows[1]?.body))
      expect(writes.find(({ response }) => response.status === 409)?.payload.data?.latestRevision).toBe(2)
    })

    test('does not create two revisions when deletion races with an update', async () => {
      const path = 'characterization/concurrent-delete'
      await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path, body: '# Revision before delete', baseRevision: 0 }
      })

      const [updated, deleted] = await Promise.all([
        requestJson<PageResponse & { data?: { latestRevision?: number } }>('/api/page', {
          method: 'PUT',
          headers: withSession('editor'),
          body: { path, body: `# Concurrent update\n${'body '.repeat(20_000)}`, baseRevision: 1 }
        }),
        requestJson<PageResponse & { data?: { latestRevision?: number } }>(
          `/api/page?path=${encodeURIComponent(path)}&baseRevision=1`,
          { method: 'DELETE', headers: withSession('other') }
        )
      ])
      const rows = await database.execute({
        sql: 'SELECT revision, body FROM pages WHERE path = ? ORDER BY revision',
        args: [path]
      })

      expect([updated.response.status, deleted.response.status].sort((left, right) => left - right)).toEqual([200, 409])
      expect(rows.rows.map((row) => Number(row.revision))).toEqual([1, 2])
      expect([updated, deleted].find(({ response }) => response.status === 409)?.payload.data?.latestRevision).toBe(2)
    })

    test('accepts only one of two simultaneous restores', async () => {
      const path = 'characterization/concurrent-restore'
      await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path, body: `# Restore target\n${'old body '.repeat(10_000)}`, baseRevision: 0 }
      })
      await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path, body: '# Current revision', baseRevision: 1 }
      })

      const restores = await Promise.all(
        ['editor', 'other'].map((session) =>
          requestJson<PageResponse & { data?: { latestRevision?: number } }>('/api/page/restore', {
            method: 'POST',
            headers: withSession(session as 'editor' | 'other'),
            body: { path, targetRevision: 1, baseRevision: 2 }
          })
        )
      )
      const rows = await database.execute({
        sql: 'SELECT revision FROM pages WHERE path = ? ORDER BY revision',
        args: [path]
      })

      expect(restores.map(({ response }) => response.status).sort((left, right) => left - right)).toEqual([200, 409])
      expect(rows.rows.map((row) => Number(row.revision))).toEqual([1, 2, 3])
      expect(restores.find(({ response }) => response.status === 409)?.payload.data?.latestRevision).toBe(3)
    })

    test('does not create two revisions when restore races with an update', async () => {
      const path = 'characterization/concurrent-restore-update'
      await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path, body: `# Old revision\n${'old body '.repeat(10_000)}`, baseRevision: 0 }
      })
      await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path, body: '# Base revision', baseRevision: 1 }
      })

      const writes = await Promise.all([
        requestJson<PageResponse & { data?: { latestRevision?: number } }>('/api/page/restore', {
          method: 'POST',
          headers: withSession('editor'),
          body: { path, targetRevision: 1, baseRevision: 2 }
        }),
        requestJson<PageResponse & { data?: { latestRevision?: number } }>('/api/page', {
          method: 'PUT',
          headers: withSession('other'),
          body: { path, body: `# Concurrent revision\n${'new body '.repeat(10_000)}`, baseRevision: 2 }
        })
      ])
      const rows = await database.execute({
        sql: 'SELECT revision FROM pages WHERE path = ? ORDER BY revision',
        args: [path]
      })

      expect(writes.map(({ response }) => response.status).sort((left, right) => left - right)).toEqual([200, 409])
      expect(rows.rows.map((row) => Number(row.revision))).toEqual([1, 2, 3])
      expect(writes.find(({ response }) => response.status === 409)?.payload.data?.latestRevision).toBe(3)
    })
  })

  describe.sequential('comment ownership, threading, and list contracts', () => {
    const path = 'characterization/page'
    let rootCommentId = 0
    let replyId = 0
    let foreignRootId = 0

    test('caps comment list requests at 100 root comments', async () => {
      const limitedPath = 'characterization/comment-limit'
      const now = '2026-08-13T00:00:00.000Z'
      await database.batch(
        Array.from({ length: 101 }, (_, index) => ({
          sql: `
            INSERT INTO comments (path, body, body_ast, reply_to, user_id, created_at, updated_at, deleted_at)
            VALUES (?, ?, NULL, NULL, ?, ?, ?, NULL)
          `,
          args: [limitedPath, `comment ${index}`, users.editor.id, now, now]
        })),
        'write'
      )

      const listed = await requestJson<{ comments: CommentResponse[]; total: number }>(
        `/api/comment?path=${encodeURIComponent(limitedPath)}&limit=1000`
      )
      const malformedLimit = await requestJson<{ comments: CommentResponse[]; total: number }>(
        `/api/comment?path=${encodeURIComponent(limitedPath)}&limit=2abc`
      )

      expect(listed.response.status).toBe(200)
      expect(listed.payload.total).toBe(101)
      expect(listed.payload.comments).toHaveLength(100)
      expect(malformedLimit.payload.comments).toHaveLength(20)

      const lastPage = await requestJson<{ comments: CommentResponse[]; total: number }>(
        `/api/comment?path=${encodeURIComponent(limitedPath)}&limit=100&page=2&fresh=1`
      )
      const ninetyNine = await requestJson<{ comments: CommentResponse[] }>(
        `/api/comment?path=${encodeURIComponent(limitedPath)}&limit=99&fresh=1`
      )
      expect(lastPage.response.status).toBe(200)
      expect(lastPage.payload.total).toBe(101)
      expect(lastPage.payload.comments).toHaveLength(1)
      expect(ninetyNine.response.status).toBe(200)
      expect(ninetyNine.payload.comments).toHaveLength(99)
    })

    test('reports depth truncation, loads legacy continuations, and rejects deeper new replies', async () => {
      const deepPath = 'characterization/deep-comments'
      const max = await database.execute('SELECT coalesce(max(id), 0) AS id FROM comments')
      const base = Number(max.rows[0]?.id) + 1
      const now = '2026-08-14T00:00:00.000Z'
      try {
        await database.batch(
          Array.from({ length: 202 }, (_, depth) => ({
            sql: `INSERT INTO comments (id, path, body, reply_to, user_id, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
            args: [
              base + depth,
              deepPath,
              `depth ${depth}`,
              depth === 0 ? null : base + depth - 1,
              users.editor.id,
              now,
              now
            ]
          })),
          'write'
        )
        type TreeResponse = { comments: CommentResponse[]; continuationIds: number[]; truncated: boolean }
        const initial = await requestJson<TreeResponse>(`/api/comment?path=${deepPath}`)
        expect(initial.payload.comments).toHaveLength(101)
        expect(initial.payload.truncated).toBe(true)
        expect(initial.payload.continuationIds).toEqual([base + 100])
        const next = await requestJson<TreeResponse>(`/api/comment?path=${deepPath}&threadId=${base + 100}`)
        expect(next.response.headers.get('cloudflare-cdn-cache-control')).toBe('no-store')
        expect(next.payload.continuationIds).toEqual([base + 200])
        const last = await requestJson<TreeResponse>(`/api/comment?path=${deepPath}&threadId=${base + 200}`)
        expect(last.payload.truncated).toBe(false)
        expect(last.payload.comments.at(-1)?.id).toBe(base + 201)
        const linked = await requestJson(`/api/comment/position?path=${deepPath}&id=${base + 201}`)
        expect(linked.payload).toEqual({ offset: 0 })
        expect(
          new Set(
            [...initial.payload.comments, ...next.payload.comments, ...last.payload.comments].map(
              (comment) => comment.id
            )
          ).size
        ).toBe(202)

        const wrongPath = await requestJson(`/api/comment?path=another-path&threadId=${base + 100}`)
        expect(wrongPath.response.status).toBe(404)
        const tooDeep = await requestJson('/api/comment', {
          method: 'POST',
          headers: withSession('editor', { 'cf-connecting-ip': '203.0.113.85' }),
          body: { path: deepPath, body: 'too deep', replyTo: base + 100 }
        })
        expect(tooDeep.response.status).toBe(400)
        const boundary = await requestJson('/api/comment', {
          method: 'POST',
          headers: withSession('editor', { 'cf-connecting-ip': '203.0.113.86' }),
          body: { path: deepPath, body: 'allowed depth 100', replyTo: base + 99 }
        })
        expect(boundary.response.status).toBe(200)
      } finally {
        await database.execute({ sql: 'DELETE FROM comments WHERE path = ?', args: [deepPath] })
      }
    })

    test('creates a sanitized root comment with its public profile', async () => {
      const { response, payload } = await requestJson<CommentResponse>('/api/comment', {
        method: 'POST',
        headers: withSession('editor', { 'cf-connecting-ip': '203.0.113.31' }),
        body: { path, body: ' root <script>alert(1)</script> comment ' }
      })
      rootCommentId = payload.id

      expect(response.status).toBe(200)
      expect(payload).toMatchObject({
        path,
        body: 'root  comment',
        userId: users.editor.id,
        replyTo: null,
        profiles: { id: users.editor.id, name: users.editor.name }
      })
      expect(payload.profiles).not.toHaveProperty('password')
    })

    test('rejects a reply to a comment that does not exist', async () => {
      const before = await database.execute('SELECT count(*) AS count FROM comments')
      const invalid = await requestJson<{ message: string }>('/api/comment', {
        method: 'POST',
        headers: withSession('other', { 'cf-connecting-ip': '203.0.113.35' }),
        body: { path, body: 'orphan reply', replyTo: 999_999 }
      })
      const after = await database.execute('SELECT count(*) AS count FROM comments')

      expect(invalid.response.status).toBe(400)
      expect(invalid.payload.message).toBe('Invalid reply target.')
      expect(Number(after.rows[0]?.count)).toBe(Number(before.rows[0]?.count))
    })

    test('rejects a reply whose parent belongs to another page', async () => {
      const foreignRoot = await requestJson<CommentResponse>('/api/comment', {
        method: 'POST',
        headers: withSession('editor', { 'cf-connecting-ip': '203.0.113.36' }),
        body: { path: 'characterization/other-page', body: 'foreign root' }
      })
      foreignRootId = foreignRoot.payload.id
      const invalid = await requestJson<{ message: string }>('/api/comment', {
        method: 'POST',
        headers: withSession('other', { 'cf-connecting-ip': '203.0.113.37' }),
        body: { path, body: 'cross-page reply', replyTo: foreignRootId }
      })

      expect(invalid.response.status).toBe(400)
      expect(invalid.payload.message).toBe('Invalid reply target.')
    })

    test('creates a reply and returns a flat depth-first thread', async () => {
      const reply = await requestJson<CommentResponse>('/api/comment', {
        method: 'POST',
        headers: withSession('other', { 'cf-connecting-ip': '203.0.113.32' }),
        body: { path, body: 'reply body', replyTo: rootCommentId }
      })
      replyId = reply.payload.id
      const list = await requestJson<{
        comments: Array<CommentResponse & { replyToName: string | null }>
        total: number
      }>(`/api/comment?path=${encodeURIComponent(path)}&fresh=1`)

      expect(reply.payload).toMatchObject({ replyTo: rootCommentId, userId: users.other.id })
      expect(list.payload.total).toBe(1)
      expect(list.payload.comments.map((comment) => comment.id)).toEqual([rootCommentId, replyId])
      expect(list.payload.comments[1]?.replyToName).toBe(users.editor.name)
      expect(list.response.headers.get('cloudflare-cdn-cache-control')).toBe('no-store')
    })

    test('only the owner can edit a comment', async () => {
      const forbidden = await requestJson('/api/comment', {
        method: 'PUT',
        headers: withSession('other', { 'cf-connecting-ip': '203.0.113.33' }),
        body: { id: rootCommentId, body: 'not allowed' }
      })
      const updated = await requestJson<CommentResponse>('/api/comment', {
        method: 'PUT',
        headers: withSession('editor', { 'cf-connecting-ip': '203.0.113.34' }),
        body: { id: rootCommentId, body: 'updated root comment' }
      })

      expect(forbidden.response.status).toBe(404)
      expect(updated.payload.body).toBe('updated root comment')
      expect(updated.payload.profiles).not.toHaveProperty('password')
    })

    test('direct replies are visible to the owner of the parent comment', async () => {
      const replies = await requestJson<Array<{ id: number; path: string; userName: string }>>(
        '/api/reply?type=direct',
        { headers: withSession('editor') }
      )

      expect(replies.payload).toContainEqual(expect.objectContaining({ id: replyId, path, userName: users.other.name }))
    })

    test('comment search excludes deleted comments and reports the latest page title', async () => {
      const search = await requestJson<{
        total: number
        items: Array<{ id: number; pageTitle: string; snippet: string }>
      }>('/api/comment/search?q=updated')

      expect(search.payload.total).toBe(1)
      expect(search.payload.items[0]).toMatchObject({
        id: rootCommentId,
        pageTitle: 'Characterization title',
        snippet: 'updated root comment'
      })
    })

    test('comment search accepts long Japanese terms and treats wildcard characters literally', async () => {
      const path = 'characterization/japanese-comment-search'
      const headers = withSession('editor', { 'cf-connecting-ip': '203.0.113.144' })
      const term = 'ポップンミュージック上級攻略ウィキ'
      const alphabet = 'ＡＢＣＤＥＦＧＨＩＪＫＬＭＮＯＰＱＲＳＴＵＶＷＸＹＺΑΒ'
      const page = await requestJson('/api/page', {
        method: 'PUT',
        headers,
        body: { path, body: '# Song', baseRevision: 0 }
      })
      expect(page.response.status).toBe(200)
      const posted = await requestJson<CommentResponse>('/api/comment', {
        method: 'POST',
        headers,
        body: { path, body: term + ' 100%_Combo Ｓｔａｇｅ Écœur ' + '曲'.repeat(100) + ' ' + alphabet }
      })
      expect(posted.response.status).toBe(200)
      for (const query of [
        term.slice(0, 16),
        term,
        '100%_combo',
        term + ' combo',
        '曲'.repeat(100),
        'ＳＴＡＧＥ',
        'ｓｔａｇｅ',
        'Écœur',
        'écœur',
        alphabet.toLowerCase()
      ]) {
        const result = await requestJson<{ items: CommentResponse[] }>(
          '/api/comment/search?q=' + encodeURIComponent(query)
        )
        expect(result.response.status).toBe(200)
        expect(result.payload.items.map((row) => row.id)).toEqual([posted.payload.id])
      }
      const absent = await requestJson<{ total: number }>('/api/comment/search?q=' + encodeURIComponent('100%_ombo'))
      expect(absent.payload.total).toBe(0)
    })

    test('locates an old root and its replies with the same tie-breaker as comment pagination', async () => {
      const key = 'characterization/linked-comments'
      const now = '2026-06-01T00:00:00.000Z'
      const roots = await database.execute({
        sql: `WITH RECURSIVE nums(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM nums WHERE n < 21)
              INSERT INTO comments (path, body, user_id, created_at, updated_at)
              SELECT ?, 'Root ' || n, ?, ?, ? FROM nums RETURNING id`,
        args: [key, users.editor.id, now, now]
      })
      const root = Number(roots.rows[0]?.id)
      const reply = await database.execute({
        sql: `INSERT INTO comments (path, body, user_id, created_at, updated_at, reply_to)
              VALUES (?, 'New reply', ?, ?, ?, ?) RETURNING id`,
        args: [key, users.other.id, now, now, root]
      })
      const child = Number(reply.rows[0]?.id)
      const position = (id: number, path = key) =>
        requestJson<{ offset: number }>('/api/comment/position?' + new URLSearchParams({ path, id: String(id) }))
      expect((await position(root)).payload.offset).toBe(20)
      expect((await position(child)).payload.offset).toBe(20)
      expect((await position(child, 'another-page')).response.status).toBe(404)
      const second = await requestJson<{ comments: CommentResponse[] }>('/api/comment?path=' + key + '&page=2')
      expect(second.payload.comments.map((row) => row.id)).toEqual([root, child])
      await database.execute({ sql: 'UPDATE comments SET deleted_at = ? WHERE id = ?', args: [now, child] })
      expect((await position(child)).response.status).toBe(404)
      await database.execute({ sql: 'UPDATE comments SET reply_to = id WHERE id = ?', args: [root] })
      expect((await position(root)).response.status).toBe(404)
    })

    test('an admin can soft-delete another user reply', async () => {
      const deleted = await requestJson<{ success: boolean; deletedCount: number }>(`/api/comment?id=${replyId}`, {
        method: 'DELETE',
        headers: withSession('admin')
      })
      const list = await requestJson<{ comments: CommentResponse[]; total: number }>(
        `/api/comment?path=${encodeURIComponent(path)}&fresh=1`
      )
      const row = await database.execute({
        sql: 'SELECT deleted_at FROM comments WHERE id = ?',
        args: [replyId]
      })

      expect(deleted.payload).toEqual({ success: true, deletedCount: 1 })
      expect(row.rows[0]?.deleted_at).toBeTruthy()
      expect(list.payload.comments.map((comment) => comment.id)).toEqual([rootCommentId])
    })

    test('soft-deletes an entire reply subtree and rejects further mutations', async () => {
      const cascadeRoot = await requestJson<CommentResponse>('/api/comment', {
        method: 'POST',
        headers: withSession('editor', { 'cf-connecting-ip': '203.0.113.46' }),
        body: { path, body: 'cascade root marker' }
      })
      const cascadeChild = await requestJson<CommentResponse>('/api/comment', {
        method: 'POST',
        headers: withSession('other', { 'cf-connecting-ip': '203.0.113.47' }),
        body: { path, body: 'cascade child marker', replyTo: cascadeRoot.payload.id }
      })
      const cascadeGrandchild = await requestJson<CommentResponse>('/api/comment', {
        method: 'POST',
        headers: withSession('admin', { 'cf-connecting-ip': '203.0.113.48' }),
        body: { path, body: 'cascade grandchild marker', replyTo: cascadeChild.payload.id }
      })

      const deleted = await requestJson<{ success: boolean; deletedCount: number }>(
        `/api/comment?id=${cascadeRoot.payload.id}`,
        { method: 'DELETE', headers: withSession('editor') }
      )
      const stored = await database.execute({
        sql: 'SELECT id, deleted_at FROM comments WHERE id IN (?, ?, ?) ORDER BY id',
        args: [cascadeRoot.payload.id, cascadeChild.payload.id, cascadeGrandchild.payload.id]
      })
      const list = await requestJson<{ comments: CommentResponse[]; total: number }>(
        `/api/comment?path=${encodeURIComponent(path)}&fresh=1`
      )
      const search = await requestJson<{ total: number }>('/api/comment/search?q=cascade%20grandchild')
      const reply = await requestJson<{ message: string }>('/api/comment', {
        method: 'POST',
        headers: withSession('other', { 'cf-connecting-ip': '203.0.113.49' }),
        body: { path, body: 'must not survive', replyTo: cascadeGrandchild.payload.id }
      })
      const edit = await requestJson<{ message: string }>('/api/comment', {
        method: 'PUT',
        headers: withSession('admin', { 'cf-connecting-ip': '203.0.113.50' }),
        body: { id: cascadeGrandchild.payload.id, body: 'must not be editable' }
      })

      expect(deleted.payload).toEqual({ success: true, deletedCount: 3 })
      expect(stored.rows).toHaveLength(3)
      expect(stored.rows.every((row) => Boolean(row.deleted_at))).toBe(true)
      expect(list.payload.comments.map((comment) => comment.id)).not.toEqual(
        expect.arrayContaining([cascadeRoot.payload.id, cascadeChild.payload.id, cascadeGrandchild.payload.id])
      )
      expect(search.payload.total).toBe(0)
      expect(reply.response.status).toBe(400)
      expect(reply.payload.message).toBe('Invalid reply target.')
      expect(edit.response.status).toBe(404)
    })

    test('rejects a reply to a soft-deleted comment', async () => {
      const invalid = await requestJson<{ message: string }>('/api/comment', {
        method: 'POST',
        headers: withSession('editor', { 'cf-connecting-ip': '203.0.113.38' }),
        body: { path, body: 'reply to deleted comment', replyTo: replyId }
      })

      expect(invalid.response.status).toBe(400)
      expect(invalid.payload.message).toBe('Invalid reply target.')
    })

    test('recent comments reflects mutation invalidation', async () => {
      const recent = await requestJson<{
        data: Array<{ path: string; title: string; commenter: string; created_at: string }>
        total: number
      }>('/api/comment/recent?limit=10')

      expect(recent.payload.data).toContainEqual({
        path,
        title: 'Characterization title',
        commenter: users.editor.name,
        created_at: expect.any(String)
      })
      expect(recent.response.headers.get('cloudflare-cdn-cache-control')).toBe('public, max-age=600')
    })
  })

  describe.sequential('reply thread-mode contracts', () => {
    const path = 'characterization/reply-thread'
    let rootId = 0
    let directReplyId = 0
    let grandchildId = 0

    async function insertComment(input: {
      body: string
      userId: number
      createdAt: string
      replyTo?: number
      deletedAt?: string
      targetPath?: string
    }) {
      const result = await database.execute({
        sql: `
          INSERT INTO comments (path, body, body_ast, reply_to, user_id, created_at, updated_at, deleted_at)
          VALUES (?, ?, NULL, ?, ?, ?, ?, ?)
          RETURNING id
        `,
        args: [
          input.targetPath ?? path,
          input.body,
          input.replyTo ?? null,
          input.userId,
          input.createdAt,
          input.createdAt,
          input.deletedAt ?? null
        ]
      })

      return Number(result.rows[0]?.id)
    }

    test('returns descendants in a participated thread while excluding own, deleted, and unrelated comments', async () => {
      await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path, body: '# Reply thread title', baseRevision: 0 }
      })
      rootId = await insertComment({
        body: 'thread root',
        userId: users.migration.id,
        createdAt: '2026-08-13T00:00:00.000Z'
      })
      directReplyId = await insertComment({
        body: 'direct foreign reply',
        userId: users.other.id,
        replyTo: rootId,
        createdAt: '2026-08-13T00:01:00.000Z'
      })
      grandchildId = await insertComment({
        body: 'x'.repeat(120),
        userId: users.admin.id,
        replyTo: directReplyId,
        createdAt: '2026-08-13T00:02:00.000Z'
      })
      await insertComment({
        body: 'own reply',
        userId: users.migration.id,
        replyTo: directReplyId,
        createdAt: '2026-08-13T00:03:00.000Z'
      })
      await insertComment({
        body: 'deleted reply',
        userId: users.other.id,
        replyTo: rootId,
        createdAt: '2026-08-13T00:04:00.000Z',
        deletedAt: '2026-08-13T00:05:00.000Z'
      })
      const unrelatedRoot = await insertComment({
        body: 'unrelated root',
        userId: users.other.id,
        createdAt: '2026-08-13T00:06:00.000Z',
        targetPath: 'characterization/unrelated-thread'
      })
      const unrelatedReply = await insertComment({
        body: 'unrelated reply',
        userId: users.admin.id,
        replyTo: unrelatedRoot,
        createdAt: '2026-08-13T00:07:00.000Z',
        targetPath: 'characterization/unrelated-thread'
      })

      const replies = await requestJson<
        Array<{ id: number; path: string; pageTitle: string; userName: string; bodyPreview: string }>
      >('/api/reply?type=thread', { headers: withSession('migration') })

      expect(replies.response.status).toBe(200)
      expect(replies.payload.map((reply) => reply.id)).toEqual([grandchildId, directReplyId])
      expect(replies.payload).not.toContainEqual(expect.objectContaining({ id: unrelatedReply }))
      expect(replies.payload[0]).toMatchObject({
        path,
        pageTitle: 'Reply thread title',
        userName: users.admin.name
      })
    })

    test('direct mode includes only direct replies from other users', async () => {
      const replies = await requestJson<Array<{ id: number }>>('/api/reply?type=direct', {
        headers: withSession('migration')
      })

      expect(replies.payload.map((reply) => reply.id)).toEqual([directReplyId])
    })

    test('applies limit and offset after filtering and truncates long previews', async () => {
      const firstPage = await requestJson<Array<{ id: number; bodyPreview: string }>>(
        '/api/reply?type=thread&limit=1&offset=0',
        { headers: withSession('migration') }
      )
      const secondPage = await requestJson<Array<{ id: number }>>('/api/reply?type=thread&limit=1&offset=1', {
        headers: withSession('migration')
      })

      expect(firstPage.payload).toEqual([
        expect.objectContaining({ id: grandchildId, bodyPreview: `${'x'.repeat(100)}...` })
      ])
      expect(secondPage.payload).toEqual([expect.objectContaining({ id: directReplyId })])
    })

    test('deduplicates shared ancestors before applying the traversal limit', async () => {
      const targetPath = 'characterization/shared-ancestors'
      try {
        let parent: number | undefined
        for (let depth = 0; depth < 10; depth++) {
          parent = await insertComment({
            body: `ancestor ${depth}`,
            userId: users.other.id,
            replyTo: parent,
            createdAt: '2099-01-01T00:00:00.000Z',
            targetPath
          })
        }
        await database.batch(
          Array.from({ length: 1000 }, () => ({
            sql: `INSERT INTO comments (path, body, reply_to, user_id, created_at, updated_at)
                VALUES (?, 'participation', ?, ?, '2099-01-02T00:00:00.000Z', '2099-01-02T00:00:00.000Z')`,
            args: [targetPath, parent!, users.editor.id]
          })),
          'write'
        )
        const own = await database.execute({
          sql: 'SELECT id FROM comments WHERE path = ? AND user_id = ? LIMIT 1',
          args: [targetPath, users.editor.id]
        })
        const replyId = await insertComment({
          body: 'visible reply',
          userId: users.other.id,
          replyTo: Number(own.rows[0]?.id),
          createdAt: '2099-01-03T00:00:00.000Z',
          targetPath
        })
        const replies = await requestJson<Array<{ id: number; path: string }>>('/api/reply?type=thread', {
          headers: withSession('editor')
        })
        expect(replies.response.status).toBe(200)
        expect(replies.payload).toContainEqual(expect.objectContaining({ id: replyId }))
        expect(replies.payload.filter((reply) => reply.path === targetPath)).toHaveLength(11)

        // Corrupt legacy cycles must still terminate after removing the depth column.
        await database.execute({
          sql: 'UPDATE comments SET reply_to = id WHERE id = ?',
          args: [Number(own.rows[0]?.id)]
        })
        const cyclic = await requestJson<Array<{ id: number }>>('/api/reply?type=thread', {
          headers: withSession('editor')
        })
        expect(cyclic.response.status).toBe(200)
      } finally {
        await database.execute({ sql: 'DELETE FROM comments WHERE path = ?', args: [targetPath] })
      }
    })

    test('requires authentication and rejects unsupported types or negative pagination', async () => {
      const anonymous = await requestJson('/api/reply?type=thread')
      const invalidType = await requestJson('/api/reply?type=unknown', { headers: withSession('migration') })
      const invalidLimit = await requestJson('/api/reply?type=thread&limit=-1', {
        headers: withSession('migration')
      })
      const invalidOffset = await requestJson('/api/reply?type=thread&offset=-1', {
        headers: withSession('migration')
      })

      expect(anonymous.response.status).toBe(401)
      expect(invalidType.response.status).toBe(400)
      expect(invalidLimit.response.status).toBe(400)
      expect(invalidOffset.response.status).toBe(400)
    })
  })

  describe.sequential('search and recent-page contracts', () => {
    const recentPath = 'characterization/recent'
    const deletedPath = 'characterization/deleted'

    test('ranks short-term search matches before splitting them into pages', async () => {
      const entries = [
        ['review/old-title', '階段', '練習の解説', '2025-01-01T00:00:00.000Z'],
        ['review/new-body', '最近の記録', '今日は階段を練習した', '2026-09-08T00:00:00.000Z']
      ]
      try {
        for (const [path, title, body, updatedAt] of entries) {
          await database.execute({
            sql: `INSERT INTO pages (path, title, body, revision, created_at, updated_at, created_by, updated_by)
                  VALUES (?, ?, ?, 1, ?, ?, ?, ?)`,
            args: [path!, title!, body!, updatedAt!, updatedAt!, users.editor.id, users.editor.id]
          })
        }
        const first = await requestJson<{ total: number; items: Array<{ path: string; score: number }> }>(
          '/api/search?q=階段&limit=1&page=1'
        )
        const second = await requestJson<{ items: Array<{ path: string; score: number }> }>(
          '/api/search?q=階段&limit=1&page=2'
        )
        expect(first.response.status).toBe(200)
        expect(first.payload.total).toBe(2)
        expect(first.payload.items[0]).toMatchObject({ path: 'review/old-title', score: 50 })
        expect(second.payload.items[0]).toMatchObject({ path: 'review/new-body', score: 10 })
      } finally {
        await database.execute("DELETE FROM pages WHERE path IN ('review/old-title', 'review/new-body')")
      }
    })

    test('search validates pagination and supports multiple exact terms', async () => {
      const invalid = await requestJson('/api/search?q=x')
      const invalidPage = await requestJson('/api/search?q=keyword&page=2abc')
      const invalidCommentLimit = await requestJson('/api/comment/search?q=keyword&limit=5.9')
      const valid = await requestJson<{
        total: number
        items: Array<{ path: string; matchTypes: string[]; snippetType: string }>
      }>('/api/search?q=body%20keyword&page=1&limit=5')

      expect(invalid.response.status).toBe(400)
      expect(invalidPage.response.status).toBe(400)
      expect(invalidCommentLimit.response.status).toBe(400)
      expect(valid.payload.items).toContainEqual(
        expect.objectContaining({
          path: 'characterization/page',
          matchTypes: expect.arrayContaining(['body']),
          snippetType: 'body'
        })
      )
    })

    test('recent pages keeps the latest major revision unless minor edits are requested', async () => {
      await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path: recentPath, body: '# Major revision', baseRevision: 0, minor: 0 }
      })
      await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path: recentPath, body: '# Minor revision', baseRevision: 1, minor: 1 }
      })

      const majorOnly = await requestJson<{ data: PageResponse[]; total: number }>('/api/page/recent?limit=50')
      const withMinor = await requestJson<{ data: PageResponse[]; total: number }>(
        '/api/page/recent?limit=50&includeMinor=true'
      )

      expect(majorOnly.payload.data.find((page) => page.path === recentPath)?.revision).toBe(1)
      expect(withMinor.payload.data.find((page) => page.path === recentPath)?.revision).toBe(2)
      expect(majorOnly.response.headers.get('cloudflare-cdn-cache-control')).toBe('public, max-age=600')
    })

    test('recent pages excludes a page whose latest revision is a tombstone', async () => {
      await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path: deletedPath, body: '# Deleted later', baseRevision: 0 }
      })
      await requestJson<PageResponse>(`/api/page?path=${encodeURIComponent(deletedPath)}&baseRevision=1`, {
        method: 'DELETE',
        headers: withSession('editor')
      })

      const recent = await requestJson<{ data: PageResponse[] }>('/api/page/recent?limit=50&includeMinor=true')

      expect(recent.payload.data.some((page) => page.path === deletedPath)).toBe(false)
    })
  })

  describe.sequential('warmed internal-cache invalidation', () => {
    const path = 'characterization/cache'
    let firstCommentId = 0

    test('a page mutation is reflected in the next latest-page read', async () => {
      await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path, body: '# Cached revision 1', baseRevision: 0 }
      })
      const primed = await requestJson<PageResponse>(`/api/page?path=${encodeURIComponent(path)}`)

      await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path, body: '# Cached revision 2', baseRevision: 1 }
      })
      const afterMutation = await requestJson<PageResponse>(`/api/page?path=${encodeURIComponent(path)}`)

      expect(primed.payload).toMatchObject({ revision: 1, body: '# Cached revision 1' })
      expect(afterMutation.payload).toMatchObject({ revision: 2, body: '# Cached revision 2' })
      expect(afterMutation.response.headers.get('cloudflare-cdn-cache-control')).toBe('public, max-age=86400')
    })

    test('a comment mutation is reflected in the next comment-list read', async () => {
      const first = await requestJson<CommentResponse>('/api/comment', {
        method: 'POST',
        headers: withSession('editor', { 'cf-connecting-ip': '203.0.113.41' }),
        body: { path, body: 'first cached comment' }
      })
      firstCommentId = first.payload.id
      const listUrl = `/api/comment?path=${encodeURIComponent(path)}&page=1&limit=5`
      const primed = await requestJson<{ comments: CommentResponse[]; total: number }>(listUrl)

      const second = await requestJson<CommentResponse>('/api/comment', {
        method: 'POST',
        headers: withSession('other', { 'cf-connecting-ip': '203.0.113.42' }),
        body: { path, body: 'second cached comment' }
      })
      const afterMutation = await requestJson<{ comments: CommentResponse[]; total: number }>(listUrl)

      expect(primed.payload).toMatchObject({ total: 1 })
      expect(primed.payload.comments.map((comment) => comment.id)).toEqual([firstCommentId])
      expect(afterMutation.payload.total).toBe(2)
      expect(afterMutation.payload.comments.map((comment) => comment.id)).toEqual(
        expect.arrayContaining([firstCommentId, second.payload.id])
      )
      expect(afterMutation.response.headers.get('cloudflare-cdn-cache-control')).toBe('public, max-age=900')
    })

    test('a page mutation invalidates every query variant of the recent-page cache', async () => {
      const listUrl = '/api/page/recent?limit=7&page=1&includeMinor=true'
      const primed = await requestJson<{ data: PageResponse[]; total: number }>(listUrl)

      await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path, body: '# Cached revision 3', baseRevision: 2 }
      })
      const afterMutation = await requestJson<{ data: PageResponse[]; total: number }>(listUrl)

      expect(primed.payload.data.find((page) => page.path === path)?.revision).toBe(2)
      expect(afterMutation.payload.data.find((page) => page.path === path)?.revision).toBe(3)
      expect(afterMutation.response.headers.get('cloudflare-cdn-cache-control')).toBe('public, max-age=600')
    })

    test('returns committed mutations once and retries a failed recent-list invalidation', async () => {
      const key = 'characterization/kv-outage'
      const headers = withSession('editor', { 'cf-connecting-ip': '203.0.113.142' })
      const recent = async () => (await requestJson<{ total: number }>('/api/comment/recent?limit=9')).payload.total
      const before = await recent()
      const flag = apiFaultPath + '.kv'
      writeFileSync(flag, '')
      try {
        const page = await requestJson<PageResponse>('/api/page', {
          method: 'PUT',
          headers,
          body: { path: key, baseRevision: 0, body: '# Committed' }
        })
        const post = await requestJson<CommentResponse>('/api/comment', {
          method: 'POST',
          headers,
          body: { path: key, body: 'Committed once' }
        })
        expect(page.response.status).toBe(200)
        expect(page.payload.revision).toBe(1)
        expect(post.response.status).toBe(200)
        expect(post.payload.id).toBeGreaterThan(0)
        expect(readFileSync(flag, 'utf8')).toBe('failed\nworkers\nworkers\n')
        expect(post.payload.profiles).toEqual({ id: users.editor.id, name: users.editor.name, avatar: '' })
        const updated = await requestJson<CommentResponse>('/api/comment', {
          method: 'PUT',
          headers,
          body: { id: post.payload.id, body: 'Edited once' }
        })
        expect(updated.response.status).toBe(200)
        expect(updated.payload.profiles).toEqual(post.payload.profiles)
        expect(readFileSync(flag, 'utf8')).toBe('failed\nworkers\nworkers\nworkers\n')
        expect((await database.execute({ sql: 'SELECT id FROM comments WHERE path = ?', args: [key] })).rows).toEqual([
          { id: post.payload.id }
        ])
      } finally {
        rmSync(flag, { force: true })
      }
      await expect.poll(recent, { timeout: 4000 }).toBe(before + 1)
    })

    test('a comment mutation invalidates a populated recent-comment cache', async () => {
      const listUrl = '/api/comment/recent?limit=7&page=1'
      const primed = await requestJson<{ data: Array<{ path: string }>; total: number }>(listUrl)
      const secondPath = 'characterization/cache-second'
      await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path: secondPath, body: '# Cache second page', baseRevision: 0 }
      })
      await requestJson<CommentResponse>('/api/comment', {
        method: 'POST',
        headers: withSession('editor', { 'cf-connecting-ip': '203.0.113.43' }),
        body: { path: secondPath, body: 'new recent cached comment' }
      })
      const afterMutation = await requestJson<{ data: Array<{ path: string }>; total: number }>(listUrl)

      expect(primed.payload.data.some((entry) => entry.path === secondPath)).toBe(false)
      expect(afterMutation.payload.total).toBe(primed.payload.total + 1)
      expect(afterMutation.payload.data).toContainEqual(expect.objectContaining({ path: secondPath }))
      expect(afterMutation.response.headers.get('cloudflare-cdn-cache-control')).toBe('public, max-age=600')
      // サイドバーで全ページから取得するため、同じ閲覧者のページ移動ではブラウザに短時間だけ再利用させる。
      expect(afterMutation.response.headers.get('cache-control')).toBe('public, max-age=60')
    })
  })

  describe.sequential('anonymous HTML cache contracts', () => {
    const path = 'characterization/html'
    const missingPath = 'characterization/html-missing'

    test('seeds a sidebar with a recent-edits widget and a cached page', async () => {
      for (const [pagePath, body] of [
        ['sidebar', '## メニュー\n* [HTML](/characterization/html)\n\n## 最新の編集\n:RecentEdits{hideDetail="true"}'],
        [path, '# HTML cache title\n\nhtml cache body']
      ] as const) {
        const current = await requestJson<PageResponse>(`/api/page?path=${encodeURIComponent(pagePath)}&fresh=1`)
        const { response } = await requestJson<PageResponse>('/api/page', {
          method: 'PUT',
          headers: withSession('editor'),
          body: { path: pagePath, body, baseRevision: current.response.ok ? current.payload.revision : 0 }
        })
        expect(response.status).toBe(200)
      }
    })

    test('anonymous wiki page HTML is CDN-cacheable and tagged with every wiki page it renders', async () => {
      const response = await fetch(`/${path}`)
      const html = await response.text()
      const tags = response.headers.get('cache-tag')?.split(',') ?? []

      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/html')
      expect(response.headers.get('set-cookie')).toBeNull()
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('cloudflare-cdn-cache-control')).toBe('public, max-age=86400')
      expect(response.headers.get('cdn-cache-control')).toBe('public, max-age=86400')
      expect(tags).toEqual(
        expect.arrayContaining([HTML_CACHE_TAG, getHtmlPageCacheTag(path), getHtmlPageCacheTag('sidebar')])
      )
      expect(html).toContain('HTML cache title')
      // 最新の編集は全ページで変わるため SSR せず、クライアントで取得する。
      expect(html).toContain('読み込み中...')
      expect(html).not.toContain('最近の編集はありません。')
      // キャッシュする HTML にはログイン中の表示を含めない。
      expect(html).toContain('ログイン')
    })

    test('only stable public pages without discussions or query strings get a longer TTL', async () => {
      const stable = 'characterization/html-stable'
      const discussion = 'characterization/html-discussion'
      for (const [pagePath, body] of [
        [stable, '# Stable article'],
        [discussion, '---\ndiscussion: true\n---\n\n# Empty discussion']
      ] as const) {
        const { response } = await requestJson<PageResponse>('/api/page', {
          method: 'PUT',
          headers: withSession('editor'),
          body: { path: pagePath, body, baseRevision: 0 }
        })
        expect(response.status).toBe(200)
        await database.execute({
          sql: 'UPDATE pages SET updated_at = ? WHERE path = ?',
          args: [new Date(Date.now() - 31 * 86400_000).toISOString(), pagePath]
        })
      }

      const article = await fetch(`/${stable}`)
      expect(await article.text()).toContain('Stable article')
      expect(article.headers.get('cache-control')).toBe('no-store')
      expect(article.headers.get('cloudflare-cdn-cache-control')).toBe('public, max-age=259200')
      expect(article.headers.get('cdn-cache-control')).toBe('public, max-age=259200')
      const tags = article.headers.get('cache-tag')?.split(',')
      expect(tags).toEqual(expect.arrayContaining([getHtmlPageCacheTag(stable), getHtmlPageCacheTag('sidebar')]))
      expect(tags).not.toContain(ALL_DISCUSSIONS_TAG)

      const query = await fetch(`/${stable}?view=custom`)
      expect(query.headers.get('cloudflare-cdn-cache-control')).toBe('public, max-age=86400')
      const signedIn = await fetch(`/${stable}`, { headers: withSession('editor') })
      expect(signedIn.headers.get('cloudflare-cdn-cache-control')).toBe('no-store')
      expect(signedIn.headers.get('cache-tag')).toBeNull()

      // 最初の投稿でも、空の一覧を含む HTML とコメント一覧 API の両方が失効する。
      const thread = await fetch(`/${discussion}`)
      expect(thread.headers.get('cloudflare-cdn-cache-control')).toBe('public, max-age=86400')
      const list = await fetch(`/api/comment?path=${encodeURIComponent(discussion)}`)
      for (const response of [thread, list]) {
        expect(response.headers.get('cache-tag')?.split(',')).toEqual(
          expect.arrayContaining([ALL_DISCUSSIONS_TAG, getDiscussionCacheTag(discussion)])
        )
      }

      const edit = await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path: stable, body: '# Updated article', baseRevision: 1 }
      })
      expect(edit.response.status).toBe(200)
      const updated = await fetch(`/${stable}`)
      expect(await updated.text()).toContain('Updated article')
      expect(updated.headers.get('cloudflare-cdn-cache-control')).toBe('public, max-age=86400')
    })

    test('missing pages are cached under their own tag so creating the page purges them', async () => {
      const response = await fetch(`/${missingPath}`)

      expect(response.status).toBe(200)
      expect(await response.text()).toContain('このページはまだ存在しません。')
      expect(response.headers.get('cloudflare-cdn-cache-control')).toBe('public, max-age=86400')
      expect(response.headers.get('cache-tag')?.split(',')).toContain(getHtmlPageCacheTag(missingPath))
    })

    test('HTML rendering and cache tags use the normalized wiki path even when the URL has surrounding spaces', async () => {
      const response = await fetch(`/${path}%20`)
      const html = await response.text()
      const mainHtml = html.match(/<main\b[^>]*>[\s\S]*?<\/main>/)?.[0] ?? ''

      expect(response.status).toBe(200)
      // ペイロードではなく、実際に <main> 内へ描画された本文を確認する。
      expect(mainHtml).toContain('HTML cache title')
      expect(mainHtml).toContain('html cache body')
      expect(response.headers.get('cloudflare-cdn-cache-control')).toBe('public, max-age=86400')
      expect(response.headers.get('cache-tag')?.split(',')).toContain(getHtmlPageCacheTag(path))
    })

    test('distinguishes a transient page or search outage from missing content and empty results', async () => {
      const headers = withSession('editor')
      const url = '/' + path
      const searchUrl = '/search?q=UnavailableMarker'
      injectApiFaults([
        { pathname: '/api/page', query: { path }, status: 503 },
        { pathname: '/api/search', status: 503 },
        { pathname: '/api/comment/search', status: 503 }
      ])
      try {
        for (const route of [url, '/edit' + url, searchUrl, searchUrl + '&type=comments']) {
          const response = await fetch(route, { headers })
          const html = (await response.text()).split('<script type="application/json"')[0]!
          expect(response.status, route).toBe(503)
          expect(html.includes('再試行'), route).toBe(true)
          expect(html.includes('このページはまだ存在しません。')).toBe(false)
          expect(html.includes('Markdownを入力してください')).toBe(false)
          expect(html.includes('検索結果 0件')).toBe(false)
          expect(html.includes('は見つかりませんでした。')).toBe(false)
        }
      } finally {
        injectApiFaults([])
      }
      const recovered = await fetch('/edit' + url, { headers })
      expect(recovered.status).toBe(200)
      expect(await recovered.text()).toContain('Markdownを入力してください')
      const missing = await fetch('/edit/' + missingPath, { headers })
      expect(await missing.text()).toContain('新規作成')
      expect(await (await fetch(searchUrl)).text()).toContain('該当するページは見つかりませんでした。')
    })

    test('HTML rendered while the page, sidebar, or comment API is failing is not cached', async () => {
      const faultPath = 'characterization/html-faults'
      const { response: seeded } = await requestJson<PageResponse>('/api/page', {
        method: 'PUT',
        headers: withSession('editor'),
        body: { path: faultPath, body: '---\ndiscussion: true\n---\n\n# HTML fault title', baseRevision: 0 }
      })
      expect(seeded.status).toBe(200)

      for (const fault of [
        { pathname: '/api/page', query: { path: faultPath }, status: 503 },
        { pathname: '/api/page', query: { path: 'sidebar' }, status: 503 },
        { pathname: '/api/comment', query: { path: faultPath }, status: 500 }
      ]) {
        injectApiFaults([fault])
        try {
          // 障害の注入が効いていることを確認してから、その間に描画された HTML を確かめる。
          const api = await fetch(`${fault.pathname}?${new URLSearchParams(fault.query).toString()}`)
          expect(api.status).toBe(fault.status)

          const response = await fetch(`/${faultPath}`)
          await response.text()

          expect(response.headers.get('cache-control')).toBe('no-store')
          expect(response.headers.get('cloudflare-cdn-cache-control')).toBe('no-store')
          expect(response.headers.get('cdn-cache-control')).toBe('no-store')
          expect(response.headers.get('cache-tag')).toBeNull()
        } finally {
          injectApiFaults([])
        }
      }

      // 復旧後に描画した HTML は、通常どおりキャッシュできる。
      const recovered = await fetch(`/${faultPath}`)
      expect(await recovered.text()).toContain('HTML fault title')
      expect(recovered.headers.get('cloudflare-cdn-cache-control')).toBe('public, max-age=86400')
      expect(recovered.headers.get('cache-tag')?.split(',')).toContain(getHtmlPageCacheTag(faultPath))
    })

    test('signed-in requests render the viewer and are never stored in the shared cache', async () => {
      const response = await fetch(`/${path}`, { headers: withSession('editor') })
      const html = await response.text()

      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('cloudflare-cdn-cache-control')).toBe('no-store')
      expect(response.headers.get('cache-tag')).toBeNull()
      expect(html).toContain(users.editor.name)
    })

    test('anonymous session checks do not mint a cookie and clear stale empty session cookies', async () => {
      const anonymous = await fetch('/api/_auth/session')
      expect(anonymous.status).toBe(200)
      expect(await anonymous.json()).toEqual({})
      expect(anonymous.headers.get('set-cookie')).toBeNull()
      expect(anonymous.headers.get('cache-control')).toBe('no-store')
      expect(anonymous.headers.get('cloudflare-cdn-cache-control')).toBe('no-store')

      const staleCookie = await fetch('/api/_auth/session', {
        headers: { cookie: 'nuxt-session=stale-empty-cookie' }
      })
      expect(staleCookie.status).toBe(200)
      const clearedCookie = staleCookie.headers.get('set-cookie') ?? ''
      expect(clearedCookie).toContain('nuxt-session=;')
      expect(clearedCookie).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i)

      // 未キャッシュの Wiki ページを空 Cookie 付きで開いた場合も、SSR 経由の削除ヘッダーが HTML レスポンスに返ること。
      const staleHtml = await fetch(`/${path}`, {
        headers: { cookie: 'nuxt-session=stale-empty-cookie' }
      })
      expect(staleHtml.status).toBe(200)
      expect(staleHtml.headers.get('cloudflare-cdn-cache-control')).toBe('no-store')
      const clearedHtmlCookie = staleHtml.headers.get('set-cookie') ?? ''
      expect(clearedHtmlCookie).toContain('nuxt-session=;')
      expect(clearedHtmlCookie).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i)

      const signedIn = await fetch('/api/_auth/session', { headers: withSession('editor') })
      expect(signedIn.status).toBe(200)
      const signedInBody = (await signedIn.json()) as { user?: { email?: string } }
      expect(signedInBody.user?.email).toBe(users.editor.email)
    })

    test('viewer-specific app routes are not cached even for anonymous visitors', async () => {
      for (const appPath of [
        `/edit/${path}`,
        `/Edit/${path}`,
        '/search?q=html',
        '/Search?q=html',
        '/%73earch?q=html',
        '/signin',
        '/SignIn',
        '/profile',
        '/reply'
      ]) {
        const response = await fetch(appPath, { redirect: 'manual' })

        expect(response.headers.get('cloudflare-cdn-cache-control')).toBe('no-store')
        expect(response.headers.get('cache-tag')).toBeNull()
      }
    })

    test('old wiki query variants redirect to the same cacheable page before SSR', async () => {
      const encoded = '/' + encodeURIComponent('曲名#?%')
      for (const [from, to] of [
        ['/?idx=wiki', '/'],
        [`/${path}?do=media&ns=wiki&tab_files=files&tab_details=view&image=logo.png`, `/${path}`],
        [`${encoded}?idx=wiki`, encoded]
      ] as const) {
        const response = await fetch(from, { redirect: 'manual' })
        expect(response.status).toBe(301)
        expect(response.headers.get('location')).toBe(to)
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(response.headers.get('cloudflare-cdn-cache-control')).toBe('public, max-age=86400')
        expect(response.headers.get('cache-tag')).toBeNull()
        expect(response.headers.get('set-cookie')).toBeNull()
      }

      const head = await fetch(`/${path}?idx=test`, { method: 'HEAD', redirect: 'manual' })
      expect(head.status).toBe(301)
      expect(head.headers.get('location')).toBe(`/${path}`)
      const page = await fetch(`/${path}?idx=wiki`)
      expect(page.status).toBe(200)
      expect(await page.text()).toContain('HTML cache title')
    })

    test('keeps named, mixed and application queries on their original routes', async () => {
      for (const url of [
        `/${path}?player`,
        `/${path}?idx=wiki&q=popn`,
        `/${path}?do=media&unknown=1`,
        '/search?idx=wiki',
        '/api/_auth/session?do=media'
      ]) {
        const response = await fetch(url, { redirect: 'manual' })
        expect(response.headers.get('location')).toBeNull()
        expect(response.status).toBe(200)
      }
    })

    test('maps old sitemaps to XML and returns a small 410 only for retired scripts', async () => {
      for (const url of ['/sitemap.html', '/sitemap.txt?idx=wiki']) {
        const response = await fetch(url, { redirect: 'manual' })
        expect(response.status).toBe(301)
        expect(response.headers.get('location')).toBe('/sitemap.xml')
      }
      for (const url of ['/feed.php', '/lib/exe/taskrunner.php?do=media']) {
        const response = await fetch(url, { redirect: 'manual' })
        expect(response.status).toBe(410)
        expect(response.headers.get('content-type')).toContain('text/plain')
        expect(response.headers.get('cloudflare-cdn-cache-control')).toBe('no-store')
        expect(await response.text()).toBe('Gone')
      }
      const other = await fetch('/characterization/feed.php')
      expect(other.status).toBe(200)
      expect(await other.text()).toContain('このページはまだ存在しません')
    })

    test('legacy page URLs redirect before SSR and only the shared cache stores the redirect', async () => {
      const difficulty = `/${encodeURIComponent('難易度表')}`
      const comments = `/${encodeURIComponent('その他')}/comment`

      for (const [from, to] of [
        ['/start', '/'],
        [`${difficulty}/lv48/${encodeURIComponent('曲名')}`, `${difficulty}/${encodeURIComponent('曲名')}`],
        [`${comments}/${encodeURIComponent('質問箱')}_/12`, `${comments}/${encodeURIComponent('質問箱')}/12`],
        // エスケープされた予約文字は、ページ名の一部のまま転送する（# や ? が URL の区切りに化けない）。
        [`${difficulty}/lv48/A%23B`, `${difficulty}/A%23B`],
        [`${difficulty}/lv48/A%3FB`, `${difficulty}/A%3FB`],
        [`${difficulty}/lv48/100%25`, `${difficulty}/100%25`],
        [`${comments}/A%23B_/12`, `${comments}/A%23B/12`]
      ] as const) {
        const response = await fetch(from, { redirect: 'manual' })

        expect(response.status).toBe(301)
        expect(response.headers.get('location')).toBe(to)
        expect(response.headers.get('cloudflare-cdn-cache-control')).toBe('public, max-age=86400')
        // 誤った転送がブラウザに残らないよう、ブラウザには保存させない。
        expect(response.headers.get('cache-control')).toBe('no-store')
      }
    })
  })
})
