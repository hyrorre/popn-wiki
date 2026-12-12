import { sql } from 'drizzle-orm'
import { integer, sqliteTable, text, primaryKey, index } from 'drizzle-orm/sqlite-core'

export const usersTable = sqliteTable('users', {
  id: integer().primaryKey({ autoIncrement: true }),
  name: text().notNull(),
  email: text().notNull().unique(),
  password: text().notNull(),
  avatar: text(),
  createdAt: text().notNull(),
  updatedAt: text().notNull(),
  confirmed: integer().notNull().default(0),
  role: text().notNull().default('user'),
  authVersion: integer().notNull().default(0)
})

export const pagesTable = sqliteTable(
  'pages',
  {
    path: text().notNull(),
    title: text().notNull().default(''),
    revision: integer().notNull(),
    body: text().notNull(),
    message: text(),
    minor: integer(),
    createdAt: text().notNull(),
    updatedAt: text().notNull(),
    createdBy: integer().notNull(),
    updatedBy: integer().notNull(),
    bodyAst: text()
  },
  (table) => {
    return [
      primaryKey({ columns: [table.path, table.revision] }),
      index('pages_recent_all_idx')
        .on(table.updatedAt, table.path, table.revision)
        .where(sql`${table.body} != ''`),
      index('pages_recent_major_idx')
        .on(table.updatedAt, table.path, table.revision)
        .where(sql`${table.body} != '' AND (${table.minor} IS NULL OR ${table.minor} = 0)`),
      index('pages_major_path_idx')
        .on(table.path, table.revision)
        .where(sql`${table.body} != '' AND (${table.minor} IS NULL OR ${table.minor} = 0)`),
      index('pages_deleted_path_idx')
        .on(table.path, table.revision)
        .where(sql`${table.body} = ''`),
      index('pages_latest_path_idx')
        .on(table.path, table.revision, table.title)
        .where(sql`${table.body} != ''`)
    ]
  }
)

// id=1 の1行。cursor が NULL のときだけ検索に FTS を使用する。
export const pageSearchStateTable = sqliteTable('page_search_fts_state', {
  id: integer().primaryKey(),
  cursor: text()
})

export const commentsTable = sqliteTable(
  'comments',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    path: text().notNull(),
    body: text().notNull(),
    bodyAst: text(),
    replyTo: integer(),
    userId: integer().notNull(),
    createdAt: text().notNull(),
    updatedAt: text().notNull(),
    deletedAt: text()
  },
  (table) => {
    return [
      index('comments_reply_idx').on(table.replyTo, table.path, table.deletedAt),
      index('comments_user_recent_idx').on(table.userId, table.createdAt),
      index('comments_roots_recent_idx')
        .on(table.path, table.createdAt, table.id)
        .where(sql`${table.deletedAt} IS NULL AND ${table.replyTo} IS NULL`),
      index('comments_recent_idx')
        .on(table.createdAt, table.path, table.id, table.userId)
        .where(sql`${table.deletedAt} IS NULL`),
      index('comments_path_recent_idx')
        .on(table.path, table.createdAt, table.id)
        .where(sql`${table.deletedAt} IS NULL`),
      index('comments_path_id_idx')
        .on(table.path, table.id)
        .where(sql`${table.deletedAt} IS NULL`)
    ]
  }
)

export const rateLimitsTable = sqliteTable(
  'rate_limits',
  {
    key: text().primaryKey(),
    count: integer().notNull(),
    expiresAt: integer().notNull()
  },
  (table) => [index('rate_limits_expiry_idx').on(table.expiresAt)]
)

export const tokensTable = sqliteTable('tokens', {
  id: integer().primaryKey({ autoIncrement: true }),
  userId: integer().notNull(),
  token: text().notNull().unique(),
  type: text().notNull(), // 'verification', 'reset'
  expiresAt: integer().notNull() // timestamp
})
