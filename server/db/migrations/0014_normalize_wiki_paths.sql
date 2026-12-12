-- '/path' と 'path' の履歴やコメントを自動的に混ぜない。衝突時は書き換え前に停止する。
CREATE TABLE IF NOT EXISTS wiki_path_migration_guard (
  conflicts INTEGER CONSTRAINT wiki_path_collision CHECK (conflicts = 0)
);
--> statement-breakpoint
INSERT INTO wiki_path_migration_guard (conflicts)
SELECT EXISTS (
  SELECT 1 FROM (
    SELECT path FROM pages WHERE path GLOB '/?*'
    UNION
    SELECT path FROM comments WHERE path GLOB '/?*'
  ) AS legacy
  WHERE EXISTS (SELECT 1 FROM pages WHERE pages.path = substr(legacy.path, 2))
     -- 削除済みコメントも含めた移行先の一覧を一度だけ作る。
     OR substr(legacy.path, 2) IN (SELECT path FROM comments)
     OR substr(legacy.path, 2, 1) = '/'
     -- wikiPathSchema の trimStart と同じ空白文字。旧名を別のページとして解決させない。
     OR unicode(substr(legacy.path, 2, 1)) BETWEEN 8192 AND 8202
     OR unicode(substr(legacy.path, 2, 1)) IN (9, 10, 11, 12, 13, 32, 160, 5760, 8232, 8233, 8239, 8287, 12288, 65279)
);
--> statement-breakpoint
UPDATE pages SET path = substr(path, 2) WHERE path GLOB '/?*';
--> statement-breakpoint
UPDATE comments SET path = substr(path, 2) WHERE path GLOB '/?*';
--> statement-breakpoint
UPDATE page_search_fts SET path = substr(path, 2) WHERE path GLOB '/?*';
--> statement-breakpoint
DROP TABLE wiki_path_migration_guard;
