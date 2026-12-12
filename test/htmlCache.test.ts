import { describe, expect, test } from 'bun:test'
import { createEvent } from 'h3'
import type { IncomingMessage as NodeIncomingMessage, ServerResponse as NodeServerResponse } from 'node:http'
import { IncomingMessage, ServerResponse } from 'node-mock-http'
import { ALL_DISCUSSIONS_TAG, HTML_CACHE_TAG, getDiscussionCacheTag, getHtmlPageCacheTag } from '../shared/cacheTags'
import { isPrivateHtmlPath } from '../shared/htmlRoutes'
import { applyAnonymousHtmlCacheHeaders, isAnonymousHtmlCacheCandidate } from '../server/utils/htmlCache'
import { getCommentMutationWorkersCacheTags, getPageMutationWorkersCacheTags } from '../server/utils/workersCache'

function createTestEvent(url: string, options: { method?: string; headers?: Record<string, string> } = {}) {
  const request = new IncomingMessage()
  request.method = options.method ?? 'GET'
  request.url = url
  request.headers = options.headers ?? {}
  const nodeRequest = request as unknown as NodeIncomingMessage
  const response = new ServerResponse(nodeRequest)

  return createEvent(nodeRequest, response as unknown as NodeServerResponse)
}

describe('anonymous HTML cache', () => {
  test('caches public wiki pages but never viewer-specific app routes', () => {
    for (const path of [
      '/',
      '/genre/popn',
      '/%E9%9B%A3%E6%98%93%E5%BA%A6%E8%A1%A8/lv50',
      '/privacy-policy',
      '/editor'
    ]) {
      expect(isPrivateHtmlPath(path)).toBe(false)
    }

    for (const path of [
      '/edit/genre/popn',
      '/edit',
      '/Edit/genre/popn',
      '/%65dit/genre/popn',
      '/profile',
      '/Profile',
      '/reply',
      '/search',
      '/Search',
      '/%73earch',
      '/signin',
      '/SignIn',
      '/signup',
      '/forgot',
      '/reset',
      '/Reset',
      '/verify',
      '/Verify',
      '/admin/broken-links',
      '/Admin/broken-links',
      '/%61dmin/broken-links',
      '/api',
      '/api/page',
      '/API/page',
      '/_nuxt/app.js'
    ]) {
      expect(isPrivateHtmlPath(path)).toBe(true)
    }
  })

  test('only anonymous GET and HEAD requests are candidates', () => {
    expect(isAnonymousHtmlCacheCandidate(createTestEvent('/genre/popn'), 'nuxt-session')).toBe(true)
    expect(isAnonymousHtmlCacheCandidate(createTestEvent('/genre/popn', { method: 'HEAD' }), 'nuxt-session')).toBe(true)
    expect(
      isAnonymousHtmlCacheCandidate(
        createTestEvent('/genre/popn', { headers: { cookie: '_ga=GA1.1.1' } }),
        'nuxt-session'
      )
    ).toBe(true)

    expect(isAnonymousHtmlCacheCandidate(createTestEvent('/genre/popn', { method: 'POST' }), 'nuxt-session')).toBe(
      false
    )
    expect(
      isAnonymousHtmlCacheCandidate(
        createTestEvent('/genre/popn', { headers: { cookie: '_ga=GA1.1.1; nuxt-session=sealed' } }),
        'nuxt-session'
      )
    ).toBe(false)
    expect(
      isAnonymousHtmlCacheCandidate(
        createTestEvent('/genre/popn', { headers: { authorization: 'Bearer token' } }),
        'nuxt-session'
      )
    ).toBe(false)
    expect(isAnonymousHtmlCacheCandidate(createTestEvent('/edit/genre/popn'), 'nuxt-session')).toBe(false)
  })

  test('marks successful HTML as CDN-cacheable with page tags and keeps browsers from storing it', () => {
    const headers: Record<string, string> = {
      'content-type': 'text/html;charset=utf-8',
      'Cache-Control': 'no-store',
      'Cloudflare-CDN-Cache-Control': 'no-store',
      'CDN-Cache-Control': 'no-store'
    }
    const tags = [getHtmlPageCacheTag('genre/popn'), getHtmlPageCacheTag('sidebar'), getHtmlPageCacheTag('sidebar')]

    expect(applyAnonymousHtmlCacheHeaders(headers, { statusCode: 200, hasSetCookie: false, tags })).toBe(true)
    expect(headers).toEqual({
      'content-type': 'text/html;charset=utf-8',
      'cache-control': 'no-store',
      'cloudflare-cdn-cache-control': 'public, max-age=86400',
      'cdn-cache-control': 'public, max-age=86400',
      'cache-tag': [HTML_CACHE_TAG, getHtmlPageCacheTag('genre/popn'), getHtmlPageCacheTag('sidebar')].join(',')
    })
  })

  test('extends the TTL only after 30 days with the sidebar tag and no discussion', () => {
    const page = getHtmlPageCacheTag('genre/popn')
    const tags = [page, getHtmlPageCacheTag('sidebar')]
    const daysAgo = (days: number) => new Date(Date.now() - days * 86400_000).toISOString()
    function cacheControl(updatedAt: string, dependencies = tags) {
      const headers: Record<string, string> = { 'content-type': 'text/html' }
      applyAnonymousHtmlCacheHeaders(headers, { statusCode: 200, hasSetCookie: false, tags: dependencies, updatedAt })
      return headers['cloudflare-cdn-cache-control']
    }

    expect(cacheControl(daysAgo(30))).toBe('public, max-age=259200')
    expect(cacheControl(daysAgo(29))).toBe('public, max-age=86400')
    expect(cacheControl('invalid')).toBe('public, max-age=86400')
    expect(cacheControl(daysAgo(31), [page])).toBe('public, max-age=86400')
    expect(cacheControl(daysAgo(31), [...tags, ALL_DISCUSSIONS_TAG])).toBe('public, max-age=86400')
  })

  test('does not cache errors, responses that set cookies, or non-HTML responses', () => {
    const html = () => ({ 'content-type': 'text/html', 'cloudflare-cdn-cache-control': 'no-store' })

    for (const [headers, response] of [
      [html(), { statusCode: 404, hasSetCookie: false, tags: [] }],
      [html(), { statusCode: 500, hasSetCookie: false, tags: [] }],
      [html(), { statusCode: 200, hasSetCookie: true, tags: [] }],
      [
        { ...html(), 'set-cookie': 'a=b' },
        { statusCode: 200, hasSetCookie: false, tags: [] }
      ],
      [
        { 'content-type': 'application/json', 'cloudflare-cdn-cache-control': 'no-store' },
        { statusCode: 200, hasSetCookie: false, tags: [] }
      ]
    ] as const) {
      const record: Record<string, string> = { ...headers }
      expect(applyAnonymousHtmlCacheHeaders(record, response)).toBe(false)
      expect(record['cloudflare-cdn-cache-control']).toBe('no-store')
    }
  })

  test('page and comment mutations purge the HTML that renders that page', () => {
    const pageTag = getHtmlPageCacheTag('genre/popn')

    expect(getPageMutationWorkersCacheTags('genre/popn')).toContain(pageTag)
    const commentTags = getCommentMutationWorkersCacheTags('genre/popn')
    expect(commentTags).toContain(getDiscussionCacheTag('genre/popn'))
    expect(commentTags).not.toContain(getDiscussionCacheTag('other'))
    expect(commentTags).not.toContain(pageTag)
    expect(getCommentMutationWorkersCacheTags('sidebar')).not.toContain(getHtmlPageCacheTag('sidebar'))
    // サイドバーは全ページの HTML に含まれ、全ページが sidebar のタグを持つ。
    expect(getPageMutationWorkersCacheTags('sidebar')).toContain(getHtmlPageCacheTag('sidebar'))
  })
})
