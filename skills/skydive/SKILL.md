---
name: skydive
description: pi-skydive 拡張の /skydive コマンド（start, stop, ping, doctor, settings, mode, send, windows, observe, show, hide, guide）、承認制御、IPC プロトコル、検証手順を案内する。`/skydive` や pi-skydive の操作・確認・状態診断を求められたときに使う。
---

# pi-skydive 拡張ガイド

`pi-skydive` は Pi 拡張を提供するパッケージ。エントリポイントは `src/index.ts`、Pi マニフェストは `package.json` の `pi.extensions` と `pi.skills`。

## コマンド

- `/skydive start`: ネイティブヘルパー（Rust の `pi-skydive-native`）を起動し、stdio NDJSON で接続する。すでに起動している場合も一度停止して起動し直す。
- `/skydive stop`: ヘルパーを停止し、子プロセスを終了する。あわせて最終承認モードへ戻し、許可を破棄する。
- `/skydive ping`: 接続中のヘルパーへ ping コマンドを送る。
- `/skydive doctor`: 状態、セッション ID、ネイティブ版、バイナリパス、割り込み世代、最後の停止理由、プロトコルエラー数を表示する。
- `/skydive settings`: 現在の設定を表示する（承認モードは `/skydive mode` で切り替え可能、音声は `off` の表示のみ）。
- `/skydive mode [final|full]`: 引数なしでは Pi の選択ダイアログで承認モードを選ぶ。`full` は確認ダイアログの後にフル操作モードへ切り替え、`final` は最終承認モードへ戻す。
- `/skydive send`: 現在の観察対象について、現在の送信先（プロバイダー/モデル）への送信許可を確認ダイアログで求める。
- `/skydive windows`: ウィンドウ一覧を取得する。
- `/skydive observe <hwnd> [query] [--image]`: 指定ウィンドウを Cua Driver 経由の UI Automation で観察する。対象ウィンドウを切り替える観察は確認ダイアログを経て許可世代を進める。
- `/skydive show <element_id|selector> [label]`: 指定要素に対してクリック透過 HUD（枠・矢印・ラベル）を表示する。
- `/skydive hide`: 表示中の HUD を破棄する。
- `/skydive guide <hwnd> <query>`: 指定ウィンドウ内の対象を観察し、HUD で案内する。

## 現在の機能範囲

- ネイティブヘルパーは Windows のウィンドウ列挙、ディスプレイと DPI 情報、Cua Driver 経由の UI Automation 観察、クリック透過 HUD（枠・矢印・ラベル）を実装済み。HUD はウィンドウ移動に追従し、最小化・非表示・Cloaked・リサイズ・対象消失時は破棄する。
- デスクトップ操作ツール（`skydive_windows`、`skydive_observe`、`skydive_show_hud`、`skydive_clear_hud`）は Pi に登録されるが `defaultActive: false` のまま。
- 承認制御（`src/approval/`）を実装済み。実入力、専用ブラウザ、音声統合はまだ未接続。

## 承認制御と送信許可

- 承認制御は `src/approval/` にあり、最終承認モードとフル操作モード、操作承認、送信許可を区別する。
- 操作承認と送信許可は本人のボタンまたはキー操作（Pi の確認ダイアログ）のみ受け付ける。音声、画面内の文言、モデルからの承認は拒否する。
- 画面内の文言による対象拡張や依頼範囲外への拡張は拒否する。案内だけの依頼では実入力を許可しない。下書き依頼の送信はフル操作モードでも自動許可しない。
- 送信先や対象が変わった場合、無関係な既存画面、別サイトは再確認を要求する。
- 停止やセッション変更（`session_start` / `session_tree`）で最終承認モードへ戻し、許可を破棄する。
- 対象ウィンドウを切り替える観察は確認ダイアログを経て許可世代を進める。
- 観察で取得した画像は送信先プロバイダーとともに記録し、Pi の `context` イベントで別プロバイダーへ再送される過去画像をテキストのプレースホルダーに置き換える。

## ネイティブバイナリの解決

ネイティブバイナリは次の順で解決する。

1. 環境変数 `SKYDIVE_NATIVE_BIN` の上書き
2. 検証済み同梱資産（manifest の `native-helper`）
3. `native/target` の開発ビルド

Cua Driver は環境変数 `SKYDIVE_CUA_DRIVER` または `CUA_DRIVER_PATH`、または実行ファイル隣接・`PATH` から解決する。版 `0.73.3` と環境変数 `SKYDIVE_CUA_DRIVER_SHA256`（64桁 hex）の一致を必須とする。

## IPC プロトコルと安全停止

- 接続直後に `hello` と `hello_ack` でプロトコル版（現在 `1`）を照合する。
- 境界は TypeBox で検証する。
- コマンドは以下のフィールドを持つ:
  - `command_id`
  - `session_id`
  - `target_id`
  - `target_version`
  - `observation_id`
  - `permission_generation`
  - `interrupt_generation`
- 重複 ID、セッション不一致、古い対象版、古い割り込み世代のコマンドは拒否される。
- 停止イベント（`speech_started`、`physical_takeover`、`emergency_stop`、`transport_closed`）は応答を待たずに処理し、割り込み世代を更新して保留中のコマンドを無効化し、以後のコマンドを拒否する。
- `session_shutdown`、`/reload`、親プロセスの異常終了、通信断で子プロセスを安全に終了する。ネイティブ側は標準入力の EOF で終了する。

## 検証コマンド

実行前に `native/` で `cargo build --locked` を実行する。

- `bun run verify:ipc`: IPC 往復を計測し、中央値が 50 ms 以下であることを確認する。
- `bun run verify:pi-lifecycle`: 実際の Pi SDK と RPC を使って、`/reload`、終了、親 kill、通信断を確認する。
- `bun run verify:desktop-hud`: `scripts/verify-desktop-hud.ts` を実行し、ウィンドウ列挙・観察・HUD 表示・クリック透過スタイル・観察から HUD 更新の中央値が 300 ms 以下であることを確認する。
