import { ALL_DISCUSSIONS_TAG, getDiscussionCacheTag, getHtmlPageCacheTag } from '~/shared/cacheTags'

/**
 * SSR 中の HTML が依存する wiki ページを記録する。キャッシュした HTML にタグとして付き、
 * そのページが更新されたときに purge される。クライアントでは何もしない。
 */
export const useHtmlCacheTags = (path: string, options?: { discussion: boolean; updatedAt?: string }) => {
  if (!import.meta.server) {
    return
  }

  const event = useRequestEvent()
  if (!event) {
    return
  }

  const tags = (event.context.htmlCacheTags ??= [])
  tags.push(getHtmlPageCacheTag(path))
  if (options?.discussion) {
    tags.push(ALL_DISCUSSIONS_TAG, getDiscussionCacheTag(path))
  } else if (options?.updatedAt) {
    event.context.htmlPageUpdatedAt = options.updatedAt
  }
}
