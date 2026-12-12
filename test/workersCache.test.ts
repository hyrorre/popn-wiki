import { describe, expect, spyOn, test } from 'bun:test'
import { ALL_DISCUSSIONS_TAG, getDiscussionCacheTag } from '../shared/cacheTags'
import { createEvent } from 'h3'
import type { IncomingMessage as NodeIncomingMessage, ServerResponse as NodeServerResponse } from 'node:http'
import { IncomingMessage, ServerResponse } from 'node-mock-http'
import {
  getCommentListWorkersCacheTags,
  getCommentMutationWorkersCachePurgeOptions,
  getPageMutationWorkersCacheTags,
  getPageMutationWorkersCachePurgeOptions,
  getPageResponseWorkersCacheTags,
  getRecentCommentsWorkersCacheTags,
  getRecentPagesWorkersCacheTags,
  getSitemapWorkersCacheTags,
  purgeWorkersCache,
  purgeWorkersCacheByTags
} from '../server/utils/workersCache'

function createTestEvent() {
  const request = new IncomingMessage()
  request.method = 'POST'
  request.url = '/api/page'
  const nodeRequest = request as unknown as NodeIncomingMessage
  const response = new ServerResponse(nodeRequest)

  return createEvent(nodeRequest, response as unknown as NodeServerResponse)
}

describe('Workers Cache', () => {
  test('page mutations invalidate every page-title-dependent response', () => {
    const path = 'genre/popn'
    const mutationTags = getPageMutationWorkersCacheTags(path)
    const latestPageTag = getPageResponseWorkersCacheTags(path)[1]!

    expect(mutationTags).toContain(latestPageTag)
    expect(mutationTags).toContain(getSitemapWorkersCacheTags()[0]!)
    expect(mutationTags).toContain(getRecentPagesWorkersCacheTags()[0]!)
    expect(mutationTags).toContain(getRecentCommentsWorkersCacheTags()[0]!)
  })

  test('purges normalized tags through the Cloudflare execution context', async () => {
    const event = createTestEvent()
    let receivedTags: string[] | undefined
    event.context.cloudflare = {
      context: {
        cache: {
          async purge(options: { tags?: string[] }) {
            receivedTags = options.tags
            return { success: true }
          }
        }
      }
    }

    const success = await purgeWorkersCacheByTags(event, ['tag-a', 'tag-a', 'invalid tag', 'tag-b'])

    expect(success).toBe(true)
    expect(receivedTags).toEqual(['tag-a', 'tag-b'])
  })

  test('page mutations also purge cacheable page-related paths', async () => {
    const event = createTestEvent()
    let receivedOptions: { tags?: string[]; pathPrefixes?: string[] } | undefined
    event.context.cloudflare = {
      context: {
        cache: {
          async purge(options: { tags?: string[]; pathPrefixes?: string[] }) {
            receivedOptions = options
            return { success: true }
          }
        }
      }
    }

    const options = getPageMutationWorkersCachePurgeOptions('genre/popn')
    const success = await purgeWorkersCache(event, options)

    expect(success).toBe(true)
    expect(receivedOptions?.tags).toEqual(options.tags)
    expect(receivedOptions?.pathPrefixes).toEqual(['/api/page', '/api/sitemap', '/api/comment/recent', '/sitemap.xml'])
  })

  test('comment mutations purge just the affected discussions and recent comments', async () => {
    const event = createTestEvent()
    let receivedOptions: { tags?: string[]; pathPrefixes?: string[] } | undefined
    event.context.cloudflare = {
      context: {
        cache: {
          async purge(options: { tags?: string[]; pathPrefixes?: string[] }) {
            receivedOptions = options
            return { success: true }
          }
        }
      }
    }

    const options = getCommentMutationWorkersCachePurgeOptions(['genre/popn', 'genre/popn', 'series/ac'])
    const success = await purgeWorkersCache(event, options)

    expect(success).toBe(true)
    expect(receivedOptions).toEqual({
      tags: [
        getDiscussionCacheTag('genre/popn'),
        getDiscussionCacheTag('series/ac'),
        ...getRecentCommentsWorkersCacheTags()
      ]
    })
  })

  test('falls back to all discussions only when the distinct tags exceed the purge limit', () => {
    const paths = Array.from({ length: 99 }, (_, index) => `discussion/${index}`)
    const selective = getCommentMutationWorkersCachePurgeOptions([...paths, paths[0]!])
    expect(selective.tags).toHaveLength(100)
    expect(selective.tags).not.toContain(ALL_DISCUSSIONS_TAG)
    const broad = getCommentMutationWorkersCachePurgeOptions([...paths, 'other'])
    expect(broad).toEqual({ tags: [ALL_DISCUSSIONS_TAG, ...getRecentCommentsWorkersCacheTags()] })
    expect(getCommentListWorkersCacheTags('other')).toContain(ALL_DISCUSSIONS_TAG)
  })

  test('purges through the cloudflare:workers module when no request event is available', async () => {
    // Nitro task などリクエスト外の呼び出し。ローカルには cloudflare:workers が無いので失敗として報告する。
    const warning = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await purgeWorkersCache(undefined, getCommentMutationWorkersCachePurgeOptions(['genre/popn']))).toBe(false)
    } finally {
      warning.mockRestore()
    }
  })
})
