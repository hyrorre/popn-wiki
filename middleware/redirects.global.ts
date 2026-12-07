import { parseURL } from 'ufo'
import { legacyImageRedirectPath } from '~/utils/legacyImage'
import { decodeRedirectPath, legacyPageRedirectPath } from '~/utils/legacyPageRedirect'

// 直接アクセスは server/middleware/redirects.ts が SSR 前に転送する。ここはクライアント内のリンク遷移用。
export default defineNuxtRouteMiddleware((to) => {
  const path = to.path

  const pagePath = legacyPageRedirectPath(decodeRedirectPath(path))
  if (pagePath) {
    return navigateTo(pagePath, { redirectCode: 301 })
  }

  // /score/start/*.{png,jpg,gif,webp} or /_media/score/start/*.* -> /api/image/*
  const imagePath = legacyImageRedirectPath(path, parseURL(to.fullPath).search)
  if (imagePath) {
    if (import.meta.server) {
      return navigateTo(imagePath, { external: true, redirectCode: 301 })
    }
    // navigateTo(external) stops the app scope before leaving, which drops head styles such as
    // nuxt-ui-colors. The browser's back/forward cache then restores that broken page, so leave
    // the current page intact and let the browser load the image.
    window.location.assign(imagePath)
    return abortNavigation()
  }
})
