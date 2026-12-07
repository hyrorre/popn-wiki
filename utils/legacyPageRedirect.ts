// 旧 wiki のページ URL の転送先。サーバーの直接アクセスとクライアントのリンク遷移で同じ判定を使う。
// path はデコード済み（日本語のまま）で受け取り、デコード済みの転送先を返す。
export function legacyPageRedirectPath(path: string): string | null {
  if (path === '/start') {
    return '/'
  }

  const commentArchiveMatch = path.match(/^\/その他\/comment\/(.+)_\/(\d+)$/)
  if (commentArchiveMatch) {
    return `/その他/comment/${commentArchiveMatch[1]}/${commentArchiveMatch[2]}`
  }

  const difficultyLevelMatch = path.match(/^\/難易度表\/lv\d+\/(.+)$/i)
  if (difficultyLevelMatch) {
    return `/難易度表/${difficultyLevelMatch[1]}`
  }

  return null
}

export function decodeRedirectPath(path: string) {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}
