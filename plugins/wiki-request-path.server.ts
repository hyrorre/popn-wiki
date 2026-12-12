// h3 が復号した %3F を Nitro がクエリ区切りと解釈し、%25 を再エンコードする。
// nuxt:router より前に元のリクエストから SSR とハイドレーションの URL を揃える。
export default defineNuxtPlugin({
  name: 'wiki-request-path',
  order: -30,
  setup(nuxtApp) {
    const context = nuxtApp.ssrContext
    if (!context || context.error) return
    const { pathname, search } = useRequestURL()
    if (!/%(?:3f|25)/i.test(pathname)) return
    context.url = pathname + search
    nuxtApp.payload.path = context.url
  }
})
