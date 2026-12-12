import { sql, type SQLWrapper } from 'drizzle-orm'

// SQLite の lower() は ASCII だけが対象。検索語に含まれる全角英字なども
// 文字ごとに揃え、索引の再構築中やコメント検索でも混在表記を検索できるようにする。
export function lowerSearchText(column: SQLWrapper, normalizedTerms: string[]) {
  const pairs: [string, string][] = []
  for (const lower of new Set(normalizedTerms.join(''))) {
    if (lower.charCodeAt(0) < 128) continue
    const upper = lower.toUpperCase()
    if (upper === lower || [...upper].length !== 1 || upper.toLowerCase() !== lower) continue
    pairs.push([upper, lower])
  }

  let text = sql`lower(${column})`
  // 長い置換の入れ子は libSQL のパーサー上限に達するので、文字の種類が多いときだけ順に処理する。
  if (pairs.length > 10) {
    const upper = pairs.map(([c]) => c).join('')
    const lower = pairs.map(([, c]) => c).join('')
    return sql`(
      WITH RECURSIVE fold(i, value) AS (
        VALUES (0, ${text})
        UNION ALL
        SELECT i + 1, replace(value, substr(${upper}, i + 1, 1), substr(${lower}, i + 1, 1))
        FROM fold WHERE i < ${pairs.length}
      )
      SELECT value FROM fold WHERE i = ${pairs.length}
    )`
  }
  for (const [upper, lower] of pairs) {
    // D1 のバインド数上限を超えないよう、SQL に直接埋め込むのは整数のコードポイントだけにする。
    const from = sql.raw(String(upper.codePointAt(0)))
    const to = sql.raw(String(lower.codePointAt(0)))
    text = sql`replace(${text}, char(${from}), char(${to}))`
  }
  return text
}
