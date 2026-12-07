import { pagesTable } from '../../db/schema'
import { eq, desc, and, aliasedTable, gt, notExists, sql } from 'drizzle-orm'
import { db } from '@nuxthub/db'
import { getRecentPagesCacheKey, getRecentPagesCacheVersion, RECENT_PAGES_TTL } from '~/server/utils/recentPagesCache'
import { BROWSER_CACHE_TTL, CDN_CACHE_TTL, setPublicCdnCacheHeaders } from '~/server/utils/cacheHeaders'
import { getRecentPagesWorkersCacheTags, setWorkersCacheTags } from '~/server/utils/workersCache'
import { parseClampedInteger, parseIntegerOrFallback } from '~/server/utils/queryInteger'

export default defineEventHandler(async (event) => {
  const query = getQuery(event)
  const limit = parseClampedInteger(query.limit, { fallback: 10, minimum: 1, maximum: 50 })
  const page = parseIntegerOrFallback(query.page, { fallback: 1, minimum: 1 })
  const offset = (page - 1) * limit
  const includeMinor = query.includeMinor === 'true'

  const version = await getRecentPagesCacheVersion()
  const cacheKey = getRecentPagesCacheKey({ limit, page, includeMinor }, version)
  const cached = await useStorage('cache').getItem(cacheKey)
  if (cached) {
    setPublicCdnCacheHeaders(event, CDN_CACHE_TTL.recentList, { browser: BROWSER_CACHE_TTL.recentList })
    setWorkersCacheTags(event, getRecentPagesWorkersCacheTags())
    return cached
  }

  const newerRevision = aliasedTable(pagesTable, 'newer_revision')
  const newerVisibleRevision = aliasedTable(pagesTable, 'newer_visible_revision')
  const newerDeletedRevision = aliasedTable(pagesTable, 'newer_deleted_revision')

  const visiblePage = sql`${pagesTable.body} != ''`
  const majorRevision = sql`(${pagesTable.minor} IS NULL OR ${pagesTable.minor} = 0)`

  const whereClause = includeMinor
    ? and(
        visiblePage,
        notExists(
          db
            .select({ one: sql`1` })
            .from(newerRevision)
            .where(and(eq(newerRevision.path, pagesTable.path), gt(newerRevision.revision, pagesTable.revision)))
        )
      )
    : and(
        visiblePage,
        majorRevision,
        notExists(
          db
            .select({ one: sql`1` })
            .from(newerVisibleRevision)
            .where(
              and(
                eq(newerVisibleRevision.path, pagesTable.path),
                gt(newerVisibleRevision.revision, pagesTable.revision),
                sql`${newerVisibleRevision.body} != ''`,
                sql`(${newerVisibleRevision.minor} IS NULL OR ${newerVisibleRevision.minor} = 0)`
              )
            )
        ),
        notExists(
          db
            .select({ one: sql`1` })
            .from(newerDeletedRevision)
            .where(
              and(
                eq(newerDeletedRevision.path, pagesTable.path),
                gt(newerDeletedRevision.revision, pagesTable.revision),
                sql`${newerDeletedRevision.body} = ''`
              )
            )
        )
      )

  const countSubquery = includeMinor
    ? db
        .select({ path: pagesTable.path })
        .from(pagesTable)
        .groupBy(pagesTable.path)
        .having(
          and(
            sql`max(case when ${pagesTable.body} != '' then ${pagesTable.revision} end) is not null`,
            sql`max(case when ${pagesTable.body} != '' then ${pagesTable.revision} end) = max(${pagesTable.revision})`
          )
        )
        .as('active_pages')
    : db
        .select({ path: pagesTable.path })
        .from(pagesTable)
        .groupBy(pagesTable.path)
        .having(
          and(
            sql`max(case when ${pagesTable.body} != '' and (${pagesTable.minor} is null or ${pagesTable.minor} = 0) then ${pagesTable.revision} end) is not null`,
            sql`coalesce(max(case when ${pagesTable.body} = '' then ${pagesTable.revision} end), -1) < max(case when ${pagesTable.body} != '' and (${pagesTable.minor} is null or ${pagesTable.minor} = 0) then ${pagesTable.revision} end)`
          )
        )
        .as('active_pages')

  const [countResult, data] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)` })
      .from(countSubquery)
      .get(),
    db
      .select({
        path: pagesTable.path,
        title: pagesTable.title,
        revision: pagesTable.revision,
        message: pagesTable.message,
        updatedBy: pagesTable.updatedBy,
        updatedAt: pagesTable.updatedAt
      })
      .from(pagesTable)
      .where(whereClause)
      .orderBy(desc(pagesTable.updatedAt))
      .limit(limit)
      .offset(offset)
      .all()
  ])

  const result = { data, total: countResult?.count ?? 0 }
  event.waitUntil(useStorage('cache').setItem(cacheKey, result, { ttl: RECENT_PAGES_TTL }))
  setPublicCdnCacheHeaders(event, CDN_CACHE_TTL.recentList, { browser: BROWSER_CACHE_TTL.recentList })
  setWorkersCacheTags(event, getRecentPagesWorkersCacheTags())
  return result
})
