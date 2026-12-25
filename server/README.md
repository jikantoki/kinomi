# Kinomi サーバーアプリ

アカウント・デバイス登録・指示/承認の中継・ノウハウ共有だけを担う薄いサーバー。
ハーネス本体（調査→計画→実装→検証）やLLM推論はここでは動かさない。
Windowsが実行ノード、Android/ブラウザは操作クライアント、という構成の中継点。

あわせて `web/`（検索向け紹介ページ `/` とチャット/操作ページ `/app.html`）を
静的配信する。公開URLは https://kinomi.enoki.xyz で、このサーバーを
Cloudflare Tunnel 等のリバースプロキシ経由で出す前提（下記「公開」参照）。
静的配信だけ止めたい場合は `SERVE_WEB=false`。

- 依存なし（Node標準 `node:http` のみ）。データは `DATA_DIR/db.json` に保存
- パスワードは scrypt ハッシュ、セッション/デバイストークンは SHA-256 ハッシュで保存
  （平文はDBに残らない。デバイストークンは登録応答でのみ返る）
- 肥大化対策: ノウハウ1件32KB・アカウント合計上限、中継ペイロード上限、
  中継メッセージ保持期限（既定7日）・件数上限、`/api/usage` で使用量確認

## 起動

```sh
cd server
docker compose up -d --build
curl http://127.0.0.1:8787/healthz
curl http://127.0.0.1:8787/          # 紹介ページ (web/index.html)
curl http://127.0.0.1:8787/app.html  # チャット/操作ページ
```

Dockerイメージには `server.js` と `web/` の両方が入るため、ビルドコンテキストは
リポジトリルート（`docker-compose.yml` の `build.context: ..`）。

Dockerなしで直接動かす場合（`web/` はリポジトリ内の `../web` を自動で探す）:

```sh
PORT=8787 DATA_DIR=./data node server.js
```

最初のアカウントを作ったら、`docker-compose.yml` の `ALLOW_SIGNUP` を
`"false"` に変えて `docker compose up -d` で再起動すること。

## 環境変数

| 変数 | 既定値 | 意味 |
|---|---|---|
| `PORT` | `8787` | 待ち受けポート |
| `DATA_DIR` | `./data`（Dockerでは `/data`） | `db.json` の置き場所 |
| `ALLOW_SIGNUP` | `true` | 新規登録の可否 |
| `MAX_BODY_BYTES` | `262144` | JSONボディ上限 |
| `RELAY_RETENTION_DAYS` | `7` | 中継メッセージの保持日数 |
| `RELAY_MAX_PAYLOAD_BYTES` | `10485760` | 中継ペイロード上限（スクショ・画像添付を通すため10MB） |
| `RELAY_MAX_PER_ACCOUNT` | `1000` | 中継メッセージ件数上限（古い順に破棄） |
| `KNOWHOW_MAX_ITEM_BYTES` | `32768` | ノウハウ1件の上限 |
| `KNOWHOW_MAX_TOTAL_BYTES` | `10485760` | ノウハウ合計上限 |
| `SESSION_TTL_DAYS` | `30` | ログインセッション期限 |
| `ADMIN_USERNAME` | （なし） | このユーザー名の登録/既存ユーザーをadminにする |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | （なし） | Google連携用。admin設定画面からも登録可（そちらが優先） |
| `SERVE_WEB` | `true` | `web/` の静的配信（紹介ページ・チャットページ）。`false` でAPIのみ |
| `WEB_DIR` | （自動検出） | 静的配信するディレクトリ。Dockerでは `/app/web`、リポジトリ内では `../web` |

## API

認証は `Authorization: Bearer <token>`。トークンはログインセッションと
デバイストークンの2種。デバイス登録・失効、ノウハウ登録・削除は
セッション必須（デバイストークンでは不可）。

