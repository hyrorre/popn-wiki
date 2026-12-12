import type { H3Event } from 'h3'
import { db } from '@nuxthub/db'
import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import { commentsTable } from '../db/schema'
import { parseBackfillCommentAstPayload } from './adminTaskPayload'
import { parseSafeMarkdown } from './markdown'
import { purgeCommentMutationExternalCaches } from './mutationCache'
import { MARKDOWN_RENDER_VERSION, MARKDOWN_TABLE_LAYOUT_VERSION } from '~/utils/markdown-security'

export async function backfillCommentAst(
  payload: Parameters<typeof parseBackfillCommentAstPayload>[0],
  event?: H3Event
) {
  const { limit, path } = parseBackfillCommentAstPayload(payload)
  const whereClause = path
    ? and(bodyAstIsOutdated(), isNull(commentsTable.deletedAt), eq(commentsTable.path, path), bodyIsNotEmpty())
    : and(bodyAstIsOutdated(), isNull(commentsTable.deletedAt), bodyIsNotEmpty())

  const comments = await db
    .select({
      id: commentsTable.id,
      path: commentsTable.path,
      body: commentsTable.body
    })
    .from(commentsTable)
    .where(whereClause)
    .orderBy(asc(commentsTable.id))
    .limit(limit)
    .all()

  const touchedPaths = new Set<string>()
  let updated = 0
  const failed: Array<{ id: number; message: string }> = []

  for (const comment of comments) {
    try {
      const { ast } = await parseSafeMarkdown(comment.body)
      // 解析中に編集・削除されたコメントや、別の処理が更新済みの AST はそのまま残す。
      const saved = await db
        .update(commentsTable)
        .set({ bodyAst: JSON.stringify(ast) })
        .where(and(eq(commentsTable.id, comment.id), eq(commentsTable.body, comment.body), whereClause))
        .returning({ id: commentsTable.id })
        .get()

      if (!saved) continue
      touchedPaths.add(comment.path)
      updated++
    } catch (error) {
      failed.push({
        id: comment.id,
        message: error instanceof Error ? error.message : String(error)
      })
    }
  }

  // 書き換えた AST はコメント一覧 API とページの HTML キャッシュに含まれるため、外部キャッシュを purge する。
  if (touchedPaths.size > 0) {
    await purgeCommentMutationExternalCaches(event, [...touchedPaths])
  }

  return { scanned: comments.length, updated, failed, touchedPaths: [...touchedPaths] }
}

function bodyIsNotEmpty() {
  return sql`${commentsTable.body} != ''`
}

// isMarkdownAstOutdated と同じ判定。CASE で順に評価し、不正な JSON を json_extract に渡さない。
function bodyAstIsOutdated() {
  const bodyAst = commentsTable.bodyAst
  return sql`CASE
    WHEN ${bodyAst} IS NULL OR json_valid(${bodyAst}) = 0 THEN 1
    WHEN json_type(${bodyAst}) != 'object' THEN 1
    WHEN json_type(${bodyAst}, '$.renderVersion') IS NOT 'integer'
      OR json_extract(${bodyAst}, '$.renderVersion') < ${MARKDOWN_RENDER_VERSION} THEN 1
    WHEN json_type(${bodyAst}, '$.tableLayoutVersion') IS NOT 'integer'
      OR json_extract(${bodyAst}, '$.tableLayoutVersion') < ${MARKDOWN_TABLE_LAYOUT_VERSION} THEN 1
    ELSE 0
  END = 1`
}
