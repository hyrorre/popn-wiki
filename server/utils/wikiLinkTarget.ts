import { isAppPagePath } from '~/shared/htmlRoutes'
import { legacyImageRedirectPath } from '~/utils/legacyImage'
import { legacyPageRedirectPath } from '~/utils/legacyPageRedirect'

function decodePath(path: string) {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

// ブラウザーと同様に、元の Wiki ページを基準に相対 URL を解決してから転送先を判定する。
export function resolveWikiLinkTarget(raw: string, page: URL, imageBase: URL, isImage: boolean) {
  const url = raw.trim()
  if (!url || url.startsWith('#') || url.startsWith('?')) return null
  let target: URL
  try {
    target = new URL(url, page)
  } catch {
    return null
  }

  const path = target.pathname
  const dedicatedImageBase = imageBase.origin !== page.origin || imageBase.pathname !== '/'
  if (target.origin === imageBase.origin && path.startsWith(imageBase.pathname) && (isImage || dedicatedImageBase)) {
    return { type: 'image', path: decodePath(path.slice(imageBase.pathname.length)) } as const
  }
  if (target.origin !== page.origin) return null

  const image = legacyImageRedirectPath(path) ?? path
  if (image.startsWith('/api/image/')) {
    return { type: 'image', path: decodePath(image.slice('/api/image/'.length)) } as const
  }
  if (isImage) return { type: 'image', path: null } as const
  if (isAppPagePath(path)) return null
  const redirected = legacyPageRedirectPath(path) ?? path
  return { type: 'internal', path: decodePath(redirected.slice(1)) || '/' } as const
}
