# Kinomi Android（操作クライアント）

Androidアプリは、ブラウザ版と共通の `../web`（`app.html` + `app.js`）を
Capacitorで包んだ操作クライアントです。役割は遠隔操作に限定します。

> **注意（v0.15）**: `web/index.html` は検索向けのサービス紹介ページになり、
> 操作UI（チャット）は `web/app.html` へ移設されました。`webDir` は `../web` のままなので、
> そのままだとアプリ起動時に紹介ページが開いてしまいます。
> **アプリ起動時は `app.html` を開く設定が必要です**
> （例: Capacitorの `server` 設定や、ネイティブ側で初期URLを `app.html` に指定する）。
> 実機ビルド時にこの設定を行ってください。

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

## アラーム（完了・承認要求を大きい音で知らせる）

作業を頼んで寝てしまっても気づけるよう、承認要求とタスク完了/失敗の通知受信時に
アラームを鳴らせます（画面の「アラーム」欄、既定ON、「アラームテスト」で確認可能）。

- Web側: `../web/alarm.js` が Capacitor プラグイン `KinomiAlarm` を優先し、
  無ければ Web Audio（gain最大）＋振動＋WakeLock にフォールバックします。
  ブラウザでは端末音量・マナーモードは上書きできません。
- Android側: `native/KinomiAlarmPlugin.java` が `STREAM_ALARM` の音量を最大化し
  （元の音量は保存して終了時に復元）、アラーム音を `USAGE_ALARM` でループ再生
  しながら振動します。既定30秒で自動停止、「止める」でも止まります。

### 組み込み手順（`npx cap add android` の後）

1. `native/KinomiAlarmPlugin.java` を
   `android/android/app/src/main/java/xyz/enoki/kinomi/` へコピーする。
2. `MainActivity.java` にプラグインを登録する:

```java
package xyz.enoki.kinomi;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(KinomiAlarmPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
```

3. `android/android/app/src/main/AndroidManifest.xml` の `<manifest>` 直下に
   権限を追加する（いずれも通常権限で、実行時許可ダイアログは出ません）:

```xml
<uses-permission android:name="android.permission.VIBRATE" />
<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />
<!-- 将来プッシュ通知で起こす場合に必要（Android 13+ は実行時許可も必要） -->
<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />
```

### 鳴る条件と限界（正直なところ）

- アラームストリームはマナーモード（サイレント/バイブ）でも鳴るのが Android の
  仕様です。ただし端末メーカーの実装差で例外があり得ます。
- 「おやすみモード（Do Not Disturb）」でアラームが許可されていない設定だと
  鳴らないことがあります。おやすみモード側でアラーム許可を確認してください。
- アプリのプロセスが殺されている間は鳴りません。現状はアプリ表示中の
  ポーリング受信が前提で、バックグラウンドで起こす仕組み（FCM＋
  フルスクリーン通知等）は未実装です。寝る前にアプリを開いたままにしてください。
- 音量最大化はアラームストリームのみで、メディア音量等は変えません。
  終了時に元の音量へ戻します。

## 注意・未確認事項

- **実機ビルド・実機動作は未確認です**（この環境ではAndroid SDKが無いため）。
  Capacitorのバージョン（`^6.0.0`）も実機確認時に最新へ合わせてください。
- アラームプラグイン（`native/KinomiAlarmPlugin.java`）も**未コンパイル・実機未確認**です。
  実機では「アラームテスト」で、最大音量再生・振動・30秒自動停止・音量復元・
  マナーモード/おやすみモードでの挙動を確認してください。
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
