import { defineEventHandler, getCookie, getRequestURL } from 'h3'
import { setNoStoreCacheHeaders } from '~/server/utils/cacheHeaders'

// nuxt-auth-utils の GET /api/_auth/session は Cookie が無いときも h3 の useSession() で
// 空の nuxt-session Cookie を新規発行してしまう。未ログインの閲覧者に空 Cookie が付くと、
// 2ページ目以降の未キャッシュページが匿名 HTML キャッシュ対象外（BYPASS）になるため、
// Cookie が無いときは useSession() を呼ばずに空オブジェクトを返す。
export default defineEventHandler((event) => {
  if (event.method !== 'GET' && event.method !== 'HEAD') {
    return
  }

  if (getRequestURL(event).pathname !== '/api/_auth/session') {
    return
  }

  const sessionCookieName = useRuntimeConfig(event).session?.name || 'nuxt-session'
  if (getCookie(event, sessionCookieName)) {
    return
  }

  setNoStoreCacheHeaders(event)
  return {}
})
