import { parseURL } from 'ufo'
import { resolveLegacyRoute } from '~/utils/legacyPageRedirect'

// 直接アクセスは server/middleware/redirects.ts が SSR 前に処理する。
export default defineNuxtRouteMiddleware((to) => {
  if (import.meta.server) return

  const route = resolveLegacyRoute(to.path, parseURL(to.fullPath).search)
  if (!route) return
  if (route.kind === 'page') {
    return navigateTo({ path: route.target, hash: to.hash })
  }

  // 画像、サイトマップ、廃止済みスクリプトの応答はブラウザに任せる。
  // navigateTo(external) は離脱前にスタイルを破棄し、履歴から復元した画面が崩れる。
  window.location.assign(route.kind === 'gone' ? to.path : route.target)
  return abortNavigation()
})
