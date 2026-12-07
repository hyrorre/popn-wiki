# Serverless Wiki

Serverless wiki engine

Sample : [https://popn.wiki/](https://popn.wiki/)

## Features

- Markdown based syntax
- Auth
- Fast response
- Customizable

## Powered by

- [Nuxt](https://nuxt.com) : SSR/SSG Framework
- [@nuxtjs/mdc](https://nuxt.com/modules/mdc) : Markdown parser
- [nuxt-auth-utils](https://nuxt.com/modules/auth-utils) : Auth utils
- [NuxtHub](https://hub.nuxt.com) : DB, Blob, KV Wrapper
- [Cloudflare](https://www.cloudflare.com/) : Hosting, Edge Functions, DB, Blob, KV
- [Resend](https://resend.com/) : Email Service

## Setup

Make sure to install dependencies:

```bash
# bun
bun install
```

## Development Server

Start the development server on `http://localhost:3000`:

```bash
# bun
bun run dev
```

## Production

Build the application for production:

```bash
# bun
bun run build
```

認証バージョンを導入するリリースでは、Workerの更新前に
`0011_add_auth_version.sql` を本番D1へ適用してください（`bun run db:migrate:remote`）。
既存セッションはバージョン0として継続利用できます。パスワードをリセットすると、
そのユーザーの旧セッションはすべて無効になり、再ログインが必要です。
追加の環境変数はありません。

コメント・最近の編集・返信一覧の読み取り最適化には、
`0012_optimize_comment_and_recent_reads.sql` の適用が必要です。
Worker更新前に `bun run db:migrate:remote` で適用してください。
インデックスを5個追加するため、適用時のインデックス構築と以降の書き込み・ストレージの負荷が増えます。
既存データの変更や追加の環境変数はありません。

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

### HTMLキャッシュ

未ログイン（`nuxt-session` Cookie なし）の閲覧で生成したページのHTMLを、Workers Cache に24時間保存します。
ブラウザには保存させません（`Cache-Control: no-store`）。ログイン中の閲覧で生成したHTML、編集・検索・認証などのアプリ画面、
エラー応答、Cookie を設定する応答は保存しません。

- HTMLには `popn-wiki:html` と、表示に使ったページ（本文とサイドバー）ごとのタグが付きます。
  ページの保存・削除・コメントの投稿などで、該当するタグを purge します。
- サイドバーの「最近の編集」「最近のコメント」はブラウザで取得するため、HTMLのキャッシュを古くしません。
- Workers Cache のキーには Worker のバージョンが含まれるため、デプロイ直後はキャッシュが空の状態から始まります。
- キャッシュのキーはURLで、Cookie では分かれません。保存済みのHTMLはログイン中のユーザーにも返り、
  ログイン状態はブラウザで `/api/_auth/session` から取得します。そのため、一瞬だけ未ログインの表示が出ることがあります。
- HTMLのキャッシュとタグによる purge は Workers Cache を使う前提です（`server/utils/cfCachePurge.ts` の Zone CDN プレフィックス purge は API パスのみが対象）。
  Cloudflare の Zone 側 Cache Rules（および Page Rules）が HTML パスをキャッシュ対象にしていないことを確認してください。

Locally preview production build:

```bash
# bun
bun run preview
```

Check out the [deployment documentation](https://nuxt.com/docs/getting-started/deployment) for more information.

## TODO

- [x] feat(wiki): add big/small text buttons to markdown-toolbar
- [x] ~~feat(wiki): change color broken-link~~
- [ ] feat(core): backup images
- [x] feat(test): unit, API integration, and Nuxt component tests (`bun run test`)
- [ ] feat(core): toc component
- [ ] feat(ui): breadcrumb ui
- [ ] feat(core): user role (admin/editor/commenter/viewer)
- [ ] feat(core): monaco-editor (vscode like) / WYSIWYG editor
