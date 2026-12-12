import { db } from '@nuxthub/db'
import { aliasedTable, and, desc, eq, gt, notExists, sql } from 'drizzle-orm'
import { pagesTable } from '../db/schema'
import { isMissingPageSearchIndex, isPageSearchIndexError } from '../utils/pageSearchIndex'
import { searchQuerySchema } from '~/shared/zod'
import { parseZodQuery } from '~/server/utils/validation'
import { lowerSearchText } from '~/server/utils/searchTerms'

type SearchMatchType = 'title' | 'path' | 'body'
type SnippetType = SearchMatchType

type LatestPage = {
  path: string
  title: string
  revision: number
  body: string
  updatedAt: string
}

type SearchResultItem = {
  path: string
  title: string
  revision: number
  updatedAt: string
  matchTypes: SearchMatchType[]
  snippet: string
  snippetType: SnippetType
  score: number
}

type SearchResult = {
  total: number
  items: SearchResultItem[]
}

type FtsPageSearchRow = LatestPage & {
  rank: number
}

const MIN_FTS_TERM_LENGTH = 3

export default defineEventHandler(async (event) => {
  const { q, page, limit } = parseZodQuery(event, searchQuerySchema)
  const terms = splitTerms(q)
  const result = await readSearchResult(terms, page, limit)

  return {
    query: q,
    page,
    limit,
    total: result.total,
    items: result.items
  }
})

async function readSearchResult(terms: string[], page: number, limit: number): Promise<SearchResult> {
  if (canUsePageFts(terms)) {
    try {
      return await readPageFtsSearchResult(terms, page, limit)
    } catch (error) {
      if (!isPageSearchIndexError(error)) {
        throw error
      }

      if (isMissingPageSearchIndex(error)) {
        console.warn('[Search] page_search_fts table is missing. Falling back to legacy page search.')
      } else {
        console.warn('[Search] page_search_fts query failed. Falling back to legacy page search.')
      }
    }
  }

  return readLegacySearchResult(terms, page, limit)
}

async function readPageFtsSearchResult(terms: string[], page: number, limit: number): Promise<SearchResult> {
  const ftsQuery = buildFtsQuery(terms)
  const offset = (page - 1) * limit
  const [countResult] = await db.all<{ total: number }>(sql`
    SELECT (SELECT count(*) FROM page_search_fts WHERE page_search_fts MATCH ${ftsQuery}) AS total
    FROM page_search_fts_state
    WHERE id = 1 AND cursor IS NULL
  `)
  if (!countResult) return readLegacySearchResult(terms, page, limit)
  const total = Number(countResult.total)

  if (total === 0) {
    return { total: 0, items: [] }
  }

  const rows = await db.all<FtsPageSearchRow>(sql`
    SELECT
      path,
      title,
      CAST(revision AS INTEGER) AS revision,
      body,
      updated_at AS updatedAt,
      bm25(page_search_fts, 6.0, 8.0, 1.0, 0.0, 0.0) AS rank
    FROM page_search_fts
    WHERE page_search_fts MATCH ${ftsQuery}
    ORDER BY rank, updated_at DESC
    LIMIT ${limit}
    OFFSET ${offset}
  `)

  return {
    total,
    items: rows
      .map((entry) => buildSearchResult(entry, terms, false))
      .filter((entry): entry is SearchResultItem => entry !== null)
  }
}

async function readLegacySearchResult(terms: string[], page: number, limit: number): Promise<SearchResult> {
  const total = await countLatestVisiblePages(terms)

  if (total === 0) {
    return { total: 0, items: [] }
  }

  const latestPages = await readLatestVisiblePages(terms, {
    limit,
    offset: (page - 1) * limit
  })
  const items = latestPages
    .map((entry) => buildSearchResult(entry, terms))
    .filter((entry): entry is SearchResultItem => entry !== null)

  return {
    total,
    items
  }
}

async function countLatestVisiblePages(terms: string[]) {
  const newerRevision = aliasedTable(pagesTable, 'newer_revision_count')
  const result = await db
    .select({ total: sql<number>`count(*)` })
    .from(pagesTable)
    .where(buildLatestVisiblePageCondition(terms, newerRevision))
    .get()

  return Number(result?.total ?? 0)
}

async function readLatestVisiblePages(terms: string[], pagination: { limit: number; offset: number }) {
  const newerRevision = aliasedTable(pagesTable, 'newer_revision')

  return db
    .select({
      path: pagesTable.path,
      title: pagesTable.title,
      revision: pagesTable.revision,
      body: pagesTable.body,
      updatedAt: pagesTable.updatedAt
    })
    .from(pagesTable)
    .where(buildLatestVisiblePageCondition(terms, newerRevision))
    .orderBy(desc(buildLegacySearchScore(terms)), desc(pagesTable.updatedAt), pagesTable.path)
    .limit(pagination.limit)
    .offset(pagination.offset)
    .all()
}

