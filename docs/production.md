# 本番運用

## D1マイグレーション

### 今回のリリース（0013〜0015）の適用順

`bun run db:migrate:remote` は未適用のファイルをまとめて実行します。旧 Worker は先頭に
`/` の付いたパスを保存できるため、事前確認で該当ページが0件でも切り替え中の書き込みを止めてください。

1. 旧 Worker からの書き込みと管理タスクを止め、実行中の処理が終わったら D1 のバックアップを取ります。
2. 適用履歴を確認します。既存 DB で 0012 以前の適用記録が欠けている場合は、下記の手順で修復します。
3. 「ページパスの統一」の SQL で旧パスを確認し、移行先の衝突と先頭空白を解消します。
4. `bun run db:migrate:remote` を実行します。失敗した場合は書き込みを止めたまま原因を解消し、適用状況を確認して再開します。
5. 0013〜0015 の適用を確認して新 Worker をデプロイし、旧 Worker に書き込みが届かないことを確認して運用を再開します。
6. 「検索索引の公開状態」に従って索引を再構築し、「既存コメントの再描画」を実行します。

### 認証バージョンの導入（`0011_add_auth_version.sql`）

認証バージョンを導入するリリースでは、Workerの更新前に
`0011_add_auth_version.sql` を本番D1へ適用してください（`bun run db:migrate:remote`）。
既存セッションはバージョン0として継続利用できます。パスワードをリセットすると、
そのユーザーの旧セッションはすべて無効になり、再ログインが必要です。
追加の環境変数はありません。

### 読み取り最適化（`0012_optimize_comment_and_recent_reads.sql`）

コメント・最近の編集・返信一覧の読み取り最適化には、
`0012_optimize_comment_and_recent_reads.sql` の適用が必要です。
Worker更新前に `bun run db:migrate:remote` で適用してください。
インデックスを5個追加するため、適用時のインデックス構築と以降の書き込み・ストレージの負荷が増えます。
既存データの変更や追加の環境変数はありません。

### 本番D1のマイグレーション管理テーブル修復

本番D1は、マイグレーション管理テーブル `_hub_migrations` が空のまま運用されてきたため、
`bun run db:migrate:remote` が `0000` から再適用しようとして失敗していました。
その結果、`0012` のインデックスの一部が本番に作られていません（コメントツリーの取得が毎回全件走査になります）。
次の順で一度だけ修復してください。どちらも何度実行しても安全です。

```bash
# 1. 0012 の未作成のインデックスを作る
bunx wrangler d1 execute popn-wiki-db --remote --file scripts/d1/repair-0012-indexes.sql
# 2. 0000〜0012 を _hub_migrations に適用済みとして記録する
bunx wrangler d1 execute popn-wiki-db --remote --file scripts/d1/mark-migrations-applied.sql
# 3. 0012 以前が未適用の一覧に残っていないことを確認する
bunx wrangler d1 migrations list DB --remote
```

以降の本番マイグレーションは `bun run db:migrate:remote`（wrangler）で適用してください。
`bun run db:migrate`（drizzle-kit）は本番では使わないでください。本番の `__drizzle_migrations` は
日時の形式が drizzle-kit の想定と異なるため、何も適用せずに成功扱いで終了します。

### 検索索引の公開状態（`0013_page_search_state.sql`）

追加の環境変数はありません。
ページ履歴のある DB は既存の索引が未完成の可能性があるため、一度再構築を完了するまで通常検索を使います。
空の DB は最初から全文検索を使用します。

1. Worker 更新後、管理者で `/admin/rebuild-page-search-fts` を開き、「最初から実行」を選びます。
2. 「完了」になるまで「続きから実行」を繰り返します。中断した場合は下記の cursor を入力して再開できます。
   空文字の場合は最初から実行してください。再構築中は通常検索のため D1 の読み取りが増えます。
3. 以下の SQL で cursor が NULL になり、最新の公開ページ数と索引の行数が一致することを確認します。

```sql
SELECT cursor,
  (SELECT count(*) FROM pages p WHERE p.body != '' AND NOT EXISTS (
    SELECT 1 FROM pages n WHERE n.path = p.path AND n.revision > p.revision
  )) AS visible_pages,
  (SELECT count(*) FROM page_search_fts) AS indexed_pages
FROM page_search_fts_state WHERE id = 1;
```

### ページパスの統一（`0014_normalize_wiki_paths.sql`）

適用前に次の SQL で先頭にスラッシュのある旧パスを確認します。ルート `/` は対象外です。

```sql
SELECT path FROM pages WHERE path GLOB '/?*'
UNION SELECT path FROM comments WHERE path GLOB '/?*';
```

