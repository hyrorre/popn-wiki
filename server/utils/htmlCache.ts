import { getCookie, getRequestHeader, getRequestURL, type H3Event } from 'h3'
import { HTML_CACHE_TAG } from '~/shared/cacheTags'
import { CDN_CACHE_TTL } from '~/server/utils/cacheHeaders'
import { normalizeWorkersCacheTags } from '~/server/utils/workersCache'

// 閲覧者やクエリで内容が変わる、または個人の情報を含むアプリのルート。HTML は共有キャッシュに載せない。
const PRIVATE_PAGE_PREFIXES = [
  '/admin',
  '/edit',
  '/forgot',
  '/profile',
  '/reply',
  '/reset',
  '/search',
  '/signin',
  '/signup',
  '/verify'
]

type ResponseHeaderRecord = Record<string, string | number | string[] | undefined>

export function isPrivateHtmlPath(pathname: string) {
  const normalized = normalizePathnameForPrivateCheck(pathname)
  if (normalized === '/api' || normalized.startsWith('/api/') || normalized.startsWith('/_')) {
    return true
  }

  return PRIVATE_PAGE_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`))
}

function normalizePathnameForPrivateCheck(pathname: string) {
  return pathname
    .split('/')
    .map((segment) => {
      try {
        return decodeURIComponent(segment)
      } catch {
        return segment
      }
    })
    .join('/')
    .toLowerCase()
}

/**
 * 未ログインの閲覧で、HTML を Workers Cache に載せてよいリクエストか。
 * セッション Cookie があるリクエストは、ログイン中の表示を含む可能性があるので対象外。
 */
export function isAnonymousHtmlCacheCandidate(event: H3Event, sessionCookieName: string) {
  if (event.method !== 'GET' && event.method !== 'HEAD') {
    return false
  }

  if (getCookie(event, sessionCookieName) || getRequestHeader(event, 'authorization')) {
    return false
  }

  return !isPrivateHtmlPath(getRequestURL(event).pathname)
}

/**
 * レンダリング結果が共有キャッシュに載せられる HTML なら、CDN 向けのキャッシュヘッダーとタグを設定する。
 * ブラウザには従来どおり保存させない（ログイン後の再訪で古い表示が残らないようにする）。
 */
export function applyAnonymousHtmlCacheHeaders(
  headers: ResponseHeaderRecord,
  response: { statusCode?: number; hasSetCookie: boolean; tags: readonly string[] }
) {
  if ((response.statusCode ?? 200) !== 200 || response.hasSetCookie || getHeader(headers, 'set-cookie') !== undefined) {
    return false
  }

  if (!String(getHeader(headers, 'content-type') ?? '').includes('text/html')) {
    return false
  }

  const cdnCacheControl = `public, max-age=${CDN_CACHE_TTL.html}`
  setHeader(headers, 'cache-control', 'no-store')
  setHeader(headers, 'cloudflare-cdn-cache-control', cdnCacheControl)
  setHeader(headers, 'cdn-cache-control', cdnCacheControl)
  setHeader(headers, 'cache-tag', normalizeWorkersCacheTags([HTML_CACHE_TAG, ...response.tags]).join(','))
  return true
}

function getHeader(headers: ResponseHeaderRecord, name: string) {
  const key = Object.keys(headers).find((header) => header.toLowerCase() === name)
  return key === undefined ? undefined : headers[key]
}

function setHeader(headers: ResponseHeaderRecord, name: string, value: string) {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) {
      Reflect.deleteProperty(headers, key)
    }
  }

  headers[name] = value
}
