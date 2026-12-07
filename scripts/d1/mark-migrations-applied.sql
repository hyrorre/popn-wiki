-- 本番D1のマイグレーション管理テーブル（_hub_migrations）を、実際のスキーマに合わせて記録する。
-- 本番は 0000〜0012 がすべて適用済みなのに _hub_migrations が空のため、
-- `bun run db:migrate:remote` が 0000 から再適用しようとして失敗していた。
-- wrangler はファイル名（拡張子 .sql を含む）で適用済みかを判定する。
--
-- 必ず先に scripts/d1/repair-0012-indexes.sql を適用し、0012 を実際に適用済みにしてから実行すること。
-- 何度実行しても安全（INSERT OR IGNORE）。スキーマや既存データは変更しない。
--
--   bunx wrangler d1 execute popn-wiki-db --remote --file scripts/d1/mark-migrations-applied.sql
--   bunx wrangler d1 migrations list DB --remote   # 「No migrations to apply」になること
CREATE TABLE IF NOT EXISTS "_hub_migrations"(
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT UNIQUE,
  applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);
INSERT OR IGNORE INTO "_hub_migrations" (name) VALUES
  ('0000_dazzling_epoch.sql'),
  ('0001_huge_mariko_yashida.sql'),
  ('0002_wide_deathstrike.sql'),
  ('0003_petite_longshot.sql'),
  ('0004_strange_masked_marvel.sql'),
  ('0005_blushing_freak.sql'),
  ('0006_dizzy_legion.sql'),
  ('0007_cloudy_randall_flagg.sql'),
  ('0008_new_metal_master.sql'),
  ('0009_add_user_role.sql'),
  ('0010_add_page_search_fts.sql'),
  ('0011_add_auth_version.sql'),
  ('0012_optimize_comment_and_recent_reads.sql');
