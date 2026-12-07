export default defineNuxtPlugin((nuxtApp) => {
  const { ready, user } = useUserSession()
  const { restoreAuthUiHint, syncAuthUiHint } = useAuthUiHint()

  // ハイドレーション直前までは SSR と同じ DOM を保ち、マウント直後に表示専用ヒントを反映する。
  nuxtApp.hook('app:mounted', () => {
    if (ready.value || user.value) {
      syncAuthUiHint(user.value)
    } else {
      restoreAuthUiHint()
    }

    watch(
      [ready, user],
      ([isReady, currentUser]) => {
        if (currentUser) {
          syncAuthUiHint(currentUser)
        } else if (isReady) {
          syncAuthUiHint(null)
        }
      },
      { immediate: true }
    )
  })
})