ページ履歴・コメント・検索索引の先頭のスラッシュを取り除きます。同名のページ履歴やコメントが移行先に
ある場合や、スラッシュ直後が空白（ノーブレークスペースなどを含む）やスラッシュの場合は、
別々の履歴を混ぜないよう `wiki_path_collision` で移行を停止します。
衝突するパスの移行先を個別に決めてから再実行してください。更新後は検索索引を最初から再構築してください。
追加の環境変数はありません。

### リクエスト制限（`0015_fixed_rate_limits.sql`）

Worker 更新前に適用します。制限対象の操作は D1 で回数と有効期限をまとめて更新します。
キーには操作名と IP アドレスの SHA-256 ハッシュを使用し、期限切れの行は新しい枠の開始時に最大20件ずつ削除します。
対象のリクエストごとに D1 の読み書きが増えます。KV の旧カウンターは引き継がず、切り替え時に一度リセットされます。
追加の環境変数はありません。

### 既存コメントの再描画

Markdown の描画バージョンを 8 に更新しました。ページの古い AST は閲覧時に再生成されます。
既存コメントにもコードブロックの修正を反映するには、Worker 更新後に管理者で
`/admin/backfill-comment-ast` を開き、対象pathを空にして「未処理のコメントはありません」と
表示されるまで「実行」を繰り返します。失敗が残る場合は対象 ID とエラーを確認してください。

## HTMLキャッシュ

未ログイン（`nuxt-session` Cookie なし）の閲覧で生成したページのHTMLを、Workers Cache に原則24時間保存します。
最終編集から30日以上経ち、コメント欄がなく、クエリ文字列がないページは72時間に延長します。
延長には本文の描画用ASTとサイドバーの失効タグが必要です。編集直後は再び24時間になります。
ブラウザには保存させません（`Cache-Control: no-store`）。ログイン中の閲覧で生成したHTML、編集・検索・認証などのアプリ画面、
エラー応答、Cookie を設定する応答は保存しません。

- HTMLには `popn-wiki:html` と、表示に使ったページ（本文とサイドバー）ごとのタグが付きます。
  ページの保存・削除で本文のタグを、サイドバーの編集ではそれを表示する全ページのタグを purge します。
- コメント欄のあるHTMLとコメント一覧APIは、ページ別のコメントタグと `popn-wiki:discussions` を共有します。
  コメントの投稿・削除や投稿者名の変更時は、対象ページのコメントタグと最近のコメントだけを purge します。
  100ページ以上に及ぶ場合は全コメント欄と最近のコメントをまとめて purge し、コメント欄のないHTMLは維持します。
  Zone CDN 側では従来どおり `/api/comment` プレフィックスを purge します。
- サイドバーの「最近の編集」「最近のコメント」はブラウザで取得するため、HTMLのキャッシュを古くしません。
- Workers Cache のキーには Worker のバージョンが含まれるため、デプロイ直後はキャッシュが空の状態から始まります。
- キャッシュのキーはURLで、Cookie では分かれません。保存済みのHTMLはログイン中のユーザーにも返り、
  ログイン状態はブラウザで `/api/_auth/session` から取得します。そのため、一瞬だけ未ログインの表示が出ることがあります。
- HTMLのキャッシュとタグによる purge は Workers Cache を使う前提です（`server/utils/cfCachePurge.ts` の Zone CDN プレフィックス purge は API パスのみが対象）。
  Cloudflare の Zone 側 Cache Rules（および Page Rules）が HTML パスをキャッシュ対象にしていないことを確認してください。

## 旧 Wiki URL の処理

旧 DokuWiki の索引（値がある `idx` 単独）とメディア管理画面（`do=media` および任意の
`ns`、`tab_files`、`tab_details`、`image`）は、同じページのクエリなし URL に SSR 前に転送します。
これにより、異なるクエリごとに同じ HTML を生成する処理を省きます。未知のキーや重複キーが
ある場合、ID 生成の `?名前`、認証・検索・編集・API などのルートはこの処理の対象外です。
既存の画像転送はクエリを保持します。

旧サイトマップ `/sitemap.txt` と `/sitemap.html` は `/sitemap.xml` に転送し、廃止済みの
`/feed.php`、`/lib/exe/taskrunner.php` は 410 を返します。これらの新しい処理は GET と HEAD に限ります。
転送は 301 で、Workers Cache に 24 時間保存し、ブラウザには保存させません。

デプロイ後は、Workers Logs で上記の旧クエリの応答コードと CPU 時間を確認します。
デプロイ直後のキャッシュ再構築期間を除き、同じ曜日でリクエスト数、Worker 全体の CPU 時間、
転送先のアクセスを含む使用量、HTTP 5xx を比較します。DB マイグレーションと環境変数の追加は不要です。
