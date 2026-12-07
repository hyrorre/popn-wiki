import { deleteCookie, getCookie } from 'h3'

// nuxt-auth-utils の useUserSession().fetch() は SSR 内部で /api/_auth/session を呼ぶ際、
// 内部レスポンスの Set-Cookie を元の HTML レスポンスへ転送しない。
// 空の nuxt-session Cookie を持つ閲覧者が未キャッシュページを開いた場合にもブラウザから
// Cookie を確実に削除できるよう、SSR 側のセッション取得結果を見て元のレスポンスに Max-Age=0 を付ける。
export default defineNuxtPlugin(() => {
  const event = useRequestEvent()
  if (!event || event.context.anonymousHtmlCache) {
    return
  }

  const sessionCookieName = useRuntimeConfig(event).session?.name || 'nuxt-session'
  if (!getCookie(event, sessionCookieName)) {
    return
  }

  const { session } = useUserSession()
  // fetch() が一時エラーで失敗したとき（null）は誤削除を避け、取得に成功して user が無い場合だけ削除する。
  if (session.value !== null && !session.value.user) {
    deleteCookie(event, sessionCookieName, {
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'lax'
    })
  }
})
