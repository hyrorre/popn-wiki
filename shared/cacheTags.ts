// Workers Cache のタグはサーバー（purge）と SSR 中の Vue コンポーネント（付与）の両方で使うため shared に置く。

/** キャッシュしたすべての HTML に付けるタグ。全 HTML をまとめて purge するときに使う。 */
export const HTML_CACHE_TAG = 'popn-wiki:html'

const HTML_PAGE_TAG_PREFIX = 'popn-wiki:html:page:'

/** HTML がこの wiki ページの内容に依存していることを表すタグ。ページの更新時に purge する。 */
export function getHtmlPageCacheTag(path: string) {
  return `${HTML_PAGE_TAG_PREFIX}${getPathTagKey(path)}`
}

/** パスを Cache-Tag に使える短い ASCII 文字列にする（タグの長さと文字種の制限を避ける）。 */
export function getPathTagKey(path: string) {
  return fnv1a32(path)
}

function fnv1a32(value: string) {
  let hash = 0x811c9dc5
  const bytes = new TextEncoder().encode(value)

  for (const byte of bytes) {
    hash ^= byte
    hash = Math.imul(hash, 0x01000193)
  }

  return (hash >>> 0).toString(36)
}
