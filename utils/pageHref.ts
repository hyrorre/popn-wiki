// DB と route.params はデコード済み。URL を組み立てるときだけ各セグメントをエンコードする。
export function pageHref(path: string) {
  return '/' + path.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/')
}

export function editPageHref(path: string) {
  return '/edit' + pageHref(path)
}

export function pagePathFromParams(path: string | string[] | undefined) {
  return (Array.isArray(path) ? path.join('/') : path)?.trim() || '/'
}
