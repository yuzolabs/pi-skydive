---
name: skydive
description: pi-skydive 拡張の /skydive コマンド（start, stop, ping, doctor, settings, mode, send, windows, observe, show, hide, guide, voice）、承認制御、IPC プロトコル、検証手順を案内する。`/skydive` や pi-skydive の操作・確認・状態診断を求められたときに使う。
---

# pi-skydive 拡張ガイド

`pi-skydive` は Pi 拡張を提供するパッケージ。エントリポイントは `src/index.ts`、Pi マニフェストは `package.json` の `pi.extensions` と `pi.skills`。

## コマンド

- `/skydive start`: ネイティブヘルパー（Rust の `pi-skydive-native`）を起動し、stdio NDJSON で接続する。すでに起動している場合も一度停止して起動し直す。
- `/skydive stop`: ヘルパーを停止し、子プロセスを終了する。あわせてマイク・再生・ネイティブヘルパーのリソースを解放し、最終承認モードへ戻して許可を破棄する。
- `/skydive ping`: 接続中のヘルパーへ ping コマンドを送る。
- `/skydive doctor`: 状態、セッション ID、ネイティブ版、バイナリパス、割り込み世代、最後の停止理由、プロトコルエラー数、`voice_state`、`voice_generation` を表示する。
- `/skydive settings`: 現在の設定を表示する（承認モード、音声状態、出力言語、選択デバイス、AEC の on/off）。
- `/skydive mode [final|full]`: 引数なしでは Pi の選択ダイアログで承認モードを選ぶ。`full` は確認ダイアログの後にフル操作モードへ切り替え、`final` は最終承認モードへ戻す。
- `/skydive send`: 現在の観察対象について、現在の送信先（プロバイダー/モデル）への送信許可を確認ダイアログで求める。
- `/skydive windows`: ウィンドウ一覧を取得する。
- `/skydive observe <hwnd> [query] [--image]`: 指定ウィンドウを Cua Driver 経由の UI Automation で観察する。対象ウィンドウを切り替える観察は確認ダイアログを経て許可世代を進める。
- `/skydive show <element_id|selector> [label]`: 指定要素に対してクリック透過 HUD（枠・矢印・ラベル）を表示する。
- `/skydive hide`: 表示中の HUD を破棄する。
- `/skydive guide <hwnd> <query>`: 指定ウィンドウ内の対象を観察し、HUD で案内する。
- `/skydive voice start`: 音声資産を設定し、マイクキャプチャと音声モードを開始する（マイクの開始はユーザーコマンドのみで行う）。
- `/skydive voice stop`: 音声キャプチャを停止し、再生をキャンセルする。
- `/skydive voice resume`: 割り込み後や再観察後にユーザーの指示で操作を再開する。
- `/skydive voice status`: 音声状態、有効状態（active）、デバイス、発話中（speaking）、AEC/バージイン、認識・合成の準備状態、出力言語、再生中（playback active）を表示する。
- `/skydive voice language ja|en`: 出力音声の言語を設定する。ネイティブセッションが起動中の場合は音声設定も再適用する。
- `/skydive voice device [list|<id>]`: 入力デバイスの一覧表示またはデバイス選択を行う。音声モードが有効な場合はキャプチャを再起動する。

## 現在の機能範囲

- ネイティブヘルパーは Windows のウィンドウ列挙、ディスプレイと DPI 情報、Cua Driver 経由の UI Automation 観察、クリック透過 HUD（枠・矢印・ラベル）を実装済み。HUD はウィンドウ移動に追従し、最小化・非表示・Cloaked・リサイズ・対象消失時は破棄する。
- デスクトップと専用ブラウザの実操作は統合済み。ネイティブヘルパーでライブ音声キャプチャとリアルタイム VAD（`native/src/audio/`）、エコーキャンセラー（`native/src/audio/aec.rs`）によるバージイン、ローカル音声認識・音声合成・再生ランタイム（`native/src/audio/speech.rs`、`native/src/audio/playback.rs`）を実装済み。音声イベントで駆動する割り込み・一時停止制御と状態機械（`src/voice/interruption.ts`）、音声コマンド（`/skydive voice ...`）、Pi 音声会話統合、環境変数・ローカル配置による音声資産解決も実装済み。一方、Silero ONNX 統合および署名済み資産検証との接続はまだ未実装。
- 承認制御（`src/approval/`）と共通操作ゲート（`src/operation/`）を実装済み。承認モードやフル操作モードへの昇格はモデルが呼べるツールとして公開せず、`/skydive mode` のみで切り替える。