function buildLatestVisiblePageCondition(terms: string[], newerRevision: typeof pagesTable) {
  return and(
    sql`${pagesTable.body} != ''`,
    notExists(
      db
        .select({ one: sql`1` })
        .from(newerRevision)
        .where(and(eq(newerRevision.path, pagesTable.path), gt(newerRevision.revision, pagesTable.revision)))
    ),
    sql`NOT EXISTS (
      SELECT 1 FROM json_each(${JSON.stringify(terms)}) AS search_terms
      WHERE instr(${lowerSearchText(pagesTable.title, terms)}, search_terms.value) = 0
        AND instr(${lowerSearchText(pagesTable.path, terms)}, search_terms.value) = 0
        AND instr(${lowerSearchText(pagesTable.body, terms)}, search_terms.value) = 0
    )`
  )
}

function buildLegacySearchScore(terms: string[]) {
  // Match calculateScore before pagination; JSON keeps the number of D1 bindings bounded.
  const title = lowerSearchText(
    sql`coalesce(nullif(${pagesTable.title}, ''), CASE
    WHEN ${pagesTable.path} = '/' THEN 'Home'
    ELSE substr(${pagesTable.path}, length(rtrim(${pagesTable.path}, replace(${pagesTable.path}, '/', ''))) + 1)
  END)`,
    terms
  )
  return sql<number>`(
    SELECT coalesce(sum(
      CASE WHEN instr(${title}, search_terms.value) > 0 THEN 40 ELSE 0 END
      + CASE WHEN instr(${title}, search_terms.value) = 1 THEN 10 ELSE 0 END
      + CASE WHEN instr(${lowerSearchText(pagesTable.path, terms)}, search_terms.value) > 0 THEN 30 ELSE 0 END
      + CASE WHEN instr(${lowerSearchText(pagesTable.path, terms)}, search_terms.value) = 1
          OR instr(${lowerSearchText(pagesTable.path, terms)}, '/' || search_terms.value) > 0 THEN 10 ELSE 0 END
      + CASE WHEN instr(${lowerSearchText(pagesTable.body, terms)}, search_terms.value) > 0 THEN 10 ELSE 0 END
    ), 0)
    FROM json_each(${JSON.stringify(terms)}) AS search_terms
  )`
}

function splitTerms(query: string) {
  return query.trim().split(/\s+/).filter(Boolean).map(normalizeText)
}

function normalizeText(value: string) {
  return value.toLocaleLowerCase('ja-JP')
}

function buildSearchResult(page: LatestPage, terms: string[], requireExactMatch = true): SearchResultItem | null {
  const title = page.title || (page.path === '/' ? 'Home' : page.path.split('/').pop() || page.path)
  const normalizedTitle = normalizeText(title)
  const normalizedPath = normalizeText(page.path)
  const normalizedBody = normalizeText(page.body)

  const allTermsMatched = terms.every((term) => {
    return normalizedTitle.includes(term) || normalizedPath.includes(term) || normalizedBody.includes(term)
  })

  if (requireExactMatch && !allTermsMatched) {
    return null
  }

  const titleMatched = terms.some((term) => normalizedTitle.includes(term))
  const pathMatched = terms.some((term) => normalizedPath.includes(term))
  const bodyMatched = terms.some((term) => normalizedBody.includes(term))

  const matchTypes = [
    ...(titleMatched ? (['title'] as const) : []),
    ...(pathMatched ? (['path'] as const) : []),
    ...(bodyMatched ? (['body'] as const) : [])
  ]
  const resolvedMatchTypes: SearchMatchType[] = matchTypes.length > 0 ? matchTypes : ['body']

  const snippetType: SnippetType = titleMatched ? 'title' : pathMatched ? 'path' : 'body'

  const snippetSource = snippetType === 'title' ? title : snippetType === 'path' ? page.path : page.body

  return {
    path: page.path,
    title,
    revision: page.revision,
    updatedAt: page.updatedAt,
    matchTypes: resolvedMatchTypes,
    snippet: createSnippet(snippetSource, terms),
    snippetType,
    score: calculateScore({
      title: normalizedTitle,
      path: normalizedPath,
      body: normalizedBody,
      terms
    })
  }
}

function createSnippet(source: string, terms: string[]) {
  const text = source.replace(/\s+/g, ' ').trim()

  if (!text) {
    return ''
  }

  const normalized = normalizeText(text)
  const firstIndex = terms.reduce((best, term) => {
    const index = normalized.indexOf(term)
    if (index === -1) {
      return best
    }

    return best === -1 ? index : Math.min(best, index)
  }, -1)

  if (firstIndex === -1 || text.length <= 140) {
    return text.slice(0, 140)
  }

  const start = Math.max(0, firstIndex - 50)
  const end = Math.min(text.length, firstIndex + 90)

  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
}

function calculateScore({ title, path, body, terms }: { title: string; path: string; body: string; terms: string[] }) {
  let score = 0

  for (const term of terms) {
    if (title.includes(term)) {
      score += 40
      if (title.startsWith(term)) {
        score += 10
      }
    }

    if (path.includes(term)) {
      score += 30
      if (path.startsWith(term) || path.includes(`/${term}`)) {
        score += 10
      }
    }

    if (body.includes(term)) {
      score += 10
    }
  }

  return score
}

function canUsePageFts(terms: string[]) {
  return terms.every((term) => Array.from(term).length >= MIN_FTS_TERM_LENGTH)
}

function buildFtsQuery(terms: string[]) {
  return terms.map(quoteFtsPhrase).join(' AND ')
}

function quoteFtsPhrase(value: string) {
  return `"${value.replace(/"/g, '""')}"`
}
