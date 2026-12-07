import { deleteCookie, getCookie } from 'h3'
import { findActiveApiUser, syncApiUserSession } from '~/server/utils/authorization'

export default defineNitroPlugin(() => {
  sessionHooks.hook('fetch', async (session, event) => {
    if (!session.user) {
      // 過去に未ログインで発行された空の nuxt-session Cookie が残っている場合は Max-Age=0 で削除し、
      // 次のページ閲覧から匿名 HTML キャッシュの対象に戻す。
      const sessionCookieName = useRuntimeConfig(event).session?.name || 'nuxt-session'
      if (getCookie(event, sessionCookieName)) {
        deleteCookie(event, sessionCookieName, {
          path: '/',
          httpOnly: true,
          secure: true,
          sameSite: 'lax'
        })
      }
      return
    }

    const user = await findActiveApiUser(session.user.id, session.user.authVersion)
    if (!user) {
      delete session.user
      await clearUserSession(event)
      return
    }

    await syncApiUserSession(event, session.user, user)
    session.user = user
  })
})
