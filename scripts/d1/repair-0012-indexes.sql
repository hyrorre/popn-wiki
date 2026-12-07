-- 0012_optimize_comment_and_recent_reads.sql のインデックスを、未作成のものだけ作成する。
-- 本番D1では 0012 の一部（pages_deleted_path_idx）だけが適用され、残りが欠けていた。
-- 何度実行しても安全（IF NOT EXISTS）。既存データは変更しない。
--
--   bunx wrangler d1 execute popn-wiki-db --remote --file scripts/d1/repair-0012-indexes.sql
CREATE INDEX IF NOT EXISTS `comments_reply_idx` ON `comments` (`reply_to`,`path`,`deleted_at`);
CREATE INDEX IF NOT EXISTS `comments_user_recent_idx` ON `comments` (`user_id`,`created_at`);
CREATE INDEX IF NOT EXISTS `comments_roots_recent_idx` ON `comments` (`path`,`created_at`,`id`) WHERE "comments"."deleted_at" IS NULL AND "comments"."reply_to" IS NULL;
CREATE INDEX IF NOT EXISTS `pages_major_path_idx` ON `pages` (`path`,`revision`) WHERE "pages"."body" != '' AND ("pages"."minor" IS NULL OR "pages"."minor" = 0);
CREATE INDEX IF NOT EXISTS `pages_deleted_path_idx` ON `pages` (`path`,`revision`) WHERE "pages"."body" = '';