## ツール一覧

すべてのツールは `executionMode: "sequential"`、`defaultActive: false` で Pi に登録される。

- `skydive_windows`: ウィンドウ一覧を取得する。
- `skydive_observe`: 指定ウィンドウを観察する。
- `skydive_show_hud`: 指定要素に対してクリック透過 HUD を表示する。
- `skydive_clear_hud`: 表示中の HUD を破棄する。
- `skydive_act`: 現在の観察対象ウィンドウにデスクトップ実入力を行う（`mouse_move`、`click`、`element_click`、`drag`、`scroll`、`text`、`key`、`window_focus`、`window_move`、`window_resize`）。各アクションは任意の `draft`（boolean）と `guidance_only`（boolean）を受け付け、`draft: true` は下書き依頼として送信操作をフル操作モードでも拒否し、`guidance_only: true` は案内のみとして実入力を拒否する。`text` アクションは文字列に `\n` または `\r` を含む場合、Enter キーによる送信として分類され、操作承認が必要になり、`draft: true` では拒否される。
- `skydive_browser_tabs`: 専用ブラウザのタブを操作する（`list`、`open`、`close`、`activate`）。読み取り専用の `list` は操作承認を要求しない。`draft` / `guidance_only` / `important` は受け付けない。
- `skydive_browser_observe`: 専用ブラウザのページ構造・フォーム・ダウンロード情報を取得する（`snapshot`、`list_fields`、`list_downloads`）。読み取り専用の `list_downloads` は操作承認を要求しない。`draft` / `guidance_only` / `important` は受け付けない。
- `skydive_browser_act`: 専用ブラウザのタブに対して操作を行う（`navigate`、`click`、`fill`、`check`、`select`、`upload`、`cancel_download`）。全アクションは任意の `draft`、`guidance_only`、`important`（各 boolean）を受け付ける。`draft` と `guidance_only` は `skydive_act` と同じ意味で、`important: true` は影響不明の操作として最終承認モードで操作承認を要求する。`upload` は常に重要操作として扱われ、承認プロンプトにファイルパスが表示される。外部ナビゲーションの承認プロンプトには遷移先 URL が表示される。
- `skydive_stop`: 緊急停止を実行し、デスクトップとブラウザの全操作を停止して未実行キューを破棄し、押下中のキー・マウスボタンを解放して最終承認モードへ戻す。

## 共通操作ゲート（`src/operation/`）

- 実行直前にセッション・対象・観察 ID・許可世代・割り込み世代を再検証する。
- 操作グラントは一度だけ消費する。
- 重複 `operationId` を拒否する。
- 停止時および割り込み時に未実行キューを破棄する。
- 割り込み中は新規操作を理由 `interrupted` で拒否し、実行中の操作を中断（送信後は結果不明扱い）し、`ApprovalController.invalidatePending()` を呼ぶ。割り込み後に確定された保留中の操作承認・送信許可プロンプトは `approval_invalidated` で拒否する。
- 結果不明時は自動再試行しない。
- デスクトップと専用ブラウザで共通の停止状態（`StopController`）を使う。`StopController` は終端停止（`stop()`）と割り込み（`interrupt("speech_started")` / `resume()`）を分離する。`interrupt("speech_started")` は操作を一時停止して割り込み世代を進め、中断・割り込みリスナーに通知する一方、ネイティブプロセスとセッションは維持する。`resume()` は割り込み世代を戻さずに一時停止を解除する。`stop()` は物理介入・緊急停止・通信断・ユーザー停止で終端停止し、最終承認モードへ戻す。

## デスクトップ実入力（`native/src/input/`）

- Win32 `SendInput` とウィンドウ API で実入力を実行する。
- IPC の `desktop_act` は対象ウィンドウに限定（target-scoped）され、現在の観察が必要。ウィンドウが移動・リサイズされた場合は再観察を要求する（`stale_observation`）。
- 押下中のキーとマウスボタンを追跡し、緊急停止時および割り込み時に解放する。
- 割り込み中（一時停止中）はデスクトップ入力をブロックし、`desktop_act` はエラーコード `paused` を返す。`observe` または `resume` の成功で一時停止状態を解除する。
- 物理介入検出は最後の入力 tick と合成入力後の baseline を比較し、実ユーザーの入力を検出すると `physical_takeover` の停止イベントを送る。
- 停止後は新しい入力を拒否し、`/skydive start` で再開する。

## ブラウザ実入力（`src/browser/`）

