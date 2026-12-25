# Kinomi

**自宅で動くAIエージェント**

公開URL: https://kinomi.enoki.xyz

自宅のLLMで動く、コーディングエージェント兼秘書のハーネスソフト。

モデルの賢さではなく、手順・検証・粘り強さで実用にすることを目指します。
いきなりコードを書くのではなく、ファイルを確認し、計画を立て、実装し、
コマンドやGUIで動作確認まで完了させて納品するエージェントを、自宅で実用的に使える形にします。

> **状態: v0.29 実装済み（2026-12-25、段階計画v0.1〜v0.5＋v0.6〜v0.29完了）**
> Windowsアプリ（調査→計画→実装→検証→納品、コマンド権限、承認プロンプト）に加え、gitチェックポイント、GitHub連携、ウェブフック、リマインド、Excel設計書読み取り、Web参照、CDP検証に加え、GUI代理操作、マクロ、Chrome拡張に加え、Dockerサーバー、Android/ブラウザ遠隔操作、長期記憶、音声指示アダプタ、夜間無人実行（タスクキュー＋切り上げ報告）が入っています。

## 使い方

前提: Node.js 20+、OpenAI互換APIで応答するLLMサーバー（Ollama / llama.cpp / LM Studio 等）。

```powershell
npm install
npm start
```

画面右の設定で、LLM APIのURL・モデル名・ワークスペース（対象リポジトリ）を入れて保存し、
指示を送るとタスクが始まります。設定は `~/.kinomi/config.json` に保存されます。

CLIでも実行できます（ヘッドレス確認用）:

```powershell
node src/cli.js "テストが落ちている原因を調べて直して" --workspace C:\path\to\repo --model モデル名 --base-url http://localhost:11434/v1
```

テスト:

```powershell
npm test
```

### できること

