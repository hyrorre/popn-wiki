import { db } from '@nuxthub/db'
import { and, eq, sql } from 'drizzle-orm'
import { pageSearchStateTable } from '../db/schema'
import { parseRebuildPageSearchPayload } from './adminTaskPayload'
import { pageSearchFtsTable } from './pageRevision'

export type RebuildPageSearchIndexOptions = {
  reset?: boolean
  limit?: number
  cursor?: string
}

export type RebuildPageSearchIndexResult = {
  scanned: number
  indexed: number
  done: boolean
  reset: boolean
  nextCursor?: string
  skipped?: string
}

export async function rebuildPageSearchIndex(
  options: RebuildPageSearchIndexOptions = {}
): Promise<RebuildPageSearchIndexResult> {
  const { limit, cursor: requestedCursor, reset } = parseRebuildPageSearchPayload(options)
  const cursor = reset ? undefined : requestedCursor

  try {
    if (!cursor) {
      await db
        .insert(pageSearchStateTable)
        .values({ id: 1, cursor: '' })
        .onConflictDoUpdate({ target: pageSearchStateTable.id, set: { cursor: '' } })
      if (reset) await ensurePageSearchIndex()
    }

    // 先読みするのは処理範囲だけ。削除済みのパスも古い索引の除去対象に含める。
    const paths = await db.all<{ path: string }>(sql`
      SELECT DISTINCT path FROM pages
      ${cursor ? sql`WHERE path > ${cursor}` : sql``}
      ORDER BY path LIMIT ${limit + 1}
    `)
    const done = paths.length <= limit
    const nextCursor = done ? undefined : paths[limit - 1]?.path
    // 別タブから以前の cursor が送られても、処理範囲や進捗を書き換えない。
    const range = sql`EXISTS (
        SELECT 1 FROM page_search_fts_state WHERE id = 1 AND cursor = ${cursor ?? ''}
      )
      ${cursor ? sql`AND path > ${cursor}` : sql``}
      ${nextCursor ? sql`AND path <= ${nextCursor}` : sql``}`
    const latestEntries = sql`
      SELECT path, title, body, revision, updated_at
      FROM pages
      WHERE ${range} AND body != ''
        AND NOT EXISTS (
          SELECT 1 FROM pages AS newer
          WHERE newer.path = pages.path AND newer.revision > pages.revision
        )
    `

    // 通常の保存と同様に削除と登録を同じトランザクションで行い、その中で最新版を選ぶ。
    const [, indexed, progress] = await db.batch([
      db.delete(pageSearchFtsTable).where(range),
      db.insert(pageSearchFtsTable).select(latestEntries).returning({ path: pageSearchFtsTable.path }),
      // 中断・再開や別タブからの古い要求があっても、先頭から連続した分だけを公開する。
      db
        .update(pageSearchStateTable)
        .set({ cursor: nextCursor ?? null })
        .where(and(eq(pageSearchStateTable.id, 1), eq(pageSearchStateTable.cursor, cursor ?? '')))
        .returning({ id: pageSearchStateTable.id })
    ])

    if (!progress.length) {
      return {
        scanned: 0,
        indexed: 0,
        done: false,
        reset,
        skipped: '再構築の進捗が一致しません。最初から実行してください。'
      }
    }

    return {
      scanned: Math.min(paths.length, limit),
      indexed: indexed.length,
      done,
      reset,
      ...(nextCursor ? { nextCursor } : {})
    }
  } catch (error) {
    if (isMissingPageSearchIndex(error)) {
      return { scanned: 0, indexed: 0, done: false, reset, skipped: 'page_search_fts table is missing' }
    }

    if (isPageSearchIndexError(error)) {
      return { scanned: 0, indexed: 0, done: false, reset, skipped: getErrorMessage(error) }
    }

    throw error
  }
}

async function ensurePageSearchIndex() {
  await db.run(sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS page_search_fts USING fts5(
      path,
      title,
      body,
      revision UNINDEXED,
      updated_at UNINDEXED,
      tokenize = 'trigram'
    )
  `)
}

export function isMissingPageSearchIndex(error: unknown) {
  const message = getErrorMessage(error)
  return message.includes('page_search_fts') && message.includes('no such table')
}

export function isPageSearchIndexError(error: unknown) {
  return getErrorMessage(error).includes('page_search_fts')
}

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
