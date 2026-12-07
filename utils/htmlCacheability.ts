/**
 * SSR 中の useFetch / useAsyncData のエラー（payload._errors）に、HTML をキャッシュしてはいけないものがあるか。
 * 存在しないページやサイドバーの 404 は意図した結果なのでキャッシュしてよい。
 * それ以外（D1 の一時的な障害による 5xx など）は、本文やコメントが欠けた HTML になるのでキャッシュしない。
 */
export function hasUncacheableAsyncDataError(errors: Record<string, unknown> | undefined) {
  return Object.values(errors ?? {}).some((error) => error != null && getErrorStatus(error) !== 404)
}

function getErrorStatus(error: unknown) {
  if (typeof error !== 'object' || error === null) {
    return undefined
  }

  const { statusCode, status } = error as { statusCode?: unknown; status?: unknown }
  const value = statusCode ?? status
  return typeof value === 'number' ? value : undefined
}
