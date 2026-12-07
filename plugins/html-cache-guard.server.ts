import { hasUncacheableAsyncDataError } from '~/utils/htmlCacheability'

// SSR 中のデータ取得（本文・サイドバー・コメントなど）が失敗した HTML を、未ログイン向けにキャッシュしない。
// 失敗した部分が欠けたまま、purge されるまで最大24時間配信されてしまうため。
// app:rendered はレンダリング直後、キャッシュヘッダーを付ける Nitro の render:response より前に呼ばれる。
export default defineNuxtPlugin((nuxtApp) => {
  nuxtApp.hook('app:rendered', ({ ssrContext }) => {
    const event = ssrContext?.event
    if (event?.context.anonymousHtmlCache && hasUncacheableAsyncDataError(ssrContext?.payload._errors)) {
      event.context.anonymousHtmlCache = false
    }
  })
})
