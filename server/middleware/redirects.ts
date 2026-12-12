import { CDN_CACHE_TTL, setPublicCdnCacheHeaders } from '~/server/utils/cacheHeaders'
import { resolveLegacyRoute } from '~/utils/legacyPageRedirect'

export default defineEventHandler((event) => {
  const { pathname, search } = getRequestURL(event)
  const route = resolveLegacyRoute(pathname, search, event.method)
  if (!route) return

  // 廃止済みのスクリプトを未作成の Wiki ページとして SSR しない。
  if (route.kind === 'gone') {
    setResponseStatus(event, 410, 'Gone')
    setResponseHeader(event, 'Content-Type', 'text/plain; charset=utf-8')
    return 'Gone'
  }

  // 転送は Workers Cache にだけ保存し、ブラウザには残さない。
  setPublicCdnCacheHeaders(event, CDN_CACHE_TTL.legacyRedirect)
  return sendRedirect(event, route.target, 301)
})
