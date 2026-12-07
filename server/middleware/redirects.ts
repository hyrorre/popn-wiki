import { CDN_CACHE_TTL, setPublicCdnCacheHeaders } from '~/server/utils/cacheHeaders'
import { legacyImageRedirectPath } from '~/utils/legacyImage'
import { decodeRedirectPath, legacyPageRedirectPath } from '~/utils/legacyPageRedirect'

export default defineEventHandler((event) => {
  const { pathname, search } = getRequestURL(event)

  // 旧画像URLを、ファイル名とクエリを保持して画像APIへ転送する。
  // 旧ページURL（/start など）は Nuxt の SSR を起動せずにここで転送する。
  const pagePath = legacyPageRedirectPath(decodeRedirectPath(pathname))
  const target = legacyImageRedirectPath(pathname, search) ?? (pagePath ? encodeURI(pagePath) : null)
  if (target) {
    // 恒久的な転送なので Workers Cache とブラウザに保存させ、Worker の起動自体を減らす。
    setPublicCdnCacheHeaders(event, CDN_CACHE_TTL.legacyRedirect, { browser: 'same' })
    return sendRedirect(event, target, 301)
  }
})