- ページ遷移、タブの作成・切り替え・終了、DOM ノードのクリック（`node_id` と `scene_revision` が必須）、フォーム入力、チェックボックス・選択肢の操作、ファイルアップロード、ダウンロード一覧・キャンセルを扱う。
- 外部オリジンへの遷移は承認者の許可が必要で、許可済みオリジンのみナビゲーションガードが通す。
- 入力直前に停止状態と承認者を再確認する。
- DOM 変更後の古い要素参照は `stale_element` で拒否する。
- 停止時は待機中のドライバー呼び出しも中断する。割り込み中もブラウザ入力をブロックする。
- ページ構造の取得は送信許可と接続する。

## 音声キャプチャとリアルタイム VAD（`native/src/audio/`）

- `capture.rs`: Windows winmm `waveIn` による 16kHz モノラル i16 のキャプチャ、入力デバイス列挙、既定デバイス解決を行う。キャプチャスレッドは停止・破棄時にデバイスを解放し、エラーはキャプチャエラーとして送出する。
- `ring.rs`: サンプルのリングバッファを提供する。
- `resample.rs`: 16kHz モノラルへのフォーマット正規化を行う。
- `aec.rs`: `EchoCanceller`（NLMS 適応フィルタ、デフォルト 1024 タップ、ステップサイズ 0.5、ダブルトーク比 0.5。近端発話検出中は適応を凍結し、非有限値を検出した場合はフィルタをリセットして失敗状態にする）と、`PlaybackReference`（再生 ID 単位でスコープされ、キャプチャフレームごとに進む共有再生参照バッファ）を提供する。
- `voice.rs`: `VoiceRuntime` として 512 サンプルフレームの VAD 処理、プレロールバッファ、発話の保持、音声イベント、音声エラー処理を扱う。リアルタイム VAD はリポジトリ内のエネルギー VAD（`EnergyVad` / `VoiceActivityGate`）を使用しており、Silero ONNX 統合は未実装。`SpeechRuntime` と同じ `PlaybackReference` を共有する。再生中に AEC が有効な場合は参照バッファでマイクフレームをクリーニングし、4 フレームのウォームアップ中はプレロールバッファを満たしつつ（発話頭を保持）VAD を抑制した後、クリーニング済みフレームで VAD を実行して近端発話で `speech_started`（バージイン）を発火させる。AEC が無効または失敗した場合は、再生中とループバックテール中の VAD を抑制するフォールバックに切り替え、自己エコーによる誤割り込みを防ぐ。
- マイクは音声キャプチャが有効な間だけ開き、`voice_stop`、`shutdown`、停止イベント、セッション破棄で解放する。マイク切断などのキャプチャエラー時はキャプチャを停止し、`audio_error` を送出する。
- 本実装では音声データを永続化せず、外部にも送信しない。
- 拡張ランタイムは `audio_error` を受け取ると音声モードと操作を停止して最終承認モードへ戻し、ユーザーに通知する。`speech_started` / `speech_final` は割り込み制御へ転送し、`speech_final` は `text` が存在する場合のみ発話処理を起動する。`speech_started` 発生時はネイティブセッションが再生中の音声をキャンセルして `playback_cancelled` を送出し、拡張ランタイムも `cancel_speech` を送信して従来どおり操作を一時停止する。
- 単体テストでは合成エコーと近端発話を使用している。実機のスピーカーやヘッドセットでの検証（AEC の効果、自己エコーによる誤割り込み、バージイン遅延）はこの環境では未実施。

## ローカル音声認識・音声合成と再生（`native/src/audio/`）

- `playback.rs`: Windows winmm `waveOut` による 16kHz モノラル PCM の再生と、`waveOutReset` によるキャンセルを行う。非 Windows 環境ではエラーを返す。
- `speech.rs`: `SpeechRuntime`、`SpeechRecognizer` / `SpeechSynthesizer` トレイト、WAV のエンコード/デコード、日本語文字に基づく `detect_language` ヒューリスティックを実装する。`WhisperCliRecognizer` は発話ごとに一時 WAV を作成して `whisper-cli.exe` を呼び出し、`PiperCliSynthesizer` は発話ごとに一時 WAV を作成して Piper CLI を呼び出す。バックグラウンド認識スレッドと、古い再生イベントを破棄しつつ新規 `speak` で前の再生をキャンセルするバックグラウンド再生スレッドを持つ。再生開始時に共有 `PlaybackReference` を開始し、完了・キャンセル・エラー時に停止する。新規 `speak` または `cancel_playback` は直前の参照バッファも停止する。
- 資産パスは `speech_configure` コマンドで設定する。拡張ランタイムは環境変数または `native/target/voice-assets` から資産パスを解決する。署名済み資産検証との接続は未実装。
- `voice_stop`、停止イベント、`shutdown`、セッション破棄は再生をキャンセルする。
- 拡張ランタイムは `configureSpeech`、`speechStatus`、`speak`、`cancelSpeech` を提供する。再生開始は `Speaking` 状態へ、終了・キャンセルは `Listening` 状態へ戻り、再生エラーは操作を停止せずに警告を通知する。
- 実資産での検証は既存のオフライン音声検証スクリプトで行う。単体テストはフェイクエンジンを使用しており、ダウンロード済み資産を使った実 CLI/モデル呼び出しは単体テストでは未検証。

