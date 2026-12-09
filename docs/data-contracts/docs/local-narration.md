# ローカル発表連携 v1(進行・字幕・読み上げ完了)

同じマシン上で動く 2 種類のプログラムが、相手のコードや内部構造を知らずに
「いまどこを話しているか」「何を字幕に出すか」「読み上げが終わったか」を受け渡すための
HTTP(loopback)契約。tc-presenter と tc-streaming の現行実装から起こした仕様で、
どちらか一方を別のプログラム(OBS のブラウザソース、録画スクリプト、別の発表アプリ、
別の合成ソフト)に置き換えても成り立つことを目的とする。

実装上の正:

- 進行役側: `tc-presenter/cli/present.ts`(`serveTalk`)、`cli/narration.ts`(`Outlet`)、
  合成役への送信は `cli/streaming.ts` だけに閉じている
- 合成役側: `tc-streaming/server/index.mjs`(`/subtitle`・`/avatar`)、
  `server/subtitle.mjs`、`server/avatar.mjs`、`src/subtitle/protocol.mjs`

本ドキュメントは実装に追従する。実装と食い違う箇所は末尾の「既知の差異」に記録する。

## 範囲

| 扱う | 扱わない(参照先) |
| --- | --- |
| 進行状態の公開(`/state`、`/feed`) | 音声合成のやり方 → [llm-config.md](llm-config.md)(接続設定)、[mistllm-wire.md](mistllm-wire.md)(`tts_request`) |
| 字幕 1 行の受け渡し(`/subtitle`) | P2P ルーム越しのキャラクター制御 → Avatar Link v1(`tc-streaming/docs/avatar-link.md`、`tc-avatar-link/1`) |
| アバターへの発話依頼(`/avatar`)と、その音声の扱い | 観客への共有(暗号化リンク、MistVault)→ 各アプリの仕様 |
| 「読み上げ完了」の意味と、どちらが正か | 進行の操作(次へ・戻る)→ 進行役アプリの CLI / MCP。本契約では操作しない |
| 行 ID の約束 | 合成役の内部(シーン、出力、`/control`)→ 合成役アプリの仕様 |

`/avatar` の本文は Avatar Link v1 の brain → host メッセージを HTTP に載せたものであり、
メッセージの種類と意味はそちらを正とする(本書では HTTP 上の差分だけを書く)。

## 役割と責務

| 役割 | 例 | 持つもの | 持たないもの |
| --- | --- | --- | --- |
| **進行役** (narrator) | `tc-presenter present` | 発表の中身、進行(次へ・戻る・終了)、各行のテキストと音声、行の時間割 | 画面の合成、録画・配信、アバターの描画 |
| **合成役** (compositor) | `tc-streaming` | 映像・音声の合成、字幕とアバターの描画、録画・配信 | 発表の中身と進行。「次へ」を決めない |

- 両者は同じマシン上で HTTP だけでつながる。import、共有ファイル、共有プロセスは使わない。
- 進行役は**公開する**(pull される)。合成役は**受け付ける**(push される)。
  どちらの口も、相手が誰かを知らずに使えること。
- 合成役は発表の進行を変えない。進行役は合成役がいなくても単独で発表できること
  (合成役に届かない送信はエラーとして報告し、発表は止めない)。

## 共通事項

- **待ち受けは loopback のみ**(`127.0.0.1`)。外部ネットワークに公開しない。
- 進行役のサーバーは `Host` ヘッダーが `localhost` / `127.0.0.1`(ポート任意)以外なら
  `403` を返す(DNS rebinding 対策)。読み取り専用で、`GET` 以外は `405`。
- 合成役の `/subtitle`・`/avatar` はブラウザ上のページ(合成役自身のダッシュボード等)
  からも呼べる。ただし現状は CORS が `*` で、利用者が開いた任意のサイトからも
  字幕や発話を差し込める(既知の差異 6)。合成役の操作(`/control` 等)は本契約に含めない。
- JSON は UTF-8。受信側は未知フィールドを無視し、型が合わない値は捨てる
  ([conventions.md](conventions.md) の防御的パース)。
- 時刻は ms epoch(`number`)。

### 行 ID (lineId)