- 調査→計画→実装→検証→納品の状態機械（調査中は編集ツールなし、検証証拠なしでは完了と言わない）
- ファイル一覧・読み取り・検索、パッチ編集（置換対象の一意性チェック）、新規作成
- コマンド実行と権限判定（項目ごとの許可/拒否/確認、ホワイト/ブラックリスト、危険フラグ検出）
- 承認プロンプト（5分で自動拒否）
- 停滞検出（同じ操作・同じ結果の繰り返しでやり方の変更を促す）
- タスク状態・検証証拠の記録（`~/.kinomi/tasks.json`）
- function calling非対応モデル向けのJSONフォールバック
- gitチェックポイント（開始時にHEAD/diff記録、作業ツリー不変）とdiff要約、タスク再開
- 検証コマンド自動検出（package.json / Cargo / go / pytest / Makefile）
- GitHub連携（Issue一覧、PR作成、CI状態。APIクライアント）
- カスタムウェブフック（イベント発火、テンプレート、権限判定、秘密ヘッダー秘匿）
- リマインド（自然言語登録、繰り返し、snooze、画面パネル）
- Excel設計書読み取り（.xlsxのセル・結合・列幅・行高→仕様チェックリスト、グリッドHTML）
- Web参照（静的取得＋SPA判定）とCDP経由のレンダリング後テキスト取得
- GUI代理操作（同梱Win32ヘルパー: スクショ・前面確認・クリック・文字入力・キー送信、前面不一致時は入力しない。UI Automationで要素矩形・Invoke/Value操作が本線、UIAが届かない画面のみ座標クリック）
- マクロ保存・再生（パラメータ置換、直列実行、失敗時停止、スケジュール判定）
- 実Chrome用拡張機能（型付き操作のみ、パスワード/決済欄拒否、送信系は確認必須、許可サイト制）
- アカウントサーバー（Docker: 認証・デバイス登録/失効・中継・全端末通知・ノウハウ共有・使用量、肥大化対策の上限/保持期限）
- Android/ブラウザ操作クライアント（共通Web UI、Capacitor設定。承認要求カードは5分カウントダウン付き）
- 長期記憶（account/project/threadの3層、来歴つき置き換え、秘密情報の保存拒否）
- 音声指示アダプタ（push-to-talk、停止・拒否の即時処理、音声承認は不可、STT/TTS外部コマンド接続）
- 夜間無人実行（タスクキュー直列実行、夜間ウィンドウ判定、中断復旧、切り上げ報告Markdown、完了ウェブフック）
- コードレビュー（LLMレビュー＋決定的チェック、CLI `review`、エージェントツール）
- GitHub Issue作成・コメント、PR一覧/詳細/レビュー投稿/行コメント/マージ
- マージ競合解決支援（競合一覧、ours/theirs/base構造化読み取り、解決書き込み、ours/theirs採用）
- 完了アラーム（寝ていても気づけるよう、Windowsはネイティブヘルパーで音量最大化＋Beep、Androidはアラームストリーム最大音量＋振動。設定 `alarm: {enabled, seconds, maxVolume}`）
- Google連携（Gmail/Calendar読み取り、定期確認ポーラー、朝ダイジェスト。手続きは [docs/google-setup.md](docs/google-setup.md)。CLI: `google-auth` / `google-check` / `google-watch`）
- サーバー設定画面（admin/normalロール、admin専用の設定・ユーザー管理、Google登録ウィザード導線）
- ユーザー毎ライブラリ（スキル/パイプライン/マクロの登録・編集・実行デバイスへ送信、ユーザー分離）
- 画像アップロード（添付・ドロップ・貼り付け）とデスクトップキャプチャ確認（Electron表示＋リモート画面確認）
- ワークフォルダ指定強化（最近/お気に入り/新規作成/タスクごと指定/git状態表示）
- Google Workspace操作（Drive/Sheets/Docs/Slides、非公開ファイルも権限範囲で閲覧編集、Excel/Word/パワポ変換ダウンロード）
- ファイル添付のコンテキスト化（Office/PDF/テキスト/ソースはテキスト抽出、wav/mp3は文字起こし。**音声ファイルは文字起こし＝言語への変換のみ対応で、音楽の理解・生成はできません**）
- 実行中のスリープ/画面オフ回避（設定可能、Electron/CLI両対応）
- Web版2ページ共存（検索向け紹介ページ `web/index.html` ＋チャット/操作ページ `web/app.html`）
- 公開URL https://kinomi.enoki.xyz 対応（絶対URL化、サーバー静的配信）
- 雑談・その場の質問はワークフローに入れずLLM素通しで即返答（作業指示は従来どおり、迷えばワークフロー）
- スケジューリング（cron式/一回限り/毎日/毎週）とリマインド、通知チャネル選択（プッシュ/メール/Webhook/アラーム、admin画面にプッシュ設定導線）
- ユーザー毎の回答言語指定（既定日本語）。指定と違う言語で返ってきたら自動翻訳して回答。コード内コメントも選択言語で書く
- 成果物への前置き・会話文混入ガード（フェンス包み/前置き除去、会話文のみは書き込み拒否）
- 週次トークン使用量とユーザー毎上限（admin設定、既定無限、全ユーザーが自分の使用量/残りを確認可能、adminは全ユーザー合計も表示）
- OS/シェル判定（Windows/macOS/Linux、PowerShell/bash等）で実行環境に合わせたコマンド生成・権限判定
- コマンド履歴アコーディオン（実行中コマンド・経過時間・結果表示）と、コマンド毎の説明/意図をユーザー言語で必須化（承認プロンプトにも表示）。コミットメッセージは過去履歴の形式に合わせ、無ければユーザー言語
- 日本語口調選択（敬語/タメ口/関西弁）。コード内コメントとコミットメッセージは常に標準日本語
- サーバーDBをSQLite化（既存JSON自動移行）し、リマインド/スケジュール/メモリ/設定をユーザー毎にサーバー同期（秘密は同期除外）
- 公式アイコン（高解像度補正済み）・ファビコン・OGP画像・PWA対応（ホーム画面追加/オフライン起動）
- アイコン由来のテーマカラー（ライト/ダーク両対応・手動切替）、設計書へアイコン・ファビコン・OGP反映
- コンテキスト圧縮（履歴の推定トークンが上限×しきい値%＝既定32768×75%に達したら送信前に古い分を要約へ置き換え、直近は原文保持、元履歴は上限つきアーカイブへ保存。要約失敗時は切り詰め代替＋失敗表示。Web/Electronに使用量表示と手動圧縮ボタン、CLIは `/compact`、設定で上限・しきい値・有効/無効を変更可）
- admin強制LLM設定（admin画面でLLMエンドポイント／モデル／APIキーを設定し、全ユーザー・全デバイスへ強制適用。ローカル設定とCLIオプションより優先し、強制中は設定画面のLLM欄が読み取り専用。サーバーへ接続できない場合は最後に取得した強制設定のキャッシュ、それも無ければローカル設定へフォールバックして表示。**注意: apiKeyは認証済み全ユーザーへ配布されるため、外部有料APIのキーを入れる場合はその前提で設定してください**）
- 接続先サーバーの複数登録・切替（Electron／Web／Capacitor・Android共通UI。名前＋URLで追加・編集・削除・切替・接続テスト、既定候補は https://kinomi.enoki.xyz。ログインセッション／デバイストークンはサーバーごとに分離し、切替後はそのサーバーの強制LLM設定を取り直す）
- 未ログイン使用の許可と新規アカウント追加の許可（admin画面で2トグル表示。未ログイン許可時はログインなしでチャット／タスク実行と強制LLM適用が使え、同期・ライブラリ・ノウハウ・リレー・admin設定にはアクセス不可。新規登録が禁止でもadmin画面から新規アカウントを作成可能）
- 製作者情報ページ（[web/about.html](web/about.html)。ときえのき／エノキ電気の紹介と寄付歓迎の案内。寄付は任意で特典・優遇は約束しない）
- 生成状況のリアルタイム表示（雑談・質問はサーバーの `POST /api/chat/stream` 経由でSSEストリーミング生成し、考え中表示・経過秒数・逐次描画・生成停止・エラー再送に対応。作業指示は従来どおり実行デバイス経路で、送信済み／実行中／実行デバイス待ち（オフライン）の状態をチャット内に表示。WebSocketではなくSSEなのは、依存なしのNode標準サーバーで単方向のデルタ配信には十分で、実装と運用が軽いため）
- リリース配置スクリプト（`release.bat` ワンクリック／`release.sh`／`node tools/release.mjs`。Electron・Android成果物を探してGitHub Releaseへ配置、バージョン被り時はy/nで上書き/中止を選択）