| メソッド | パス | 内容 |
|---|---|---|
| GET | `/healthz` | ヘルスチェック（認証不要） |
| GET | `/` | 紹介ページ（`web/index.html`、認証不要。`SERVE_WEB=false` で無効） |
| GET | `/app.html` ほか `web/` 配下 | チャット/操作ページと静的アセット（HTMLは `no-cache`、他は短めキャッシュ） |
| POST | `/api/signup` | `{username, password}` → `{user, token}` |
| POST | `/api/login` | `{username, password}` → `{user, token}` |
| GET | `/api/me` | 自分のアカウント情報 |
| POST | `/api/devices` | `{name, role: "execution"\|"operator"}` → `{device, deviceToken}` |
| GET | `/api/devices` | デバイス一覧 |
| DELETE | `/api/devices/:id` | デバイス失効（トークン無効化＋宛先中継削除） |
| POST | `/api/relay` | `{toDeviceId, type, payload}` 宛先デバイスへ中継 |
| GET | `/api/relay?deviceId=&markRead=true` | 未読取得（`markRead=true` で既読化、`includeRead=true` で既読含む） |
| POST | `/api/relay/:id/read` | 個別に既読化 |
| POST | `/api/notify` | `{type, payload}` アカウント内全デバイスへ配信（承認プロンプト等） |
| POST | `/api/knowhow` | `{title, body, tags}` ノウハウ登録（内容ハッシュで重複排除） |
| GET | `/api/knowhow?tag=&q=` | ノウハウ一覧・検索 |
| DELETE | `/api/knowhow/:id` | ノウハウ削除 |
| GET | `/api/library?type=skill\|pipeline\|macro` | 自分のライブラリ一覧（type絞り込み可） |
| POST | `/api/library` | `{type, name, description, content}` ライブラリ登録 |
| PUT | `/api/library/:id` | ライブラリ更新（部分更新可。他人のものは404） |
| DELETE | `/api/library/:id` | ライブラリ削除（他人のものは404） |
| GET | `/api/admin/library?type=&userId=` | 全ユーザーのライブラリ閲覧（admin専用、`ownerUsername` 付き） |
| DELETE | `/api/admin/library/:id` | 他ユーザーのライブラリ削除（admin専用） |
| GET | `/api/usage` | 使用量内訳（件数・バイト数・上限・DBファイルサイズ） |
| GET | `/api/admin/settings` | サーバー設定取得（admin専用。Googleシークレットは `hasGoogleClientSecret` のみ） |
| PUT | `/api/admin/settings` | サーバー設定変更（admin専用、環境変数より優先） |
| GET | `/api/admin/users` | ユーザー一覧（admin専用、role付き） |
| PUT | `/api/admin/users/:id/role` | ロール変更 `{role: "admin"\|"normal"}`（最後のadminの降格は409） |

ユーザーロールは `admin` / `normal` の2種。**最初の登録ユーザーが自動でadmin**になる。
`ADMIN_USERNAME` を指定すると、そのユーザー名もadminになる。
サーバー設定（`allowSignup`、ノウハウ上限、中継保持日数・件数上限、
GoogleクライアントID/シークレット）は `db.json` の `settings` に保存され、
環境変数より優先される。`googleClientSecret` はPUTで空文字なら変更なし、
`null` で削除。設定変更は再起動なしで即時反映される
（`allowSignup=false` にすればその場で新規登録が403になる）。

ライブラリはユーザー毎のスキル／パイプライン／マクロ置き場。
`content` の形は type ごとに検証される:
skill は `{prompt, tools[]}`（prompt必須）、
pipeline は `{steps: [{instruction|macroName|skillName}]}`（steps必須）、
macro は `src/macro.js` 形式の `{params, steps}`（steps必須、stepのtypeは
command/tool/wait/gui）。
同type同名は409、1件64KB（`LIBRARY_MAX_ITEM_BYTES`）、
ユーザーあたり200件（`LIBRARY_MAX_PER_USER`）まで。
normalは自分のものだけ、adminは全ユーザーのものを閲覧・削除できる。
登録・更新・削除はログインセッション必須（デバイストークンは閲覧のみ）。