1 回の発話単位(字幕 1 行、アバターの 1 セリフ)を指す文字列。同じ行に対する
`/subtitle` と `/avatar` の `say` には**同じ ID を使う**。合成役の「最後に話した行」
(`lineId`)と照合できるようにするため。

- 形式: `^[A-Za-z0-9_-]{1,64}$`(合成役の `/subtitle` がこれ以外を `400` で拒否する)
- 推奨の作り方: `<itemId>-<index>`。`itemId` はスライド/メッセージの ID(UUID なら 36 文字)、
  `index` はその中の 0 始まりの行番号。64 文字を超える場合は `itemId` の末尾を残す。
  tc-presenter は `itemId.slice(-36) + "-" + index`。
- 同じ発表を言い直す(戻って同じ行をもう一度話す)場合も同じ ID になる。
  合成役は ID の一意性を前提にしない。ただし**同じ ID は同じ本文に限る**
  (直前の字幕と同じ ID で本文が違うと、合成役は `400` で拒否する)。

## A. 進行役が公開する口

進行役は 1 つの発表につき 1 つの HTTP サーバーを `127.0.0.1:<port>` で立てる。

| パス | 型 | 内容 |
| --- | --- | --- |
| `GET /` | `text/html` | 観客向けのページ。発表の絵と音(合成役が `web` ソースとして取り込む) |
| `GET /subtitles` | `text/html` | 話している行だけを出す背景透過のページ(合成役を持たない録画ソフト向け) |
| `GET /state` | `application/json` | 現在の進行状態(下記 `NarrationSnapshot`)。発表がなければ `404` |
| `GET /feed` | `text/event-stream` | 進行の出来事(下記)。接続直後に必ず `state` を 1 回送る |
| `GET /sound/<name>` | 音声 | `line` で通知した音声。直近 8 件だけ保持し、それより古いものは `404` |

`/state` と `/feed` には**観客に見せたものだけ**を載せる(準備中の項目やスピーカーノートの
未発話部分は載せない)。

### NarrationSnapshot(`/state` と `state` イベント)

```jsonc
{
  "talkId": "197823c8-…",
  "format": "slides",          // "slides" | "chat"
  "title": "E2E check",
  "status": "live",            // "draft" | "live" | "ended"
  "sent": 1,                    // 見せた項目の数
  "prepared": 1,                // まだ見せていない項目の数
  "updatedAt": 1796792299317,
  "last": { "id": "69cb52a1-…", "kind": "slide" },   // 最後に見せた項目。なければ null
  "narration": {                // 読み上げの状態。読み上げていなければ null
    "talkId": "197823c8-…",
    "itemId": "69cb52a1-…",     // 話している(最後に話した)項目
    "index": 0,                 // その項目の中の行番号
    "lines": 1,                 // その項目の行数
    "text": "これから…",         // 話している行。話していなければ ""
    "speaking": true,
    "done": false,              // その項目を言い終え、見せる時間も過ぎた
    "updatedAt": 1796792299320
  }
}
```

`narration` は読み上げているプロセスが生きている間だけ値を持つ。

### `/feed` のイベント

Server-Sent Events。`event:` がイベント名、`data:` が 1 行の JSON。

| event | data | 意味 |
| --- | --- | --- |
| `state` | `NarrationSnapshot` | 進行状態が変わった(内容が同じなら送らない) |
| `line` | `{ itemId, index, lines, text, sound, ms }` | 行を話し始める。`sound` は `/sound/<name>` の相対パスか `null`(音声なし)、`ms` は音声の長さか `null` |
| `line-end` | `{ itemId, index }` | 進行役の時間割でその行が終わった(または中断された) |
| `done` | `{ itemId }` | 項目の全行を話し終え、見せる時間も過ぎた。戻った後など、話さずに済ませた項目にも送る |
| `ended` | `{ talkId }` | 発表が `ended` になった(直前に `state` も送る) |

`line` の `text` はマークダウンを除いた読み上げ用の平文。字幕にそのまま使える。

## B. 合成役が受け付ける口

既定の場所は `http://127.0.0.1:8787`(tc-streaming の共有サーバー)。進行役は場所を
設定で変えられること(tc-presenter は `--streaming-url`)。