```bash
node src/cli.js queue-add "タスク内容" --workspace ./myrepo
node src/cli.js queue-list
node src/cli.js queue-run --yes   # 夜間ウィンドウ内（既定23:00-07:00）だけ新規タスクを開始
```

### まだできないこと

実機確認が未了のもの: Win32ヘルパーのビルド・操作、Chrome拡張の実Chrome/Native Messaging、
Dockerでのサーバー起動、Android実機ビルド、STT/TTS実エンジン。Excelのスタイル・画像抽出も未了。
プッシュ通知（FCM）と二要素認証は未実装（ポーリング前提）。

## サーバー側の構築方法

アカウント・同期・中継を担うサーバー（紹介ページとWeb版も配信）は、
LinuxサーバーでDockerを使って起動します。Electronアプリとは別物で、
サーバー側で `npm start` はしません。

前提: Docker と Docker Compose が使えること。

```bash
git clone https://github.com/jikantoki/kinomi.git
cd kinomi/server
docker compose up -d --build
curl http://127.0.0.1:28787/healthz
curl -I http://127.0.0.1:28787/        # 紹介ページが返ること
curl -I http://127.0.0.1:28787/app.html # チャット/操作ページ
```

- 待ち受けは `127.0.0.1:28787` のみ。外部公開はCloudflare Tunnel等の
  HTTPSリバースプロキシ経由にし、ポートを直接開けないでください
  （公開URLは https://kinomi.enoki.xyz、Tunnelの向き先は
  `http://127.0.0.1:28787`）。
- データはDockerボリューム内のSQLite（`kinomi.db`）に保存されます。
  バックアップはボリューム内ファイルのコピーで済みます。
