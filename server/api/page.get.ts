import { pagesTable } from '../db/schema'
import { eq, desc, and } from 'drizzle-orm'
import { db } from '@nuxthub/db'
import { isMarkdownAstOutdated, parseSafeMarkdown } from '~/server/utils/markdown'
import type { H3Event } from 'h3'
import { CDN_CACHE_TTL, setNoStoreCacheHeaders, setPublicCdnCacheHeaders } from '~/server/utils/cacheHeaders'
import { getPageResponseWorkersCacheTags, setWorkersCacheTags } from '~/server/utils/workersCache'
import { parseStrictIntegerQuery } from '~/server/utils/queryInteger'
import { parseZodValue } from '~/server/utils/validation'
import { wikiPathSchema } from '~/shared/zod'

type PageQuery = {
  path: string
  revision?: number
  fresh: boolean
}

// KV にはキャッシュしない。主キー (path, revision) で 1 行読むだけなので D1 の rows read はほぼ 1 行で、
// KV の読み取り（バージョンキー＋本体）や書き込みより安い。外部からの取得は Workers Cache が受ける。
export default defineEventHandler(async (event) => {
  const query = parsePageQuery(event)

  if (query.revision !== undefined) {
    const data = await readRevisionPage(event, query)
    setPublicCdnCacheHeaders(event, CDN_CACHE_TTL.pageRevision, { immutable: true })
    setWorkersCacheTags(event, getPageResponseWorkersCacheTags(query.path, query.revision))
    return data
  }

  if (query.fresh) {
    setNoStoreCacheHeaders(event)
    return readLatestPage(event, query)
  }

  const data = await readLatestPage(event, query)
  setPublicCdnCacheHeaders(event, CDN_CACHE_TTL.pageLatest)
  setWorkersCacheTags(event, getPageResponseWorkersCacheTags(query.path))
  return data
})

function parsePageQuery(event: H3Event): PageQuery {
  const query = getQuery(event)
  const path = parseZodValue(query.path, wikiPathSchema, { message: 'Path is required.' })

  const base = { path, fresh: query.fresh === '1' || query.fresh === 'true' }

  if (query.revision === undefined) {
    return base
  }

  const revision = parseStrictIntegerQuery(query.revision, {
    minimum: 1,
    message: 'Invalid revision.'
  })

  return { ...base, revision }
}

async function readRevisionPage(event: H3Event, query: PageQuery) {
  const data = await db
    .select()
    .from(pagesTable)
    .where(and(eq(pagesTable.path, query.path), eq(pagesTable.revision, query.revision!)))
    .get()

  if (!data) {
    throw createError({ statusCode: 404, message: 'Page not found.' })
  }

  return ensureBodyAst(event, data)
}

async function readLatestPage(event: H3Event, query: PageQuery) {
  const data = await db
    .select()
    .from(pagesTable)
    .where(eq(pagesTable.path, query.path))
    .orderBy(desc(pagesTable.revision))
    .limit(1)
    .get()

  if (!data) {
    throw createError({ statusCode: 404, message: 'Page not found.' })
  }

  return ensureBodyAst(event, data)
}

async function ensureBodyAst(event: H3Event, data: typeof pagesTable.$inferSelect) {
  if (data.body && isMarkdownAstOutdated(data.bodyAst)) {
    const { sanitizedMarkdown, ast } = await parseSafeMarkdown(data.body)
    data.body = sanitizedMarkdown
    data.bodyAst = JSON.stringify(ast)

    const updateTask = db
      .update(pagesTable)
      .set({ bodyAst: data.bodyAst })
      .where(and(eq(pagesTable.path, data.path), eq(pagesTable.revision, data.revision)))
      .execute()

    event.waitUntil(updateTask)
  }

  return data
}