中継 `type` の想定: `task`（指示）、`approval.request` / `approval.answer`
（承認）、`notification`、`macro` など。ペイロードの中身はクライアント側の約束事で、
サーバーは中身を解釈しない。

## 公開（https://kinomi.enoki.xyz）

ポートは直接インターネットへ出さず、**Cloudflare Tunnel（またはHTTPSリバースプロキシ）
経由でのみ**公開する。compose は `127.0.0.1:8787` にだけ bind しているので、
Tunnel の ingress でホスト名をそこへ向ける。

既存サービスと入れ替える場合の手順例（Cloudflare Tunnel）:

1. 既存の ingress 設定（`~/.cloudflared/config.yml` 等）をバックアップする。
   `kinomi.enoki.xyz` が今どのサービスを向いているかを確認してから切り替える。
2. このサーバーを起動し、ローカルで確認する。

   ```sh
   cd server && docker compose up -d --build
   curl http://127.0.0.1:8787/healthz
   curl -I http://127.0.0.1:8787/   # 紹介ページが返ること
   ```

3. Tunnel の ingress に `kinomi.enoki.xyz` → `http://127.0.0.1:8787` を設定する
   （既存の割り当てがあれば置き換える）。

   ```yaml
   ingress:
     - hostname: kinomi.enoki.xyz
       service: http://127.0.0.1:8787
     - service: http_status:404
   ```

   DNS側は `cloudflared tunnel route dns <トンネル名> kinomi.enoki.xyz` で
   割り当てる（既存レコードがある場合は向き先が変わることに注意）。
4. cloudflared を再起動し、https://kinomi.enoki.xyz/ （紹介ページ）と
   https://kinomi.enoki.xyz/app.html （チャット）が開くことを確認する。
5. **公開直後に自分が最初のアカウントを登録する**（最初の登録ユーザーがadminになる）。
   登録したら `ALLOW_SIGNUP=false` にするか、admin設定画面で新規登録を止める。

紹介ページの canonical / OGP / サイトマップは https://kinomi.enoki.xyz の
絶対URLで書かれている。ドメインを変える場合は `web/index.html`・
`web/sitemap.xml`・`web/robots.txt` のURLも合わせて直すこと。

## セキュリティ注意

- **ポートを直接インターネットへ公開しない。** compose は
  `127.0.0.1:8787` にだけ bind している。外部からは HTTPS の
  リバースプロキシ（Caddy / nginx 等）か Cloudflare Tunnel 経由で出すこと。
  平文HTTPのまま公開するとトークンが盗聴される。
- アカウント作成後は `ALLOW_SIGNUP=false` にするか、admin設定画面で新規登録を止める。最初の登録ユーザーがadminになるので、公開直後に他人に先を越されないよう注意。
- デバイストークンは登録時にしか表示されない。漏れたらデバイスを削除して
  再登録する（失効は即時）。
- 大きなデータ（スクショ・差分・ログ全文）は中継にもノウハウにも入れない。
  クライアント側に置いて、パスやコミットSHAなどの参照だけを送る。
- バックアップは `db.json`（volume `kinomi-data`）をコピーするだけ。
  復元は停止中に差し替えて再起動。

## 未確認事項

- Docker実機でのビルド・起動・volume永続化は未確認（この環境にDockerがないため）。
  `docker compose up -d --build` 後に `/healthz` と再起動後のデータ保持を確認すること。
- 同時書き込みは単一プロセス前提（JSONファイル保存）。複数インスタンスで
  同じ `DATA_DIR` を共有しないこと。規模が要るようになったらSQLite/PostgreSQLへ移行。
- ログイン試行のレート制限・二要素認証は未実装。公開範囲を絞る前提の最小構成。
- プッシュ通知（FCM等）は未接続。現状はクライアントのポーリングで中継を取得する想定。
