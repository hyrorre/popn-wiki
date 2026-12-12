import { getRequestURL } from 'h3'
import { defineNitroPlugin, useRuntimeConfig } from 'nitropack/runtime'
import { CDN_CACHE_TTL } from '~/server/utils/cacheHeaders'
import { applyAnonymousHtmlCacheHeaders, isAnonymousHtmlCacheCandidate } from '~/server/utils/htmlCache'

// 未ログインで見た wiki ページの HTML を Workers Cache に載せ、SSR（CPU 時間・KV・D1）を省く。
// キャッシュは wiki ページごとのタグで、ページやコメントの更新時に purge する（server/utils/workersCache.ts）。
export default defineNitroPlugin((nitroApp) => {
  nitroApp.hooks.hook('render:before', ({ event }) => {
    const sessionCookieName = useRuntimeConfig(event).session?.name || 'nuxt-session'
    if (!isAnonymousHtmlCacheCandidate(event, sessionCookieName)) {
      return
    }

    event.context.anonymousHtmlCache = true
    // nuxt-auth-utils はこの値があると SSR でセッションを読まず、ハイドレーション後にクライアントで取得する。
    // キャッシュした HTML をログイン中のユーザーが受け取っても、ログイン状態の表示に切り替わる。
    event.context.cache ??= { options: { maxAge: CDN_CACHE_TTL.html } }
  })

  nitroApp.hooks.hook('render:response', (response, { event }) => {
    if (!event.context.anonymousHtmlCache || !response.headers) {
      return
    }

    applyAnonymousHtmlCacheHeaders(response.headers, {
      statusCode: response.statusCode,
      hasSetCookie: event.node.res.hasHeader('set-cookie'),
      tags: event.context.htmlCacheTags ?? [],
      updatedAt: getRequestURL(event).search ? undefined : event.context.htmlPageUpdatedAt
    })
  })
})
