# Kinomi Win32ヘルパー

GUI代理操作の実行部。Kinomi本体（`src/gui.js`）から子プロセスとして起動され、
stdin/stdout の JSON Lines でやり取りする。外部依存なし（Win32 API + WIC のみ）で、
管理者権限も不要。

## ビルド

前提: Visual Studio Build Tools（「C++によるデスクトップ開発」ワークロード）。

```powershell
cd native\win32-helper
.\build.ps1
```

`kinomi-helper.exe` がこのフォルダにできる。`cl.exe` が見つからない場合は
スクリプトがインストール手順を表示する。

手動確認:

```powershell
echo {"id":1,"cmd":"ping"} | .\kinomi-helper.exe
# {"id":1,"ok":true,"result":{"pong":true,"version":"0.3.0","pid":...}}
echo {"id":2,"cmd":"foreground"} | .\kinomi-helper.exe
```

## プロトコル

要求1行 = JSON 1個。応答も1行。

```json
{"id":1,"cmd":"click","args":{"x":100,"y":200,"button":"left","expectTitle":"メモ帳"}}
{"id":1,"ok":true,"result":{"done":true,"foreground":{"title":"...","className":"...","process":"notepad.exe","pid":1234}}}
{"id":1,"ok":false,"code":"foreground_mismatch","error":"前面ウィンドウが想定と違います..."}
```

| cmd | args | result |
|---|---|---|
| `ping` | なし | `{pong, version, pid}` |
| `foreground` | なし | `{title, className, process, pid}` |
| `screenshot` | なし | `{format:"png", width, height, base64}`（仮想画面全体） |
| `move` | `x, y, expectTitle?` | `{done, foreground}` |
| `click` | `x, y, button?(left/right/middle), double?, expectTitle?` | 同上 |
| `type` | `text, expectTitle?` | 同上 |
| `key` | `keys:["ctrl","s"], expectTitle?` | 同上 |
| `scroll` | `x, y, deltaY, deltaX?, expectTitle?`（120=1ノッチ） | 同上 |
| `alarm` | `seconds?`（既定10、上限600）, `maxVolume?`（既定true） | `{done, seconds, maxVolume}`（鳴り終わってから応答） |

`alarm` は作業完了通知用。`maxVolume` 時は `VK_VOLUME_UP` を50回送って
マスター音量を最大化し（ミュートも通常はこれで解除される）、
`Beep()` で 880Hz / 1320Hz を0.4秒間隔で交互に鳴らし続ける。
寝ていても気づける音量になる代わり、**元の音量には戻らない**ので注意。
ヘルパーが無い環境向けの PowerShell フォールバック等は `src/alarm.js` 参照。

座標は仮想画面（全モニタ）の物理ピクセル。プロセスは Per-Monitor DPI Aware V2 を
宣言するので、スクリーンショットのピクセル座標とそのまま一致する想定。

## 安全策

- **前面確認**: 入力系コマンドに `expectTitle` を渡すと、実行直前に前面ウィンドウの
  タイトルを調べ、部分一致しなければ入力せず `foreground_mismatch` エラーにする。
  Kinomi側は「スクショ→前面確認→操作→スクショで再確認」の順で使う。
- **緊急停止**: プロセスを終了すれば即止まる（`src/gui.js` の `stop()`）。
  常駐はせず、Kinomi本体の子プロセスとしてだけ動く。
- **入力方式**: テキストは `SendInput` の Unicode モード（IME状態に依存しない）、
  ショートカットはスキャンコード。マウスは仮想画面全体への絶対座標。

## 制限（仕様）

- 管理者権限で動いているアプリへは入力できない（UIPI）。Kinomiを管理者実行で
  回避するのではなく、失敗として報告して人間に渡す方針。
- UACダイアログ、ロック画面、セキュアデスクトップは操作できない。
- UI Automation（要素単位の操作）は未実装。現状は座標+前面確認のみ。
  リモートデスクトップ内・Canvas・ゲーム等、UIAが届かない場所でも同じ方式で動く。

## 未確認事項（Windows実機での確認待ち）

このヘルパーは開発環境（Linux）ではコンパイルできないため、以下は未確認。
Windows機でビルド後に確認すること。

- [ ] `build.ps1` で警告・エラーなくビルドできるか（MSVCのバージョン差）
- [ ] `ping` / `foreground` の応答、メモ帳への `type`（日本語含む）と `key`（ctrl+s）
- [ ] `screenshot` のPNGが正しく開けるか、マルチモニタ・DPIスケーリング時の
      座標とスクショのピクセルが一致するか
- [ ] Excel・ブラウザ・リモートデスクトップ内アプリへのクリック/入力
- [ ] `expectTitle` 不一致時に本当に入力されないか
- [ ] `alarm` で音量が最大化され、指定秒数鳴って応答が返るか
      （`echo {"id":3,"cmd":"alarm","args":{"seconds":3}} | .\kinomi-helper.exe`）
