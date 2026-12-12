import type { H3Event } from 'h3'
import { invalidateRecentCommentsCache } from '~/server/utils/recentCommentsCache'
import { invalidateRecentPagesCache } from '~/server/utils/recentPagesCache'
import {
  getCommentMutationPurgePrefixes,
  getPageMutationPurgePrefixes,
  purgeCdnByPrefixes
} from '~/server/utils/cfCachePurge'
import {
  getCommentMutationWorkersCachePurgeOptions,
  getPageMutationWorkersCachePurgeOptions,
  purgeWorkersCache
} from '~/server/utils/workersCache'

type CacheInvalidationOperation = {
  name: string
  run: () => Promise<unknown>
}

const recentPages = { name: 'recent pages cache', run: invalidateRecentPagesCache }
const recentComments = { name: 'recent comments cache', run: invalidateRecentCommentsCache }
const RETRY_DELAY_MS = 1100
const retryAt = new Map<CacheInvalidationOperation, number>()

// 応答のないキャッシュが、既に保存済みの投稿の応答を止めないようにする。
async function waitForInvalidation(event: H3Event, work: Promise<boolean>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      event.waitUntil(work)
      console.warn('[MutationCache] Continuing slow cache invalidation in the background.')
      resolve(false)
    }, 1000)
  })
  try {
    return await Promise.race([work, deadline])
  } finally {
    clearTimeout(timer)
  }
}

export function invalidatePageMutationCaches(event: H3Event, path: string) {
  return invalidateMutationCaches(event, [recentPages, recentComments], () =>
    runBestEffortCacheInvalidations('PageMutationExternalCache', [
      {
        name: 'Workers Cache',
        run: () => purgeWorkersCache(event, getPageMutationWorkersCachePurgeOptions(path))
      },
      { name: 'CDN cache', run: () => purgeCdnByPrefixes(getPageMutationPurgePrefixes()) }
    ])
  )
}

export function invalidateCommentMutationCaches(
  event: H3Event,
  path: string | string[],
  mutation: 'create' | 'update' | 'delete' | 'author'
) {
  return invalidateMutationCaches(event, mutation === 'update' ? [] : [recentComments], () =>
    purgeCommentMutationExternalCaches(event, path)
  )
}

export async function purgeCommentMutationExternalCaches(event: H3Event | undefined, paths: string | string[]) {
  return runBestEffortCacheInvalidations('CommentExternalCache', [
    {
      name: 'Workers Cache',
      run: () => purgeWorkersCache(event, getCommentMutationWorkersCachePurgeOptions(paths))
    },
    { name: 'CDN cache', run: () => purgeCdnByPrefixes(getCommentMutationPurgePrefixes()) }
  ])
}

export async function runBestEffortCacheInvalidations(
  scope: string,
  operations: CacheInvalidationOperation[]
): Promise<boolean> {
  const results = await Promise.allSettled(operations.map(async (operation) => operation.run()))
  const failures = collectCacheInvalidationFailures(operations, results)

  if (failures.length > 0) {
    console.warn(`[${scope}] Cache invalidation did not fully succeed: ${failures.join('; ')}`)
    return false
  }

  return true
}

// DB は確定済み。内部キャッシュの障害でも外部の purge を実行し、投稿の再送を誘発しない。
async function invalidateMutationCaches(
  event: H3Event,
  recent: CacheInvalidationOperation[],
  purge: () => Promise<boolean>
) {
  // 予約済みのキーへの追加書き込みは、再試行までの間隔を縮めるので予約分にまとめる。
  const active = recent.filter((op) => !retryAt.has(op))
  const results = await Promise.all(
    active.map((op) => {
      const work = runBestEffortCacheInvalidations('RecentCache', [op]).then((success) => {
        // 応答期限後に成功した場合も、その書き込みから次の KV 更新まで間隔を空ける。
        if (success && retryAt.has(op)) retryAt.set(op, Date.now() + RETRY_DELAY_MS)
        return success
      })
      return waitForInvalidation(event, work)
    })
  )
  const failed = active.filter((op, i) => !results[i] && !retryAt.has(op))
  if (failed.length) {
    // 同じ Worker で続いた同一 KV キーの失敗は、書き込み間隔を空けて一度だけ再試行する。
    for (const op of failed) retryAt.set(op, Date.now() + RETRY_DELAY_MS)
    event.waitUntil(retryRecentCaches(failed, purge))
  }
  const external = await waitForInvalidation(event, purge())
  return external && active.length === recent.length && results.every(Boolean)
}

async function retryRecentCaches(operations: CacheInvalidationOperation[], purge: () => Promise<boolean>) {
  for (;;) {
    const remaining = Math.max(...operations.map((op) => retryAt.get(op) ?? 0)) - Date.now()
    if (remaining <= 0) break
    await new Promise((resolve) => setTimeout(resolve, remaining))
  }
  for (const op of operations) retryAt.delete(op)
  await runBestEffortCacheInvalidations('RecentCacheRetry', operations)
  // 失効の合間に古い一覧が再キャッシュされた可能性がある。
  await purge()
}

function collectCacheInvalidationFailures(
  operations: CacheInvalidationOperation[],
  results: PromiseSettledResult<unknown>[]
) {
  return results.flatMap((result, index) => {
    if (result.status === 'rejected') {
      return [`${operations[index]?.name}: ${getErrorMessage(result.reason)}`]
    }

    return result.value === false ? [operations[index]?.name ?? 'unknown'] : []
  })
}

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
