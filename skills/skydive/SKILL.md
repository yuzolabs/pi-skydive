---
name: skydive
description: pi-skydive 拡張の /skydive コマンド（start, stop, ping, doctor, settings）、IPC プロトコル、検証手順を案内する。`/skydive` や pi-skydive の操作・確認・状態診断を求められたときに使う。
---

# pi-skydive 拡張ガイド

`pi-skydive` は Pi 拡張を提供するパッケージ。エントリポイントは `src/index.ts`、Pi マニフェストは `package.json` の `pi.extensions` と `pi.skills`。

## コマンド

- `/skydive start`: ネイティブヘルパー（Rust の `pi-skydive-native`）を起動し、stdio NDJSON で接続する。すでに起動している場合も一度停止して起動し直す。
- `/skydive stop`: ヘルパーを停止し、子プロセスを終了する。
- `/skydive ping`: 接続中のヘルパーへ ping コマンドを送る。
- `/skydive doctor`: 状態、セッション ID、ネイティブ版、バイナリパス、割り込み世代、最後の停止理由、プロトコルエラー数を表示する。
- `/skydive settings`: 現在の設定を表示する（承認モードは `final_approval`、音声は `off` の表示のみ）。

## 現在の機能範囲

現在のネイティブヘルパーはモックである。実際のデスクトップ入力、画面観察、音声、HUD、専用ブラウザ、承認 UI は未実装。

## ネイティブバイナリの解決

ネイティブ実行ファイルは環境変数 `SKYDIVE_NATIVE_BIN` で指定できる。未指定時は `native/target/release` または `native/target/debug` 配下の `pi-skydive-native` を使用する。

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
