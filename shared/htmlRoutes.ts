// 閲覧者やクエリで内容が変わる、または個人の情報を含むアプリのルート。HTML は共有キャッシュに載せない。
const PRIVATE_PAGE_PREFIXES = [
  '/admin',
  '/edit',
  '/forgot',
  '/profile',
  '/reply',
  '/reset',
  '/search',
  '/signin',
  '/signup',
  '/verify'
]

export function isPrivateHtmlPath(pathname: string) {
  const normalized = normalizePathnameForPrivateCheck(pathname)
  if (normalized === '/api' || normalized.startsWith('/api/') || normalized.startsWith('/_')) {
    return true
  }

  return PRIVATE_PAGE_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`))
}

function normalizePathnameForPrivateCheck(pathname: string) {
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
