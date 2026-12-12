import type { H3Event } from 'h3'
import { db } from '@nuxthub/db'
import { inArray, lt, lte, or, sql } from 'drizzle-orm'
import { rateLimitsTable as counters } from '../db/schema'

type RateLimitOptions = {
  /** キーのプレフィックス（エンドポイント識別用） */
  key: string
  /** ウィンドウ内の最大リクエスト数 */
  limit: number
  /** ウィンドウの秒数（最小60） */
  window?: number
}

// KV の同一キーを連続更新せず、D1 の単一文で上限の判定と加算を行う。
// ウィンドウは最初に許可した時点から固定し、期限を過ぎたときだけ更新する。
export async function checkRateLimit(event: H3Event, options: RateLimitOptions) {
  const { key, limit, window = 60 } = options
  const input = new TextEncoder().encode(`${key}:${getClientIP(event)}`)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input))
  const counterKey = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
  const now = Date.now()
  const expired = lte(counters.expiresAt, now)
  const counter = await db
    .insert(counters)
    .values({ key: counterKey, count: 1, expiresAt: now + window * 1000 })
    .onConflictDoUpdate({
      target: counters.key,
      set: {
        count: sql`CASE WHEN ${expired} THEN 1 ELSE ${counters.count} + 1 END`,
        expiresAt: sql`CASE WHEN ${expired} THEN excluded.expires_at ELSE ${counters.expiresAt} END`
      },
      setWhere: or(expired, lt(counters.count, limit))
    })
    .returning({ count: counters.count })
    .get()

  setResponseHeader(event, 'X-RateLimit-Limit', String(limit))
  setResponseHeader(event, 'X-RateLimit-Remaining', String(counter ? limit - counter.count : 0))
  if (!counter) {
    throw createError({ statusCode: 429, message: 'Too many requests. Please try again later.' })
  }

  if (counter.count === 1) {
    // 新しい枠を作るときだけ、期限切れの行を少量ずつ除去する。
    const stale = db.select({ key: counters.key }).from(counters).where(expired).limit(20)
    event.waitUntil(db.delete(counters).where(inArray(counters.key, stale)).execute())
  }
}

function getClientIP(event: H3Event) {
  return (
    getRequestHeader(event, 'cf-connecting-ip') ||
    getRequestHeader(event, 'true-client-ip') ||
    getRequestIP(event, { xForwardedFor: true }) ||
    getRequestHeader(event, 'x-real-ip') ||
    'unknown'
  )
}
