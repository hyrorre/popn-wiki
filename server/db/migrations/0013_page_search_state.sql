CREATE TABLE `page_search_fts_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`cursor` text
);
--> statement-breakpoint
-- 旧版の索引が空または一部だけ投入済みでも、再構築完了まで通常検索を使用する。
INSERT INTO page_search_fts_state (id, cursor)
SELECT 1, CASE WHEN EXISTS (SELECT 1 FROM pages) THEN '' ELSE NULL END;
