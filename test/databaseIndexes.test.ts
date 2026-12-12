import { Database } from 'bun:sqlite'
import { afterAll, describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'

const database = new Database(':memory:')
const migrations = new URL('../server/db/migrations/', import.meta.url)
for (const file of readdirSync(migrations)
  .filter((file) => file.endsWith('.sql'))
  .sort()) {
  database.exec(readFileSync(new URL(file, migrations), 'utf8'))
}
afterAll(() => database.close())

function plan(sql: string) {
  return (database.query(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>)
    .map((row) => row.detail)
    .join('\n')
}

describe('migrated database lookup indexes', () => {
  test('normalizes legacy paths together and rejects ambiguous histories before moving data', () => {
    const existing = new Database(':memory:')
    const migration = readFileSync(new URL('0014_normalize_wiki_paths.sql', migrations), 'utf8')
    try {
      existing.exec(`
        CREATE TABLE pages (path TEXT, revision INTEGER, PRIMARY KEY (path, revision));
        CREATE TABLE comments (path TEXT);
        CREATE VIRTUAL TABLE page_search_fts USING fts5(path);
        INSERT INTO pages VALUES ('/', 1), ('/old', 1), ('/old', 2), ('old', 3);
        INSERT INTO comments VALUES ('/old');
        INSERT INTO page_search_fts VALUES ('/old');
      `)
      expect(() => existing.exec(migration)).toThrow(/wiki_path_collision/)
      expect(existing.query('SELECT path FROM comments').get()).toEqual({ path: '/old' })
      existing.exec("DELETE FROM pages WHERE path = 'old'")
      existing.exec("INSERT INTO comments VALUES ('old')")
      expect(() => existing.exec(migration)).toThrow(/wiki_path_collision/)
      existing.exec("DELETE FROM comments WHERE path = 'old'")
      for (const whitespace of [' ', '\u00a0', '\u1680', '\u2002', '\u2028', '\u202f', '\u205f', '\u3000', '\ufeff']) {
        existing.query('INSERT INTO comments VALUES (?)').run('/' + whitespace + 'name')
        expect(() => existing.exec(migration)).toThrow(/wiki_path_collision/)
        expect(existing.query('SELECT path FROM pages WHERE revision = 2').get()).toEqual({ path: '/old' })
        existing.query('DELETE FROM comments WHERE path = ?').run('/' + whitespace + 'name')
      }
      existing.exec(migration)
      expect(existing.query('SELECT path FROM pages ORDER BY path').values()).toEqual([['/'], ['old'], ['old']])
      expect(existing.query('SELECT path FROM comments').get()).toEqual({ path: 'old' })
      expect(existing.query('SELECT path FROM page_search_fts').get()).toEqual({ path: 'old' })
    } finally {
      existing.close()
    }
  })

  test('only enables FTS immediately for a fresh database', () => {
    const state = 'SELECT cursor FROM page_search_fts_state WHERE id = 1'
    expect(database.query(state).get()).toEqual({ cursor: null })
    const existing = new Database(':memory:')
    try {
      existing.exec("CREATE TABLE pages (path TEXT); INSERT INTO pages VALUES ('existing')")
      existing.exec(readFileSync(new URL('0013_page_search_state.sql', migrations), 'utf8'))
      expect(existing.query(state).get()).toEqual({ cursor: '' })
    } finally {
      existing.close()
    }
  })

  test('reply lookup supports both visible children and traversal through deleted ancestors', () => {
    for (const condition of ['', ' AND deleted_at IS NULL', " AND path = 'target' AND deleted_at IS NULL"]) {
      const details = plan(`SELECT id FROM comments WHERE reply_to = 1${condition}`)
      expect(details).toContain('SEARCH comments USING COVERING INDEX comments_reply_idx (reply_to=')
      expect(details).not.toContain('AUTOMATIC')
    }
  })

  test('comment tree traversal follows the reply index instead of building an automatic index', () => {
    // GET /api/comment の再帰CTEと同じ形。インデックスが無いとSQLiteは実行ごとに
    // comments 全件から一時インデックスを作り、1回で全コメント分の rows read が発生する。
    const details = plan(`with "tree" as (
        select "id", "path", "body", "body_ast", "reply_to", "user_id", "created_at", "updated_at",
          0 as "depth", "created_at" as "rootCreatedAt"
        from "comments"
        where ("comments"."id" in (
          select "id" from "comments"
          where ("comments"."path" = 'target' and "comments"."reply_to" is null and "comments"."deleted_at" is null)
          order by "comments"."created_at" desc limit 20 offset 0
        ) and "comments"."deleted_at" is null)
        union all
        select "comments"."id", "comments"."path", "comments"."body", "comments"."body_ast", "comments"."reply_to",
          "comments"."user_id", "comments"."created_at", "comments"."updated_at",
          tree.depth + 1 as "depth", tree.rootCreatedAt as "rootCreatedAt"
        from "comments" inner join tree on "comments"."reply_to" = tree.id
        where ("comments"."deleted_at" is null and tree.depth < 100)
        limit 5001
      )
      select "tree"."id", "users"."name", "parent_profiles"."name"
      from "tree"
      left join "users" on "tree"."user_id" = "users"."id"
      left join "comments" "parent_comments" on "tree"."reply_to" = "parent_comments"."id"
      left join "users" "parent_profiles" on "parent_comments"."user_id" = "parent_profiles"."id"
      order by tree.rootCreatedAt desc, "tree"."created_at" asc`)

    expect(details).toContain('SEARCH comments USING INDEX comments_reply_idx (reply_to=?)')
    expect(details).toContain('comments_roots_recent_idx')
    expect(details).not.toContain('AUTOMATIC')
  })

  test('the production repair script recreates every 0012 index idempotently', () => {
    const repair = readFileSync(new URL('../scripts/d1/repair-0012-indexes.sql', import.meta.url), 'utf8')
    const migration = readFileSync(new URL('0012_optimize_comment_and_recent_reads.sql', migrations), 'utf8')
    const indexNames = (sql: string) => [...sql.matchAll(/CREATE INDEX (?:IF NOT EXISTS )?`([^`]+)`/g)].map((m) => m[1])

    expect(indexNames(repair).sort()).toEqual(indexNames(migration).sort())
    expect(repair).not.toMatch(/CREATE INDEX `/)
    // 既に全インデックスがある状態で再実行してもエラーにならない。
    expect(() => database.exec(repair)).not.toThrow()
  })

  test('the production migration-table repair records existing migration files idempotently', () => {
    const repair = readFileSync(new URL('../scripts/d1/mark-migrations-applied.sql', import.meta.url), 'utf8')
    const files = readdirSync(migrations).filter((file) => file.endsWith('.sql'))
    const recorded = [...repair.matchAll(/\('(\d{4}_[^']+\.sql)'\)/g)].flatMap((m) => (m[1] ? [m[1]] : []))

    // wrangler は migrations_dir 直下のファイル名（.sql を含む）で適用済みかを判定する。
    expect(recorded.length).toBeGreaterThan(0)
    for (const name of recorded) {
      expect(files).toContain(name)
    }
    expect(recorded).toEqual([...recorded].sort())

    database.exec(repair)
    database.exec(repair)
    const rows = database.query('SELECT name FROM _hub_migrations ORDER BY id').all() as Array<{ name: string }>
    expect(rows.map((row) => row.name)).toEqual(recorded)
  })

  test('root pagination excludes replies in its ordered index', () => {
    const details = plan(`SELECT id FROM comments
      WHERE path = 'target' AND reply_to IS NULL AND deleted_at IS NULL
      ORDER BY created_at DESC LIMIT 20`)
    expect(details).toContain('comments_roots_recent_idx')
    expect(details).not.toContain('TEMP B-TREE')
  })

  test('participation lookup starts with the user and does not sort the entire comment table', () => {
    const details = plan('SELECT id, reply_to FROM comments WHERE user_id = 1 ORDER BY created_at DESC LIMIT 1000')
    expect(details).toContain('SEARCH comments USING INDEX comments_user_recent_idx (user_id=')
    expect(details).not.toContain('TEMP B-TREE')
  })

  test('newer major and deleted revisions use filtered path ranges', () => {
    const major = plan(`SELECT 1 FROM pages WHERE path = 'target' AND revision > 1
      AND body != '' AND (minor IS NULL OR minor = 0)`)
    const deleted = plan("SELECT 1 FROM pages WHERE path = 'target' AND revision > 1 AND body = ''")
    expect(major).toContain('pages_major_path_idx (path=? AND revision>?)')
    expect(deleted).toContain('pages_deleted_path_idx (path=? AND revision>?)')
  })
})
