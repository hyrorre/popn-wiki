import { db } from '@nuxthub/db'
import { sql } from 'drizzle-orm'
import { wikiPathSchema } from '~/shared/zod'
import { parseZodValue } from '~/server/utils/validation'
import { parseStrictIntegerQuery } from '~/server/utils/queryInteger'

// フラグメントはサーバーに送信されないため、リンク先が表示範囲外のときだけ親の位置を調べる。
export default defineEventHandler(async (event) => {
  const query = getQuery(event)
  const path = parseZodValue(query.path, wikiPathSchema, { message: 'Path is required.' })
  const id = parseStrictIntegerQuery(query.id, { minimum: 1 })
  // 旧データには新規投稿の深さ制限を超えた返信もある。UNION で循環を打ち切る。
  const [position] = await db.all<{ offset: number }>(sql`
    WITH RECURSIVE ancestors(id, reply_to, created_at) AS (
      SELECT id, reply_to, created_at FROM comments
      WHERE id = ${id} AND path = ${path} AND deleted_at IS NULL
      UNION
      SELECT p.id, p.reply_to, p.created_at
      FROM comments AS p JOIN ancestors AS a ON p.id = a.reply_to
      WHERE p.path = ${path} AND p.deleted_at IS NULL
    )
    SELECT (
      SELECT count(*) FROM comments AS newer
      WHERE newer.path = ${path} AND newer.reply_to IS NULL AND newer.deleted_at IS NULL
        AND (newer.created_at, newer.id) > (root.created_at, root.id)
    ) AS offset
    FROM ancestors AS root WHERE root.reply_to IS NULL
  `)
  if (!position) throw createError({ statusCode: 404, message: 'Comment not found.' })
  return position
})
