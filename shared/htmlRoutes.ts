const PRIVATE_PAGES = ['/forgot', '/profile', '/reply', '/reset', '/search', '/signin', '/signup', '/verify']

// HTML キャッシュでは配下のパスも保守的に除外する。Wiki のリンク検査とは範囲が異なる。
const PRIVATE_PAGE_PREFIXES = ['/admin', '/edit', ...PRIVATE_PAGES]
const APP_PAGES = new Set([
  ...PRIVATE_PAGES,
  '/privacy-policy',
  '/admin/backfill-comment-ast',
  '/admin/broken-links',
  '/admin/rebuild-page-search-fts',
  '/sitemap.xml',
  '/sitemap.txt',
  '/sitemap.html'
])

export function isAppPagePath(pathname: string) {
  const path = normalizePathname(pathname).replace(/\/$/, '')
  return APP_PAGES.has(path) || /^\/(?:api|edit)(?:\/|$)/.test(path)
}

export function isPrivateHtmlPath(pathname: string) {
  const normalized = normalizePathname(pathname)
  if (normalized === '/api' || normalized.startsWith('/api/') || normalized.startsWith('/_')) {
    return true
  }

  return PRIVATE_PAGE_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`))
}

function normalizePathname(pathname: string) {
  return pathname
    .split('/')
    .map((segment) => {
      try {
        return decodeURIComponent(segment)
      } catch {
        return segment
      }
    })
    .join('/')
    .toLowerCase()
}
