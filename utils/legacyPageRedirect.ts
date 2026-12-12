import { isPrivateHtmlPath } from '~/shared/htmlRoutes'
import { legacyImageRedirectPath } from './legacyImage'

type LegacyRoute = { kind: 'page' | 'file'; target: string } | { kind: 'gone' }

export function resolveLegacyRoute(path: string, search: string, method = 'GET'): LegacyRoute | null {
  const image = legacyImageRedirectPath(path, search)
  if (image) return { kind: 'file', target: image }

  const page = legacyPageRedirectPath(path)
  if (page) return { kind: 'page', target: page }

  if (method !== 'GET' && method !== 'HEAD') return null
  if (path === '/feed.php' || path === '/lib/exe/taskrunner.php') return { kind: 'gone' }
  if (path === '/sitemap.txt' || path === '/sitemap.html') return { kind: 'file', target: '/sitemap.xml' }

  if (!search || path === '/sitemap.xml' || !isLegacyWikiQuery(search) || isPrivateHtmlPath(path)) return null

  // 転送先は同じサイトのページに限定し、URL の区切り文字を含むページ名も保持する。
  const segments = path.split('/').slice(1).map(decodeSegment)
  if (
    !path.startsWith('/') ||
    (path !== '/' && !segments[0]) ||
    segments.some((part) => part === '.' || part === '..' || part.includes('\\') || part.startsWith('/'))
  ) {
    return null
  }

  return { kind: 'page', target: `/${segments.map(encodeURIComponent).join('/')}` }
}

// 旧 DokuWiki の索引とメディア管理画面だけを対象にする。
// ID 生成の「?名前」、検索条件、未知のキーや重複キーが混ざった URL はそのまま扱う。
function isLegacyWikiQuery(search: string) {
  const params = new URLSearchParams(search)
  if (params.size === 1 && params.get('idx')) return true
  if (params.get('do') !== 'media') return false

  const allowed = new Set(['do', 'ns', 'tab_files', 'tab_details', 'image'])
  for (const key of params.keys()) {
    if (!allowed.delete(key)) return false
  }
  return true
}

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
