# Kinomi Browser Bridge（Chrome拡張機能）

Kinomi 本体（Windows側）から、**ログイン済みの実Chrome**をマクロ操作するための拡張機能です。
Kinomi が作った HTML/JS の動作確認は Playwright/CDP（専用プロファイル）側で行い、
この拡張は「普段使いのChrome・既存タブ」への操作専用です。

任意の JavaScript は実行しません。受け付けるのは型付き操作だけです。

| 操作 | 内容 | 主なパラメータ |
|---|---|---|
| `click` | 要素クリック | `target: { selector }` または `{ text }`、`confirm` |
| `input` | テキスト入力 | `target`、`value` |
| `select` | セレクトボックス選択 | `target`、`value`（値または表示ラベル） |
| `scroll` | スクロール | `x` / `y`、または `target` へ移動 |
| `waitFor` | 要素出現待ち | `target`、`timeoutMs`（最大60秒） |
| `getText` | ページ/要素のテキスト取得 | `target`（省略で本文）、`maxChars` |
| `screenshot` | 表示中タブのPNG取得 | （background が `captureVisibleTab` で処理） |

要素指定は CSSセレクタ優先、なければ表示テキストの部分一致（完全一致を優先）で探します。

## 安全の考え方

- **許可サイトリスト方式**: popup で許可したオリジン（`https://example.com` 単位）でしか操作しません。
  全サイト常時許可（`<all_urls>`）は使いません。Chrome のホスト権限も
  `optional_host_permissions` で、許可したサイト分だけ付与します。
- **パスワード・決済系入力の拒否**: `type=password`、`autocomplete` の
  `current-password` / `cc-number` / `one-time-code` 等、名前・ID・プレースホルダに
  パスワード/カード番号等を含む欄への `input` は拡張側で拒否します。
- **送信・購入系クリックの確認**: ラベルに「送信」「購入」「注文確定」「削除」「send」「checkout」等を
  含む要素は、`confirm: true` が無い限りクリックを拒否し、`confirmation-required` を返します。
  Kinomi 本体側でユーザー承認を取ってから `confirm: true` で再送してください。
- **ローカルポートを開かない**: 本体との通信は Native Messaging のみです。
  接続相手は拡張IDで固定されます（ホストマニフェストの `allowed_origins`）。

## 読み込み手順（開発用）

1. Chrome で `chrome://extensions` を開く
2. 右上の「デベロッパー モード」を有効化
3. 「パッケージ化されていない拡張機能を読み込む」でこの `extension/` フォルダを選ぶ
4. 表示された**拡張機能ID**（32文字）を控える。Native Messaging ホスト登録に必要です
5. 操作したいサイトを開き、ツールバーの拡張アイコン →「このサイトを許可する」
   （Chrome の権限確認ダイアログで許可）

## Native Messaging ホスト登録（Windows）

Kinomi 本体側に、標準入出力でメッセージをやり取りするホストプログラムが必要です
（本体側の実装はこのフォルダの担当範囲外）。プロトコルは Chrome 標準で、
「4バイトのリトルエンディアン長さ + UTF-8 JSON」です。

拡張へ送るメッセージ:

```json
{ "id": "req-1", "action": { "type": "click", "target": { "text": "次へ" } } }
```

拡張からの応答:

```json
{ "id": "req-1", "result": { "ok": true, "label": "次へ" } }
```

失敗時は `result.ok` が `false` で、`result.error` に理由
（`origin-not-allowed` / `element-not-found` / `sensitive-input-refused` /
`confirmation-required` / `wait-timeout` など）が入ります。
操作対象タブは既定でアクティブタブ、`action.tabId` で明示指定もできます。

### 1. ホストマニフェストを作る

例: `C:\Users\<ユーザー名>\AppData\Local\Kinomi\com.kinomi.host.json`

```json
{
  "name": "com.kinomi.host",
  "description": "Kinomi Browser Bridge host",
  "path": "C:\\Users\\<ユーザー名>\\AppData\\Local\\Kinomi\\kinomi-host.exe",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://<拡張機能ID>/"
  ]
}
```

`path` はホストプログラム（exe またはバッチ等）の絶対パス、`allowed_origins` の
拡張機能IDは読み込み時に控えたものに置き換えます。

### 2. レジストリに登録する

管理者権限は不要です（HKCU）。コマンドプロンプトで:

```bat
reg add "HKCU\Software\Google\Chrome\NativeMessagingHosts\com.kinomi.host" /ve /t REG_SZ /d "C:\Users\<ユーザー名>\AppData\Local\Kinomi\com.kinomi.host.json" /f
```

Edge で使う場合は `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.kinomi.host` にも同様に登録します。

### 3. 接続確認

拡張アイコンの popup で「Kinomi本体（Native）」が「接続中」になれば成功です。
「未接続」の場合は、ホストマニフェストのパス・拡張機能ID・レジストリ登録先を
確認してください（popup に Chrome からのエラー文が表示されます）。

## ファイル構成

- `manifest.json` — Manifest V3。権限は `activeTab` / `storage` / `nativeMessaging` / `scripting` のみ
- `background.js` — service worker。Native Messaging 接続、許可リスト判定、操作中継、スクリーンショット
- `content.js` — 型付き操作の実行と安全判定（パスワード欄・危険ラベル）
- `popup.html` / `popup.js` — 接続状態・現在タブ・許可サイトの表示と追加/削除

content script は常駐させず、操作時に `scripting.executeScript` で注入します
（許可していないサイトではコード自体が動きません）。

## 未確認事項

- 実Chromeでの読み込み・Native Messaging 接続・各操作の動作（ホストプログラム側の実装待ち）
- React 等のフレームワーク製ページでの `input`（ネイティブセッター＋イベント発火で
  対応していますが、サイトごとの差異は未検証）
- `screenshot` の応答サイズ（PNG の data URL をそのまま返すため、大きな画面では
  Native Messaging の 1MB 制限に当たる可能性があります。必要なら本体側で
  縮小・分割を検討）
- iframe 内要素の操作（現状はトップフレームのみ）
- 拡張機能IDは読み込み方法で変わるため、配布時は署名付きパッケージ化と
  ID固定（`key` フィールド）の検討が必要
