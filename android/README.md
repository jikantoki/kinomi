# Kinomi Android（操作クライアント）

Androidアプリは、ブラウザ版と共通の `../web`（`index.html` + `app.js`）を
Capacitorで包んだ操作クライアントです。役割は遠隔操作に限定します。

- ログイン、デバイス一覧
- 実行デバイス（Windows）へのタスク指示送信
- 承認要求の表示と許可/拒否（5分で自動拒否、first-response-wins）
- ノウハウの閲覧・共有

ハーネス本体の実行（ファイル編集・コマンド・GUI操作）はWindows側で行い、
Android側では行いません。GitHub上のデータを編集してpushする使い方は今後の拡張です。

## 前提

- Node.js 20+ / npm
- Android Studio（SDK・JDK込み）
- Kinomiサーバーアプリ（Docker）が起動していて、端末から到達できるURLがあること
- サーバーURLはアプリ画面で入力し、`localStorage` に保存されます

## セットアップ

```powershell
cd android
npm install
npx cap add android
npx cap sync android
npx cap open android
```

- `capacitor.config.json` の `webDir` は `../web` を指しています。
  `web/` を変更したら `npx cap sync android` で取り込み直してください。
- `npx cap add android` は `android/android/`（ネイティブプロジェクト）を生成します。
  生成物はこのリポジトリではまだ管理していません（初回生成後に要否を決める）。

## ビルド

Android Studioで開いて実機/エミュレータへRunするのが基本です。
コマンドラインでデバッグAPKを作る場合:

```powershell
cd android\android
.\gradlew.bat assembleDebug
```

生成先は `android\android\app\build\outputs\apk\debug\app-debug.apk` です。

## 注意・未確認事項

- **実機ビルド・実機動作は未確認です**（この環境ではAndroid SDKが無いため）。
  Capacitorのバージョン（`^6.0.0`）も実機確認時に最新へ合わせてください。
- サーバーURLが `http://`（平文）の場合、Androidのクリアテキスト通信制限で
  接続できないことがあります。原則 `https://`（Cloudflare Tunnel等）を使ってください。
  LAN内の検証で平文が必要な場合は、生成されたAndroidManifestへの
  `usesCleartextTraffic` 追加を検討してください（本番では付けない）。
- ログインのトークンは WebView の `localStorage` に保存されます。
  端末ロック前提の個人利用を想定しており、Android Keystore連携は未実装です。
- 承認要求の受信は、アプリを開いている間の5秒ポーリングです。
  バックグラウンドのプッシュ通知（FCM等）は未実装なので、
  アプリを閉じている間の承認要求には気付けません（5分で自動拒否になります）。
- サーバー側APIの契約は `../src/remote.js` の冒頭コメントが正です。
  サーバー実装と食い違ったら、そちらに合わせて両方を直してください。
