import { blob } from '@nuxthub/blob'
import { getRequestURL, type H3Event } from 'h3'
import { CDN_CACHE_TTL, setPublicCdnCacheHeaders } from './cacheHeaders'

// h3 が %3F 以降をクエリ扱いして一覧 API に振り分ける場合もある。
// 元のパスを両方のルートで使い、復号と検証は blob.serve に一度だけ任せる。
export function getImagePathname(event: H3Event) {
  const prefix = '/api/image/'
  const path = getRequestURL(event).pathname
  return path.startsWith(prefix) ? path.slice(prefix.length) : ''
}

export async function serveImage(event: H3Event, pathname: string) {
  const body = await blob.serve(event, pathname)
  setPublicCdnCacheHeaders(event, CDN_CACHE_TTL.image, { browser: 'same', immutable: true })
  return body
}
