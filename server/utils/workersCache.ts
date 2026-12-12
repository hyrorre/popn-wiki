import { setResponseHeader, type H3Event } from 'h3'
import { ALL_DISCUSSIONS_TAG, getDiscussionCacheTag, getHtmlPageCacheTag, getPathTagKey } from '~/shared/cacheTags'

type WorkersCachePurgeOptions =
  | {
      tags?: string[]
      pathPrefixes?: string[]
      purgeEverything?: never
    }
  | {
      purgeEverything: true
      tags?: never
      pathPrefixes?: never
    }

type WorkersCachePurgeResult = {
  success?: boolean
  errors?: { message?: string }[]
}

type WorkersCacheSelectivePurgeOptions = {
  tags?: string[]
  pathPrefixes?: string[]
}

type WorkersCacheExecutionContext = {
  cache?: {
    purge: (options: WorkersCachePurgeOptions) => Promise<WorkersCachePurgeResult | undefined>
  }
}

const API_PAGE_TAG = 'popn-wiki:api:page'
const API_PAGE_LATEST_TAG_PREFIX = 'popn-wiki:api:page:latest:'
const API_PAGE_REVISION_TAG_PREFIX = 'popn-wiki:api:page:revision:'
const API_SITEMAP_TAG = 'popn-wiki:api:sitemap'
const API_RECENT_PAGES_TAG = 'popn-wiki:api:page:recent'
const API_RECENT_COMMENTS_TAG = 'popn-wiki:api:comment:recent'
const PAGE_MUTATION_PATH_PREFIXES = ['/api/page', '/api/sitemap', '/api/comment/recent', '/sitemap.xml']
// Workers Cache の purge は 1 回 100 件まで。最近のコメント用に 1 件残す。
const MAX_DISCUSSION_PURGE_TAGS = 99

export function setWorkersCacheTags(event: H3Event, tags: string[]) {
  const normalizedTags = normalizeWorkersCacheTags(tags)
  if (normalizedTags.length === 0) {
    return
  }

  setResponseHeader(event, 'Cache-Tag', normalizedTags.join(','))
}

export async function purgeWorkersCacheByTags(event: H3Event, tags: string[]): Promise<boolean> {
  return purgeWorkersCache(event, { tags })
}

/**
 * Workers Cache を purge する。event はリクエスト外（Nitro task など）では省略でき、
 * その場合は cloudflare:workers の cache API だけを使う。
 */
export async function purgeWorkersCache(
  event: H3Event | undefined,
  options: WorkersCacheSelectivePurgeOptions
): Promise<boolean> {
  const normalizedOptions = normalizeWorkersCachePurgeOptions(options)
  if (!normalizedOptions.tags?.length && !normalizedOptions.pathPrefixes?.length) {
    return true
  }

  const cache = await getWorkersCache(event)
  if (!cache) {
    console.warn('[WorkersCachePurge] Purge API is unavailable in both cloudflare:workers and the execution context.')
    return false
  }

  try {
    const result = await cache.purge(normalizedOptions)
    if (result?.success === false) {
      console.warn(`[WorkersCachePurge] Purge returned success=false: ${formatPurgeErrors(result.errors)}`)
      return false
    }

    return true
  } catch (error) {
    console.warn(`[WorkersCachePurge] Failed to purge Workers Cache: ${getErrorMessage(error)}`)
    return false
  }
}

export function getPageResponseWorkersCacheTags(path: string, revision?: number) {
  const pathKey = getPathTagKey(path)

  if (revision !== undefined) {
    return [API_PAGE_TAG, `${API_PAGE_REVISION_TAG_PREFIX}${pathKey}:${revision}`]
  }

  return [API_PAGE_TAG, getLatestPageWorkersCacheTag(path)]
}

export function getSitemapWorkersCacheTags() {
  return [API_SITEMAP_TAG]
}

export function getPageMutationWorkersCacheTags(path: string) {
  return [
    getLatestPageWorkersCacheTag(path),
    getHtmlPageCacheTag(path),
    API_SITEMAP_TAG,
    API_RECENT_PAGES_TAG,
    API_RECENT_COMMENTS_TAG
  ]
}

export function getPageMutationWorkersCachePurgeOptions(path: string) {
  return {
    tags: getPageMutationWorkersCacheTags(path),
    pathPrefixes: PAGE_MUTATION_PATH_PREFIXES
  }
}

export function getRecentPagesWorkersCacheTags() {
  return [API_RECENT_PAGES_TAG]
}

export function getCommentListWorkersCacheTags(path: string) {
  return [ALL_DISCUSSIONS_TAG, getDiscussionCacheTag(path)]
}

export function getRecentCommentsWorkersCacheTags() {
  return [API_RECENT_COMMENTS_TAG]
}

export function getCommentMutationWorkersCacheTags(paths: string | string[]) {
  const tags = new Set<string>()
  for (const path of typeof paths === 'string' ? [paths] : paths) {
    tags.add(getDiscussionCacheTag(path))
    if (tags.size > MAX_DISCUSSION_PURGE_TAGS) return [ALL_DISCUSSIONS_TAG, API_RECENT_COMMENTS_TAG]
  }
  return [...tags, API_RECENT_COMMENTS_TAG]
}

export function getCommentMutationWorkersCachePurgeOptions(paths: string | string[]) {
  // pathPrefixes と tags は OR 条件。/api/comment 全体を指定すると無関係なページの一覧も消える。
  return { tags: getCommentMutationWorkersCacheTags(paths) }
}

function getLatestPageWorkersCacheTag(path: string) {
  return `${API_PAGE_LATEST_TAG_PREFIX}${getPathTagKey(path)}`
}

export function normalizeWorkersCacheTags(tags: string[]) {
  return [...new Set(tags.filter(isValidWorkersCacheTag))]
}

function normalizeWorkersCachePurgeOptions(options: WorkersCacheSelectivePurgeOptions) {
  const tags = normalizeWorkersCacheTags(options.tags ?? [])
  const pathPrefixes = [...new Set((options.pathPrefixes ?? []).filter(isValidWorkersCachePathPrefix))]

  return {
    ...(tags.length > 0 ? { tags } : {}),
    ...(pathPrefixes.length > 0 ? { pathPrefixes } : {})
  }
}

function isValidWorkersCacheTag(tag: string) {
  return /^[!-~]{1,1024}$/.test(tag)
}

function isValidWorkersCachePathPrefix(pathPrefix: string) {
  return pathPrefix.startsWith('/') && !/[?#]/.test(pathPrefix)
}

function getWorkersCacheExecutionContext(event: H3Event | undefined) {
  return (event?.context.cloudflare as { context?: WorkersCacheExecutionContext } | undefined)?.context
}

async function getWorkersCache(event: H3Event | undefined) {
  try {
    const workersModule = (await import('cloudflare:workers')) as unknown as {
      cache?: WorkersCacheExecutionContext['cache']
    }
    if (workersModule.cache?.purge) {
      return workersModule.cache
    }
  } catch {
    // Local runtimes may not expose the newly released module API yet.
  }

  return getWorkersCacheExecutionContext(event)?.cache
}

function formatPurgeErrors(errors: WorkersCachePurgeResult['errors']) {
  return (
    errors
      ?.map((error) => error.message)
      .filter(Boolean)
      .join('; ') || 'Unknown error'
  )
}

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