| 口 | 本文 | 応答 |
| --- | --- | --- |
| `GET /health` | — | `200 {"ok":true}`。進行役は発表を始める前にこれで到達を確かめる |
| `POST /subtitle` | `SubtitleLine` | `204`。不正なら `400` |
| `PATCH /subtitle` | `SubtitleLine`(同じ `id`・`text`・`source` に訳を足す) | `204`。今の行と ID が違えば何もせず `204` |
| `POST /avatar` | `AvatarCommand` | `204`。ヘッダー `X-Avatar-Connected: true\|false` |

### SubtitleLine

```jsonc
{
  "id": "69cb52a1-…-0",        // 行 ID
  "text": "これから…",          // 1〜2000 文字、空白のみは不可
  "source": "core",             // "core"(発表・配信者の発話) | "avatar"(アバターの発話)
  "translations": { "en": "…" } // 任意。言語コード → 訳。最大 8 言語
}
```

- 合成役は最新の 1 行だけを持つ。新しい `id` が来たら置き換える。
- 今の行と同じ `id` の `POST` / `PATCH` は訳を足すだけ。`text` か `source` が今の行と
  違えば `400`。`PATCH` は遅れて届いた訳のためのもので、`id` が今の行と違えば捨てる。

### AvatarCommand

Avatar Link v1 の brain → host メッセージ(`say` `delta` `emotion` `motion` `speaking`
`mouth` `stop`)を、封筒(`v` `id` `from` `role` `ts`)なしで、`t` の代わりに `type` を
使って 1 つ送る。`say` だけ次を追加する。

| フィールド | 型 | 意味 |
| --- | --- | --- |
| `audioBase64` | `string` | 進行役が合成済みの音声(Base64、デコード後 2 MiB まで)。`audio` が `"host"`(既定)のときだけ有効 |

```jsonc
{ "type": "say", "lineId": "69cb52a1-…-0", "text": "これから…", "audio": "host", "audioBase64": "SUQz…" }
{ "type": "stop" }
```

- `X-Avatar-Connected: false` は「アバターを描画しているものがない」。進行役はその行を
  自分で鳴らす(ページの音声を止めない)。
- `true` なら合成役がその行を話す。進行役はページの音声を鳴らさない(二重再生を防ぐ)。
- 合成役は `audioBase64` があればそれを再生し、口の動きをその音声から作る。
  音声がない、または再生できない場合は、自分の TTS か、テキストの長さに合わせた口パクで代える。
- 中断(戻る、次へ飛ばす)では進行役が `{"type":"stop"}` を送る。

## C. 読み上げ完了

「読み上げが終わった」は、**音を実際に鳴らした側**が正とする。

| 誰が鳴らすか | 行の完了 | 項目の完了 |
| --- | --- | --- |
| 進行役のページ(`X-Avatar-Connected: false`、または `--avatar` なし) | `/feed` の `line-end` | `/feed` の `done` |
| 合成役のアバター(`X-Avatar-Connected: true`) | 合成役の発話状態が `speaking: false` かつ `lineId` がその行 | 最後の行について同上 |

- 合成役の発話状態は、tc-streaming では `tc-streaming status --json` の
  `features.speaking` と `features.lineId`(最後に話した行)。Avatar Link v1 では
  host → brain の `state {speaking, lineId}`。
- 進行役の `line-end` / `done` は進行役の時間割(音声の長さ + 余白、音声がなければ
  文字数 ÷ 読む速さ)で出る。合成役が鳴らす場合、実際の発話より早い・遅いことがある。
  外部の録画スクリプトが「最後まで話し終えた」で止めたいときは、`ended` の後に
  合成役の `speaking: false` も待つこと。

## 例: 画面のない録画

```sh
tc-streaming start
tc-streaming avatar set --voice on          # 送られた音声をアバターが鳴らす(既知の差異 1)
tc-presenter present <talk> --auto --speak --subtitles --avatar --port 4000 &
tc-streaming source add web talk http://127.0.0.1:4000/
tc-streaming source add overlay subtitle subtitle
tc-streaming source add overlay avatar avatar
tc-streaming output start record talk.mp4
wait; tc-streaming output stop record
```

