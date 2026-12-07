import { getHtmlPageCacheTag } from '~/shared/cacheTags'

/**
 * SSR 中の HTML が依存する wiki ページを記録する。キャッシュした HTML にタグとして付き、
 * そのページが更新されたときに purge される。クライアントでは何もしない。
 */
export const useHtmlCacheTags = (paths: string[]) => {
  if (!import.meta.server) {
    return
  }

  const event = useRequestEvent()
  if (!event) {
    return
  }

  const tags = (event.context.htmlCacheTags ??= [])
  tags.push(...paths.map(getHtmlPageCacheTag))
}
