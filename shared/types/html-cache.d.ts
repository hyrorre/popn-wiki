declare module 'h3' {
  interface H3EventContext {
    /** 未ログイン向けの HTML として Workers Cache に載せる候補か（server/plugins/htmlCache.ts）。 */
    anonymousHtmlCache?: boolean
    /** SSR 中に参照した wiki ページの HTML キャッシュタグ（composables/useHtmlCacheTags.ts）。 */
    htmlCacheTags?: string[]
    /** 保存期間を延長できる本文の最終更新日時。 */
    htmlPageUpdatedAt?: string
  }
}

export {}