- 起動直後は、**最初に自分のアカウントを登録**してください
  （最初の登録者がadminになります）。その後、管理画面で新規登録を止めるのが安全です。
- 更新は `git pull` してから `docker compose up -d --build` を再実行します。
- 環境変数（`PORT`、`ALLOW_SIGNUP` 等）や移行・バックアップの詳細は
  [server/README.md](server/README.md) を参照してください。

Dockerを使わない場合は Node.js 24+ で直接起動もできます。

```bash
cd kinomi/server
PORT=28787 DATA_DIR=./data node server.js
```

## ビルド方法

成果物を作ってから、次の「リリース配置」で GitHub Release へ置く流れです。

### Electron（Windows / macOS / Linux アプリ）

開発起動（前提: Node.js 20+）:

```powershell
npm install
npm start
```

配布用インストーラは electron-builder で生成します
（設定は `package.json` の `build`、appId `xyz.enoki.kinomi`）。

Windowsインストーラー（NSIS exe + MSI）:

```powershell
npm install
# GUI代理操作も同梱する場合は先にヘルパーをビルド（無くてもインストーラーは作れる）
powershell -ExecutionPolicy Bypass -File native\win32-helper\build.ps1
npm run dist:win
```

成果物は `dist/` に出ます（例: `dist/Kinomi Setup 0.29.0.exe`、`dist/Kinomi 0.29.0.msi`）。
他OS向けは `npm run dist:mac`（dmg）/ `npm run dist:linux`（AppImage）、
インストーラーなしの展開確認は `npm run pack`。

注意:

- コード署名は未設定のため、Windowsでは初回起動時にSmartScreenの
  「WindowsによってPCが保護されました」警告が出ます。「詳細情報」→
  「実行」で起動できます。配布を広げる場合はコード署名証明書が必要です。
- Win32ヘルパー（`kinomi-helper.exe`）が `native/win32-helper/` にあれば
  `resources/win32-helper/` へ同梱され、GUI代理操作が使えます。
  無い場合は同梱されず、その機能だけ使えません（ビルドは落ちません）。
- 生成後は「リリース配置」スクリプト（`release.bat` / `release.sh`）で
  `dist/` の成果物をGitHub Releaseへ置けます。
- Windows実機でのインストーラー生成・インストール確認は未実施です。

### Capacitor / Android アプリ

前提: Node.js 20+、Android Studio（SDK・JDK込み）。
詳細と注意点（アプリ起動時に `app.html` を開く設定、アラームプラグイン組み込み等）は
[android/README.md](android/README.md) を参照してください。

```powershell
cd android
npm install
npx cap add android    # 初回のみ。android/android/ にネイティブプロジェクトを生成
npx cap sync android   # web/ の変更を取り込む（変更のたびに実行）
npx cap open android   # Android Studio で開く
```

Android Studio で開いたら、実機/エミュレータへの Run が基本です。
配布用ファイルは Android Studio の
「Build > Generate Signed App Bundle / APK」から生成するか、
コマンドラインでも作れます:

```powershell
cd android\android
.\gradlew.bat assembleDebug     # デバッグAPK
.\gradlew.bat assembleRelease   # リリースAPK（署名設定が無いと未署名）
.\gradlew.bat bundleRelease     # リリースAAB（Google Play配布用、署名設定が必要）
```

生成先:

- APK: `android\android\app\build\outputs\apk\debug\app-debug.apk`
  （release は `apk\release\app-release.apk`）
- AAB: `android\android\app\build\outputs\bundle\release\app-release.aab`

いずれもリリース配置スクリプトの探索先に含まれます。
実機ビルド・署名まわりは未確認です。

## リリース配置

Electron（exe/msi/AppImage/dmg）と Android（apk/aab）の成果物を、
GitHub Release へワンクリックで配置できます。

前提:

