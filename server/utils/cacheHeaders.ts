import { setResponseHeader, type H3Event } from 'h3'

export const CDN_CACHE_TTL = {
  pageLatest: 60 * 60 * 24,
  pageRevision: 60 * 60 * 24 * 30,
  image: 60 * 60 * 24 * 30,
  commentList: 60 * 15,
  recentList: 60 * 10,
  sitemap: 60 * 60 * 24,
  // 未ログイン向けの wiki ページ HTML。更新時はタグで purge する。
  html: 60 * 60 * 24,
  stableHtml: 60 * 60 * 24 * 3,
  legacyRedirect: 60 * 60 * 24
} as const

// サイドバーの最近の編集・コメントは全ページで取得するため、同じ閲覧者の連続したページ移動ではブラウザに再利用させる。
export const BROWSER_CACHE_TTL = {
  recentList: 60
} as const

export function setPublicCdnCacheHeaders(
  event: H3Event,
  maxAge: number,
  options: { browser?: 'no-store' | 'same' | number; immutable?: boolean } = {}
) {
  const value = `public, max-age=${maxAge}${options.immutable ? ', immutable' : ''}`
  const browserValue =
    typeof options.browser === 'number'
      ? `public, max-age=${options.browser}`
      : options.browser === 'same'
        ? value
        : 'no-store'

  setResponseHeader(event, 'Cache-Control', browserValue)
  setResponseHeader(event, 'Cloudflare-CDN-Cache-Control', value)
  setResponseHeader(event, 'CDN-Cache-Control', value)
}

export function setNoStoreCacheHeaders(event: H3Event) {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  setResponseHeader(event, 'Cloudflare-CDN-Cache-Control', 'no-store')
  setResponseHeader(event, 'CDN-Cache-Control', 'no-store')
}