```text
narrator → compositor  GET  /health
narrator → compositor  POST /subtitle {id:"…-0", text:"これから…", source:"core"}
narrator → compositor  POST /avatar   {type:"say", lineId:"…-0", text:"これから…", audioBase64:"…"}
compositor → narrator  204 X-Avatar-Connected: true        → 進行役のページは鳴らさない
narrator  /feed        line {itemId, index:0, …} … line-end … done … state … ended
compositor             speaking:true lineId "…-0" … speaking:false
```

## バージョン

- 本書は v1。フィールドやイベントの追加は v1 のまま行う。受信側は未知のものを無視する。
- 既存フィールドの意味や必須性を変えるときは、パスを分ける(例 `/v2/feed`)。

## 既知の差異(2026-12-09 の E2E で確認)

検証環境: tc-presenter `d990189`、tc-streaming `b94137e`、mistl 0.4.0-beta.1、
TTS は mistl の AI ルーム経由の `tts-auto`。発表 → 字幕 → アバター → 録画(MP4)→
RTMP 配信(ローカル受信)まで通した。

1. **アバターの読み上げ設定が off だと、送られた音声が捨てられ録画が無音になる。**
   tc-streaming のオーバーレイは `audioBase64` を、アバターの TTS 設定
   (`avatar set --voice`、既定 off)が on のときだけ再生する(`src/avatar/player.ts`)。
   off のままだと `X-Avatar-Connected: true` を返すため進行役もページの音を止め、
   どちらも鳴らない。本書 B の「`audioBase64` があれば再生する」に合わせるには、
   この設定を「合成役が自分で TTS するか」だけに使い、渡された音声は常に鳴らすのがよい。
   それまでは `avatar set --voice on` が必要。
2. **進行役は合成役の発話完了を待たない。** アバターが話す場合も、進行役は自分の
   時間割で次の行・項目へ進み、`ended` で終わる。音声を渡したときはほぼ一致したが、
   `--speak` なし(音声なし)では、合成役の口パクの長さ(1 文字 95 ms)と進行役の
   読む速さ(既定 14 文字/秒 ≒ 71 ms)が違い、最後の行が `ended` の約 0.5 秒後まで続いた。
3. **`/feed` の `line` に行 ID がない。** 合成役の `lineId` と照合するには、受け手が
   `<itemId>-<index>` を自分で組み立てる必要がある。`line` に `lineId` を足すのは
   後方互換な追加で済む。
4. **字幕の二重表示。** `--subtitles` と、アバターの下の字幕(`avatar set --captions`、
   既定 on)を併用すると同じ文が 2 か所に出る。どちらか一方にする。
5. **既定の AI の場所。** 両 CLI とも mistl の API を `http://127.0.0.1:6478/v1` と決め打ち
   している。mistl の `ai.api_listen` を loopback 以外にしていると、`tc-streaming doctor`
   の `mistl-ai` が「未起動」と出て、`tc-presenter --speak` も `--ai-url` が要る。
6. **合成役の口が任意のオリジンに開いている。** tc-streaming の共有サーバーは全パスで
   `Access-Control-Allow-Origin: *` を返す。`/control` は `Origin` 付きを拒否しているが、
   `/subtitle`・`/avatar` は拒否しないため、配信中に開いた外部サイトが字幕やアバターの
   発話(音声付き)を差し込める。CLI などブラウザ外の呼び出しには `Origin` がないので、
   `Origin` があり自分のダッシュボード以外なら拒否しても本契約の利用者は困らない。
7. **アバター経路の自動テストは、サンドボックスのない環境では飛ばされていた。**
   tc-presenter の `npm run test:e2e` のうち「TC Streaming gets … the voice for its avatar」
   はテスト側が `/ws?avatarAudio=1` でアバターの代わりをするので通るが、実際の
   オーバーレイで録画する「records the picture and its avatar's voice」は、Chromium の
   サンドボックスが使えないと skip される。`TC_STREAMING_NO_SANDBOX=1` で動かすと、
   差異 1 のため `400 Hz is heard for 0.0 s` で失敗する。