- Node.js 20+
- [gh CLI](https://github.com/cli/cli) をインストールし、`gh auth login` 済みであること
  （Windows: `winget install GitHub.cli`、macOS: `brew install gh`）。
  gh が無い場合は、環境変数 `GITHUB_TOKEN`（または `GH_TOKEN`）に
  リポジトリへの書き込み権限があるトークンを設定すれば API で配置します
  （トークンの値は表示されません）

手順:

1. Electron / Android をビルドし、成果物を置く
   （既定の探索先: `dist/`、`release/`、`dist-electron/`、`out/`、
   `android/android/app/build/outputs/` など。上の「ビルド方法」参照。場所が違う場合は引数で指定できます）
2. `package.json` の `version` が今回のバージョンになっているか確認する
   （タグは `vX.Y.Z` として自動で決まります）
3. 配置する
   - Windows: `release.bat` をダブルクリック
   - macOS / Linux: `./release.sh`
   - 直接実行: `node tools/release.mjs`

実行すると前提チェック → 成果物一覧の表示 → 確認（y/n）→ 配置 → Release URL 表示
の順に進みます。見つからない成果物や探索先は明示してスキップし、
1件も見つからない場合はエラーで終了します。

バージョン被り（同じタグの Release が既にある）場合は、
「既存 Release の資産を上書き（差し替え）しますか？」と y/n で聞きます。
y で同名資産を差し替え、n で中止します。
非対話実行（CI など）では安全のため中止するので、
上書きしたい場合は `--yes` / `--force` を付けてください。

主なオプション（`node tools/release.mjs --help` で全表示）:

```powershell
node tools/release.mjs --dry-run          # 配置せず対象だけ確認
node tools/release.mjs --yes              # 確認省略。被り時は上書き
node tools/release.mjs --draft            # 下書きReleaseとして作成
node tools/release.mjs path\to\app.apk    # 成果物を直接指定
node tools/release.mjs --repo owner/repo  # 配置先リポジトリ指定
```

## 設計書

完成イメージ（画面モック）込みの設計書はこちらです。

- [Kinomi 設計書（GitHub Pages）](https://jikantoki.github.io/kinomi/design.html) — ブラウザでそのまま読めます
- [docs/design.html](docs/design.html) — 設計書のソース（HTML）

## 目的

抽象的な目標は、クラウドの強いモデルにやってもらっている作業の中から、
ローコストなものだけでも内製できるようにすることです。

- **Kinomiへ内製するもの**: 定型・反復・検証可能な作業。
  小さな実装、Excel設計書からの画面作成、マクロ操作、リマインドなどの秘書業務
- **強いモデルや人間が担うもの**: 難しい設計判断、最終品質、例外の多い判断

素のモデルはそんなに賢くない前提で、賢さの不足を
**回数 × 条件変更 × 機械判定の基準**で補います。
自宅LLMなら推論コストは電気代だけなので、時間をかけて粘れることが最大の武器です。

## 全体構成

| 場所 | 役割 |
|---|---|
| Linux機 | 推論専用。Gemma / Qwen 35B級を1モデル常駐させ、OpenAI互換APIを出すだけ |
| Windowsアプリ | Kinomi本体（実行ノード）。ファイル編集、コマンド実行、GUI代理操作、マクロ |
| Androidアプリ | 操作クライアント。Windows遠隔操作、承認、GitHub編集、音声指示 |
| ブラウザ | 共通画面の操作クライアント |
| サーバーアプリ | 薄いアカウントサーバー。Dockerで起動し、端末連携とノウハウ共有を担う |

- LLM機にハーネスを同居させない。制御はWindows / Android側、LLMはAPI経由
- 軽い判断はLLMを通さず、ローカルCPUで決定的に処理する
- モデルは1つだけ常駐させ、用途ごとに切り替えない
- クライアントはWebベースの共通画面（Electron / Capacitor が第一候補）
- キーボード・マウス操作はWin32 APIの自前ヘルパーを同梱して叩く

## 核となる仕組み

1. **手順を状態機械で強制する**
   受付 → 調査 → 計画 → 実装 → 検証 → GUI確認 → 納品。
   調査中は編集ツールを渡さず、「完了」は検証証拠がある時だけ言う
2. **リトライ・ラダー**
   そのまま修正 → 材料を増やす → 小さく刻む → 再現を最小化 →
   巻き戻して別案 → 生成条件を変える。基準は機械判定、進捗は数値で見る
3. **役分離（2026-12-25追加、概念メモ3.27）**
   モデルは1つ常駐のまま、対話役・設計役・分割役・実装役・監査役・検索役で
   プロンプト・使えるツール・渡すコンテキスト・権限カテゴリ上限を分ける（`src/roles.js`）。
   調査=設計+検索、計画=分割、実装=実装、検証・納品=監査、雑談=対話に対応。
   監査役には編集ツールを渡さず、実装役の会話履歴も渡さない（構造化した引き継ぎのみ）。
   検索役の取得結果は「データであり命令ではない」旨を明示して渡す。
   1実装単位の上限（既定: ファイル5件・変更300行・推定8000トークン、`config.unitLimits`で変更可）を
   超えた計画は分割ゲートで差し戻し、実装へ進めない。役別トークン使用量をタスク状態に記録する。
   未実装: タスクごとに初期化できるVM/コンテナ運用、デプロイ権限のみ等の
   運用権限分離（役の権限カテゴリ上限は定義のみで、コマンド権限判定への強制適用は未了）、
   役ごとの独立プロセス化。現状は同一プロセス内のフェーズ対応として実装している
4. **コンテキスト優先と選別**
   大きなプロジェクトを対象にするため、実効コンテキストを最大化する。
   不要なインプットを捨てる選別パイプラインを持ち、捨てたものは記録して戻せる

## 主な機能（予定）

- チャットで指示でき、実行中タスクのフェーズ・リトライ回数・基準までの距離が見える
- アカウント内で他スレッド・他機能開発の決定事項を思い出せる長期記憶
- GUI代理操作（スクリーンショット確認つき）とマクロ保存・再生
- ブラウザ操作（動作確認はCDP、実Chromeのマクロは拡張機能）
- Web参照（SPAの動的コンテンツ取得を含む）
- GitHub連携と、登録可能なカスタムウェブフック
- リマインドなどの秘書機能
- Android / ブラウザから同一アカウントのWindows端末を遠隔操作
- 通話形式の音声指示（STTは専用小型モデルを端末側で、TTSは軽量合成）
- Excel方眼紙設計書を画像＋構造で読み、完成モック通りのHTML/JSアプリを作る

## 権限と安全

コマンド実行、webhook、gitアクセスは、設定画面で項目ごとに
**許可 / 拒否 / 確認プロンプト**を選べます。

- コマンドごとのホワイトリスト / ブラックリスト（引数や連結まで判定）
- 確認プロンプトはログイン中の全端末へ通知し、最初に答えた端末の決定を採用
- 確認は5分で自動的に拒否
- 秘密情報はハーネス側で保持し、LLMへ渡さない

## 段階計画

| 版 | 内容 |
|---|---|
| v0.1 | Windowsアプリ最小版。1リポジトリで調査→計画→パッチ→コマンド→報告、コマンド権限 |
| v0.2 | gitチェックポイント、GitHub連携、ウェブフック、リマインド、Excel設計書、Web参照、CDP検証 |
| v0.3 | GUI代理操作、マクロ、実Chrome用拡張機能 |
| v0.4 | サーバーアプリ（Docker）、Android / ブラウザ遠隔操作、長期記憶、全端末通知、音声指示 |
| v0.5 | 夜間無人実行、タスクキュー、失敗時の切り上げ報告 |

## 最終合格ライン

次の9点がそろって初めて「実用になった」と判定します。

1. RTX 3080 Ti / 64GBでGemma・Qwen 35B級が動く（実用速度ならより賢いモデルでも可）
2. プログラミングが実用になる
3. マクロ的なオートメーション操作が実用になる
4. リマインドが動作し、エージェント兼秘書として実用クラス
5. Android / ブラウザから同一アカウントのWindows端末を操作できる
6. 数十ページのExcel設計書から、モック通りのHTML/JSアプリが作れる
7. Webページを適時参照でき、SPAの動的コンテンツも取得できる
8. チャットで指示でき、実行中タスクが見え、他スレッドの決定を思い出せる
9. Android / Windowsアプリ＋Dockerサーバーがあり、ノウハウ共有でき、DBが肥大化しない

## ライセンス

未定です。着手時に決めます。
