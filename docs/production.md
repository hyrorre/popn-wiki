# 本番運用

## D1マイグレーション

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
# 3. 「No migrations to apply」になることを確認する
bunx wrangler d1 migrations list DB --remote
```

以降の本番マイグレーションは `bun run db:migrate:remote`（wrangler）で適用してください。
`bun run db:migrate`（drizzle-kit）は本番では使わないでください。本番の `__drizzle_migrations` は
日時の形式が drizzle-kit の想定と異なるため、何も適用せずに成功扱いで終了します。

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
