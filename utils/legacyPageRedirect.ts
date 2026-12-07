// 旧 wiki のページ URL の転送先。サーバーの直接アクセスとクライアントのリンク遷移で同じ判定を使う。
// path はエンコード済み（リクエストの URL）でもデコード済み（アプリ内リンク）でもよい。
// セグメントごとにデコードして判定し、転送先はセグメントごとにエンコードして返す。
// パス全体をデコードしてから encodeURI すると、`%23`（#）や `%3F`（?）がフラグメントやクエリに化けるため。
export function legacyPageRedirectPath(path: string): string | null {
  const segments = path.split('/').slice(1).map(decodeSegment)
  const target = legacyPageRedirectSegments(segments)

  return target ? `/${target.map(encodeURIComponent).join('/')}` : null
}

function legacyPageRedirectSegments(segments: string[]): string[] | null {
  if (segments.length === 1 && segments[0] === 'start') {
    return []
  }

  // /その他/comment/{名前}_/{番号} → /その他/comment/{名前}/{番号}
  const last = segments.at(-1)
  const name = segments.at(-2)
  if (
    segments[0] === 'その他' &&
    segments[1] === 'comment' &&
    segments.length >= 4 &&
    last !== undefined &&
    /^\d+$/.test(last) &&
    name !== undefined &&
    name.length > 1 &&
    name.endsWith('_')
  ) {
    return [...segments.slice(0, -2), name.slice(0, -1), last]
  }

  // /難易度表/lv{N}/{ページ} → /難易度表/{ページ}
  if (segments[0] === '難易度表' && /^lv\d+$/i.test(segments[1] ?? '') && segments.slice(2).join('/') !== '') {
    return [segments[0], ...segments.slice(2)]
  }

  return null
}

function decodeSegment(segment: string) {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}