## 音声会話統合

- 音声資産は環境変数（`SKYDIVE_WHISPER_BIN`、`SKYDIVE_WHISPER_MODEL`、`SKYDIVE_PIPER_JA_BIN`、`SKYDIVE_PIPER_JA_MODEL`、`SKYDIVE_PIPER_JA_CONFIG`、`SKYDIVE_PIPER_EN_BIN`、`SKYDIVE_PIPER_EN_MODEL`、`SKYDIVE_PIPER_EN_CONFIG`、`SKYDIVE_VOICE_APPDATA`、`SKYDIVE_VOICE_ASSET_ROOT`）で上書きできる。指定がない場合は `package.json` のマニフェストに記載されたファイル名とバイナリディレクトリを使って `native/target/voice-assets` から解決する。資産が不足していても音声キャプチャ自体は開始でき、`/skydive voice status` で認識・合成が未準備（not ready）と表示される。
- 認識された `speech_final` テキストは割り込み制御（`src/voice/interruption.ts`）で分類する。指示（instruction）は前後空白を除去し、空文字と `/` で始まるスラッシュコマンドを拒否し、最大 2000 文字に切り詰めたうえで、プロンプトテンプレート展開を無効化して Pi へユーザーメッセージとして送信する。古い割り込み世代の認識結果は無視する。訂正は対象を再観察して一時停止を維持し、停止依頼と不明な発話はユーザーが `/skydive voice resume` を実行するまで一時停止を維持する。
- アシスタント応答の読み上げは `agent_end` で実行する。最後のアシスタントメッセージのテキストコンテンツブロックのみを抽出し（思考ブロックとツール呼び出しは除外）、前後空白除去・最大 4000 文字に切り詰めて、音声状態が `listening` または `executing` の場合のみ読み上げる。再生失敗時は警告を通知する。
- 安全要件として、音声入力は操作の承認を行えない（承認制御が音声ソースを拒否し、Pi の確認ダイアログにはユーザー入力が必要）。また、スラッシュコマンドの拒否とプロンプト展開の無効化により、音声入力でフル操作モードへ切り替えることはできない（モード変更は `/skydive mode` のみ）。音声データはローカルに留まり、`/skydive stop`、`/reload`、セッション終了時にマイク・再生・ネイティブヘルパーのリソースを解放する。

## 承認制御と送信許可

- 承認制御は `src/approval/` にあり、最終承認モードとフル操作モード、操作承認、送信許可を区別する。
- 操作承認と送信許可は本人のボタンまたはキー操作（Pi の確認ダイアログ）のみ受け付ける。音声、画面内の文言、モデルからの承認は拒否する。
- 画面内の文言による対象拡張や依頼範囲外への拡張は拒否する。案内だけの依頼では実入力を許可しない。下書き依頼の送信はフル操作モードでも自動許可しない。
- 送信先や対象が変わった場合、無関係な既存画面、別サイトは再確認を要求する。
- 最終承認モードで外部サイトのタブを開く操作や外部サイトへのナビゲーションは、操作承認と送信許可の両方を確認する。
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

- 接続直後に `hello` と `hello_ack` でプロトコル版（現在 `4`）を照合する。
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
- ネイティブヘルパーは `interrupt` コマンド（理由 `speech_started`）と `resume` コマンドに対応する。`interrupt` は押下中のキー・マウスボタンを解放し、HUD を消去し、`interrupt_generation` を進めて一時停止状態へ移る（監視は維持する）。応答データは `{ interrupt_generation }`。`resume` または `observe` の成功で一時停止状態を解除する。`emergency_stop` と `shutdown` は従来どおりセッションを終了してリソースを解放する。
- ネイティブヘルパーは音声キャプチャ・VAD 用に以下のコマンドに対応する:
  - `audio_devices`: 入力デバイス一覧 `{ inputs: [{ id, name, is_default }] }` を返す。
  - `voice_start`: 任意引数 `device_id` と任意の `aec_enabled`（boolean、デフォルト有効）を受け取り、マイクを開いて `{ active, device_id?, device_name?, speaking, aec_active?, barge_in? }` を返す。失敗時はエラーコード `audio_failed` を返す。
  - `voice_stop`: マイクを解放し、現在のステータス（`aec_active?` / `barge_in?` を含む）を返す。
  - `voice_status`: 現在のステータス（`aec_active?` / `barge_in?` を含む）を返す。
