import { CDN_CACHE_TTL, setPublicCdnCacheHeaders } from '~/server/utils/cacheHeaders'
import { legacyImageRedirectPath } from '~/utils/legacyImage'
import { legacyPageRedirectPath } from '~/utils/legacyPageRedirect'

export default defineEventHandler((event) => {
  const { pathname, search } = getRequestURL(event)

  // 旧画像URLを、ファイル名とクエリを保持して画像APIへ転送する。
  // 旧ページURL（/start など）は Nuxt の SSR を起動せずにここで転送する。
  const target = legacyImageRedirectPath(pathname, search) ?? legacyPageRedirectPath(pathname)
  if (target) {
    // 恒久的な転送なので Workers Cache に保存し、Worker の起動自体を減らす。
    // ブラウザには保存させない。誤った転送を出しても、デプロイで Workers Cache ごと入れ替えれば直せるようにする。
    setPublicCdnCacheHeaders(event, CDN_CACHE_TTL.legacyRedirect, { browser: 'no-store' })
    return sendRedirect(event, target, 301)
  }
})
