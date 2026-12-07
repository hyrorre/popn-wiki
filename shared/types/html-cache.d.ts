declare module 'h3' {
  interface H3EventContext {
    /** 未ログイン向けの HTML として Workers Cache に載せる候補か（server/plugins/htmlCache.ts）。 */
    anonymousHtmlCache?: boolean
    /** SSR 中に参照した wiki ページの HTML キャッシュタグ（composables/useHtmlCacheTags.ts）。 */
    htmlCacheTags?: string[]
  }
}

export {}