- ネイティブヘルパーは音声認識・音声合成・再生用に以下のコマンドに対応する:
  - `speech_configure`: すべて任意の文字列引数 `whisper_bin`、`whisper_model`、`piper_ja_bin`、`piper_ja_model`、`piper_ja_config`、`piper_en_bin`、`piper_en_model`、`piper_en_config`、`appdata_dir`、`recognition_language`（`auto`/`ja`/`en`）、`output_language`（`ja`/`en`）を受け取り、`{ recognition_ready, synthesis_ready, output_language, playback_active }` を返す。
  - `speech_status`: 同じステータスオブジェクト `{ recognition_ready, synthesis_ready, output_language, playback_active }` を返す。
  - `speak`: `text`（空不可、最大 10000 文字）と任意の `language` を受け取り、`{ playback_id }` を返す。エラー時はコード `speech_failed` または `invalid_message` を返す。
  - `cancel_speech`: 現在の再生をキャンセルする。
- ネイティブヘルパーは以下の音声関連イベントを送出する:
  - `speech_started`: `session_id`、`utterance_id` を持つ。
  - `speech_final`: `session_id`、`utterance_id` を持つ。認識完了後は `text` と `language` を含み、音声認識が未設定の場合は従来どおり `text` なしで送出する。
  - `audio_error`: `session_id`、`code`、`message` を持つ。認識失敗時はコード `recognition_failed` を使用する。
  - `playback_started` / `playback_finished` / `playback_cancelled` / `playback_error`: `playback_id` と `message` を持つ。
- 停止イベント（`speech_started`、`physical_takeover`、`emergency_stop`、`transport_closed`）は応答を待たずに処理し、割り込み世代を更新して保留中のコマンドを無効化する。終端停止イベントでは以後のコマンドを拒否する。
- 音声割り込み状態機械（`src/voice/interruption.ts`）は `Idle`、`Listening`、`Executing`、`Speaking`、`Interrupted`、`Recognizing`、`Reobserving`、`Paused`、`Stopped` を持つ。`Executing` / `Speaking` 中の音声開始は割り込みを起こし、`Listening` 中の音声開始は認識のみ開始する。音声確定時は発話を分類し、訂正（`違う`、`じゃなくて`、`の方`、英語の wrong/instead/no など）は `Reobserving` へ移して新規入力を実行せずに再観察を起動し、停止依頼（`止めて`、`Stop`、`待って` など）と不明な発話は `Paused` にとどめてユーザーの再開操作を待つ。古い割り込み世代の認識結果は無視する。
- `session_shutdown`、`/reload`、親プロセスの異常終了、通信断で子プロセスを安全に終了する。ネイティブ側は標準入力の EOF で終了する。

## 検証コマンド

実行前に `native/` で `cargo build --locked` を実行する。

- `bun run verify:ipc`: IPC 往復を計測し、中央値が 50 ms 以下であることを確認する。
- `bun run verify:pi-lifecycle`: 実際の Pi SDK と RPC を使って、`/reload`、終了、親 kill、通信断を確認する。
- `bun run verify:desktop-hud`: `scripts/verify-desktop-hud.ts` を実行し、ウィンドウ列挙・観察・HUD 表示・クリック透過スタイル・観察から HUD 更新の中央値が 300 ms 以下であることを確認する。
- `bun run verify:browser`: `scripts/verify-browser.ts` を実行し、専用ブラウザ操作を確認する。
- `bun run verify:operation`: `scripts/verify-operation.ts` を実行し、操作ゲート、承認、停止、ブラウザの待機中停止、セッション変更、モデル変更を確認する。
- `bun run verify:voice`: `scripts/verify-voice.ts` を実行し、モックのネイティブトランスポートを用いて音声割り込み停止遅延の中央値が 150 ms 未満であることを計測する。あわせて指示送信、訂正時の再観察、停止依頼時の一時停止、音声エラー時の安全停止、スラッシュコマンド拒否、アシスタントテキスト抽出を確認する。実機ハードウェアおよびダウンロード済み音声資産はこのスクリプトでは検証しない。
