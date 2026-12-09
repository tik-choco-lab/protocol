# Stage Link v1(`tc-stage-link/1`)

同じマシンで動く 2 つのプログラムが、互いのコードや内部の API に頼らずに、発表や番組を
1 本の映像にするための loopback HTTP 契約。「いまどこを話しているか」「何を字幕に出すか」
「アバターに何を言わせるか」「言い終わったか」を受け渡す。

本書が正(仕様の管理元)。各アプリのリポジトリには本書へのリンクだけを置く。
旧称「ローカル発表連携 v1」(`local-narration.md`)と、tc-streaming の草案
`docs/stage-link.md` は本書に統合した。

## 役割

| 役割 | 例 | 持つもの | 持たないもの |
| --- | --- | --- | --- |
| **進行役** (narrator) | `tc-presenter present`、ゲーム、台本を流すスクリプト | 何を見せ何を言うか、行への分け方と行 ID、次へ・戻る・終了、(任意で)行の音声 | 画面の合成、録画・配信、アバターの描画 |
| **舞台** (stage) | `tc-streaming` | 映像・音声の合成、字幕とアバターの描画、録画・配信 | 発表の中身と進行。「次へ」を決めない |

- どちらの役も、相手が何のアプリかを知らずに実装できること。舞台に進行役ごとの処理を
  書いてはならない (MUST NOT)。進行役も、本書にない舞台の口(例: tc-streaming の
  `/state`、`/control`)に頼ってはならない (MUST NOT)。
- 両者は HTTP だけでつながる。import、共有ファイル、共有プロセスは使わない。
- 進行役は**公開する**(pull される、任意)。舞台は**受け付ける**(push される)。
- 進行役は舞台がいなくても単独で発表できること。舞台に届かない送信はエラーとして
  報告し、発表は止めない (SHOULD)。
- 舞台は進行役の公開する口がなくても動かなければならない (MUST)。

## 既存の仕様との関係

本書が決めるのは、同じマシンの HTTP でのやりとりだけ。次は既存の仕様に従い、ここでは定義しない。

| 内容 | 従う仕様 |
| --- | --- |
| アバターへの指示(`say` `stop` `emotion` など)の種類と意味 | [Avatar Link v1](avatar-link-v1.md)(`tc-avatar-link/1`)。本書は HTTP での運び方と、`audioBase64` の追加だけを決める |
| 読み上げや AI の接続先・鍵 | [llm-config.md](llm-config.md)(`tc-shared-llm-config-v1`)と各アプリの設定。本書では渡さない |
| P2P の AI 呼び出し(`tts_request` など) | [mistllm-wire.md](mistllm-wire.md) |
| 映像と音の受け渡し | 進行役のページの URL(舞台がブラウザーとして取り込む)、または RTSP・SRT などの既存の形式 |
| 進行の操作(次へ・戻る) | 進行役の CLI や MCP。本書では決めない |
| 舞台の内部(シーン、出力、`/state`、`/control`) | 舞台アプリの仕様 |

[SHARED_BUS.md](SHARED_BUS.md)(`sharedBus`)と [app-manifest.md](app-manifest.md) は
同じオリジンのブラウザーのタブ同士のためのもので、別プロセスであるこの 2 役には使わない。

## トランスポート

- HTTP/1.1。本文は UTF-8 の JSON(`Content-Type: application/json`)。
- 両方の役とも、ループバック(`127.0.0.1` / `localhost`)でだけ待ち受けなければならない (MUST)。
- 待ち受ける側は、`Host` が `localhost` / `127.0.0.1`(ポート付きを含む)でない要求を
  `403` で拒否するべき (SHOULD)。DNS rebinding 対策。
- 舞台がブラウザーからの要求も受ける場合は、許すオリジンを限るべき (SHOULD)。
  ブラウザー外の呼び出し(CLI など)には `Origin` がないので、`Origin` があり自分の
  ページでなければ拒否してよい。
- ポートは決めない。どちらの役も使う URL を起動時に表示するか、設定で変えられるようにする。
  tc-streaming の既定は `http://127.0.0.1:8787`、tc-presenter は `--streaming-url` で変える。
- 受信側は未知のフィールドを無視し、型の合わない値は捨てる
  ([conventions.md](conventions.md) の防御的パース)。時刻は ms epoch(`number`)。

## 行 ID(lineId)

声に出す 1 行(字幕 1 行、アバターの 1 セリフ)ごとの文字列。

- 形式: `^[A-Za-z0-9_-]{1,64}$`。本文は 1〜2000 文字、空白だけは不可。
- 同じ行の `POST /subtitle` の `id` と `POST /avatar` の `say` の `lineId` には、
  同じ ID を使わなければならない (MUST)。舞台の「最後に話した行」と照合するため。
- 同じ ID は同じ本文に限る。戻って同じ行を言い直すときは同じ ID でよい。
  舞台は ID の一意性を前提にしない。
- 推奨の作り方: `<itemId>-<index>`(`itemId` はスライド等の ID、`index` は 0 始まりの行番号)。
  64 文字を超えるなら `itemId` の末尾を残す。tc-presenter は `itemId.slice(-36) + "-" + index` で、
  形式に合わない文字は `_` に置き換える。

## A. 舞台が受け付ける口(必須)

| 要求 | 本文 | 応答 |
| --- | --- | --- |
| `GET /health` | — | `200 {"ok": true}`。進行役は始める前にこれで到達を確かめる |
| `POST /subtitle` | `SubtitleLine` | `204`。不正なら `400` |
| `PATCH /subtitle` | `SubtitleLine`(同じ `id`・`text`・`source` に訳を足す) | `204`。表示中の行と `id` が違えば何もせず `204` |
| `POST /avatar` | `AvatarCommand` | `204` とヘッダー `X-Avatar-Connected: true\|false`。不正なら `400` |
| `GET /avatar/state` | — | `200 AvatarState` |

### SubtitleLine

```jsonc
{
  "id": "69cb52a1-…-0",        // 行 ID
  "text": "これから…",          // 1〜2000 文字
  "source": "core",             // "core"(発表・配信者の発話) | "avatar"(アバターの発話)
  "translations": { "en": "…" } // 任意。言語コード → 訳。最大 8 言語
}
```

- 舞台は最新の 1 行だけを持ち、新しい `id` が来たら置き換える。
- 表示中の行と同じ `id` の `POST` / `PATCH` は訳を足すだけ。`text` か `source` が
  違えば `400`。`PATCH` は遅れて届いた訳のためのもの。

### AvatarCommand

[Avatar Link v1](avatar-link-v1.md) の brain → host メッセージのうち
`say` `delta` `emotion` `motion` `speaking` `mouth` `stop` を 1 つ、エンベロープ
(`v` `id` `from` `role` `ts`)なしで、`t` の代わりに `type` を使って送る。
それ以外の `type`(`hello` `bye` `silent` など)や不正な本文には `400` を返す。

`say` には Avatar Link v1 にない次の項目を付けられる。

| 項目 | 型 | 意味 |
| --- | --- | --- |
| `audioBase64` | `string` | 進行役が合成した音声(MP3・WAV・Ogg など)を Base64 にしたもの。デコード後 2 MiB まで。`audio` が `"host"`(既定)のときだけ。`"brain"` と併用したら `400` |

```jsonc
{ "type": "say", "lineId": "69cb52a1-…-0", "text": "これから…", "emotion": "happy", "audio": "host", "audioBase64": "SUQz…" }
{ "type": "stop" }
```

舞台の動き:

- `audioBase64` がある行は、その音声をそのまま流し、口の動きもその音声から作る (MUST)。
  もう一度合成してはならない (MUST NOT)。舞台の「自分で読み上げるか」の設定は、
  音声のない行にだけ効く。
- `audioBase64` がない行(`audio: "host"`)は、舞台が自分の設定で合成して読み上げる。
  合成できないときは、本文の長さに合わせて口だけを動かしてよい (MAY)。
- 行は受け取った順に 1 つずつ話す。`stop` は話している行と待っている行をすべて捨てる。
- 舞台は、ほかのプログラムから受けた行を自分で字幕(`/subtitle` の系統)に加えてはならない
  (MUST NOT)。字幕が要るなら進行役が `POST /subtitle` で送る。
- アバターの吹き出し(アバターの近くに出す本文)は舞台の演出設定。字幕を表示している間は、
  字幕と同じ `id` の行を吹き出しに出さないことで、同じ文が 2 か所に出るのを避けてよい (MAY)。
  tc-streaming はそうする(字幕の部品がなければ吹き出しに出る)。
- 1 つの行の音は 1 回だけ鳴らす。舞台の中でアバターの部品が複数つながっていても同じ (SHOULD)。
- `X-Avatar-Connected` は「アバターの行を鳴らすもの(アバターの部品)が舞台につながっているか」。
  絵を描けているか(モデルを読み込めたか)は問わない。`false` なら進行役はその行を
  アバターに任せず、自分で鳴らす。その行の完了を舞台で待ってはならない (MUST NOT)。
- `X-Avatar-Connected: true` で、進行役が `audioBase64` を付けたなら、舞台がその行を
  鳴らす。進行役は自分のページで同じ音を鳴らさない(二重再生を防ぐ)。
- 中断(戻る、飛ばす)では、進行役は `{"type":"stop"}` を送る。

### AvatarState(`GET /avatar/state`)

```jsonc
{ "connected": true, "speaking": false, "lineId": "69cb52a1-…-0" }
```

| 項目 | 意味 |
| --- | --- |
| `connected` | アバターの行を鳴らすものがつながっているか(`X-Avatar-Connected` と同じ) |
| `speaking` | いま話しているか |
| `lineId` | 話している、または最後に話した行。まだ何も話していなければ省く |

前の行を話している間や、合成を待っている間は、`lineId` は前の行のままになる。
ただし、最後に話した行と同じ `lineId` の行を受け取り、まだ話し始めていない間は、`lineId` を
省く (SHOULD)。戻って同じ行を言い直すときに、前の同じ行の完了を新しい行の完了と取り違えないため。
アバターが消えたら `speaking` は `false` になり、待っていた行は話されない。

## B. 進行役が公開する口(任意)

舞台やほかのプログラム(OBS、録画スクリプト)が進行役の様子を追えるように、進行役は
1 つの発表につき 1 つの HTTP サーバーを立てて次を出せる。読み取り専用で、`GET` 以外は `405`。

| パス | 型 | 内容 |
| --- | --- | --- |
| `GET /` | `text/html` | 観客向けのページ。音もここで鳴らす。舞台はブラウザーとして取り込む |
| `GET /subtitles` | `text/html` | 話している行だけを出す背景透過のページ(舞台を持たない録画ソフト向け) |
| `GET /state` | `application/json` | いまの位置。中身は進行役ごとに決める(tc-presenter は下の `NarrationSnapshot`)。発表がなければ `404` |
| `GET /feed` | `text/event-stream` | 進行の出来事。接続直後に必ず `state` を 1 回送る |
| `GET /sound/<name>` | 音声 | `line` で通知した音声(tc-presenter は直近 8 件だけ保持し、古いものは `404`) |

`/state` と `/feed` には観客に見せたものだけを載せる(準備中の項目やスピーカーノートの
未発話部分は載せない)。

### `/feed` のイベント

Server-Sent Events。`event:` がイベント名、`data:` が 1 行の JSON。

| event | data | 意味 |
| --- | --- | --- |
| `state` | `/state` と同じ | つないだ直後と、変わったとき(内容が同じなら送らない) |
| `line` | `{ itemId, index, lines, text, sound, ms, lineId? }` | 行を話し始める。`sound` は `/sound/<name>` のパスか `null`、`ms` は音声の長さか `null`。`text` はマークダウンを除いた平文 |
| `line-end` | `{ itemId, index }` | 進行役の時間割でその行が終わった(または中断された) |
| `done` | `{ itemId }` | 項目の全行を話し終え、見せる時間も過ぎた。話さずに済ませた項目にも送る |
| `ended` | `{ talkId }` | 発表が終わった(直前に `state` も送る) |

`line` の `lineId` は、その行を `/subtitle`・`/avatar` に送ったときの行 ID。舞台へ送る
進行役は付けるべき (SHOULD)。ない場合、受け手は推奨の作り方で組み立てるしかない。

### NarrationSnapshot(tc-presenter の `/state`)

参考。進行役ごとに異なってよい。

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
  "narration": {                // 読み上げていなければ null
    "talkId": "197823c8-…",
    "itemId": "69cb52a1-…",
    "index": 0,
    "lines": 1,
    "text": "これから…",         // 話していなければ ""
    "speaking": true,
    "done": false,
    "updatedAt": 1796792299320
  }
}
```

## C. 言い終わったことを知る

「言い終わった」は、**音を実際に鳴らした側**が正とする。

| 誰が鳴らすか | 行 `X` の完了 |
| --- | --- |
| 進行役のページ(アバターなし、`X-Avatar-Connected: false`、または音声を舞台に渡さない) | 進行役の時間割(`/feed` の `line-end`) |
| 舞台のアバター(`X-Avatar-Connected: true`) | `GET /avatar/state` が `"lineId": X` かつ `"speaking": false` |

- アバターに話させた行の後で次へ進む進行役は、舞台の完了を待つべき (SHOULD)。
  音声を自分で付けて送った進行役は、その長さだけ待つことで代えてよい (MAY)。
- 待つ側は必ず時間の上限を設ける (MUST)。アバターが途中で消えることがある。
  目安は本文の長さから見積もった時間 + 10 秒。
- 外部の録画スクリプトが「最後まで話し終えた」で止めたいときは、`ended` の後に
  舞台の `speaking: false` も待つ。

## 流れの例

```sh
tc-streaming start
tc-streaming source add overlay subtitle subtitle
tc-streaming source add overlay avatar avatar
tc-presenter present <talk> --auto --speak --subtitles --avatar --port 4000 &
tc-streaming output start record talk.mp4         # --auto はページが開かれたときに始まるので、録画を先に
tc-streaming source add web talk http://127.0.0.1:4000/
tc-streaming scene place talk --order back        # 後から足したソースは手前に重なる。ページを部品の後ろへ
wait; tc-streaming output stop record
```

最後の行を言い終える前に録画を止めないよう、`wait` の後に `GET /avatar/state` の
`speaking: false` を待ってもよい(下の C)。

```text
進行役 → GET  /health
進行役 → POST /subtitle {"id":"s1-0","text":"はじめます","source":"core"}
進行役 → POST /avatar   {"type":"say","lineId":"s1-0","text":"はじめます","audioBase64":"…"}
舞台   → 204 X-Avatar-Connected: true             ← 進行役のページは鳴らさない
進行役 → GET  /avatar/state … {"speaking":true,"lineId":"s1-0"}
進行役 → GET  /avatar/state … {"speaking":false,"lineId":"s1-0"}   ← 言い終わった
進行役 : 次のスライドへ。/feed には line … line-end … done … state … ended
```

## バージョン

- 互換性のない変更のときだけ `tc-stage-link/2` にし、パスを分ける(例 `/v2/feed`)。
- 項目・イベント・`type` の追加は v1 のまま。受け取る側は知らないものを無視する。

## 実装との差異(2026-12-09、tc-presenter `1c70dbf`、tc-streaming `11a8164`)

本書と実装の食い違いと、本書で決めていない点。直したら行を消す。CLI だけで資料作成から録画・
ローカル配信(SRT)まで動かし、MISTL のルームの `tts-auto` の実際の音声で確かめた結果による。
統合時(tc-presenter `d990189`、tc-streaming `93fda1b`)に挙げた 6 点のうち、音声付きの行の再生、
舞台の内部の口(`/state`)への依存、完了待ち、`line` の `lineId`、`Host`・`Origin` の確認の 5 点は解消した。

1. **進行役: 行の途中で次へ進むと `stop` が送られないことがある。** tc-presenter の
   `cli/streaming.ts` は、話している行を出力先ごとに 1 つ(`speaking`)だけ覚え、`say` の最初に
   消す。中断された行の `hush` より先に新しい行の `say` が動くと(`--speak` なし、または音声を
   用意済みの行)、`hush` は何もしない。前の行はアバターに残って最後まで読まれ、字幕とスライドは
   先に進む。A の「中断では `stop` を送る」に反する。`--speak` ありでも、次の行の合成が速ければ起こる。
2. **舞台: 字幕が 6 秒で消える。** tc-streaming の字幕の部品(`src/SubtitleOverlay.tsx` の
   `HIDE_AFTER_MS`)は、表示から 6 秒で行を消す。6 秒より長い行(実測 12.8 秒)では、話している
   途中で字幕が消える。本書は表示の長さを決めていないが、A の「最新の 1 行だけを持ち、新しい `id` が
   来たら置き換える」からは、行が置き換わるまで出し続けると読める。
3. **舞台: 同じアバターの部品を 2 つ開くと音が 2 回鳴る。** A の「1 つの行の音は 1 回だけ鳴らす」
   に反する。例: OBS の `/avatar` と `source add overlay avatar` を同時に使う。tc-streaming の
   `docs/stage-link.md` には注意として書いてある。
4. **舞台: 合成するかどうかが起動の仕方で変わる。** `/avatar` の音声のない行が舞台の読み上げの列に
   入るのは、`tc-streaming start` の機能(headless ランタイム)が準備できているときだけ。
   ブラウザーのダッシュボードだけで動かしているときや機能の準備に失敗したときは、口だけを動かす
   (本書の MAY の範囲だが、進行役からは区別できない)。tc-streaming の `docs/stage-link.md` に書いてある。
5. **本書で決めていない: 中断した行の字幕。** `stop` はアバターの行だけを止め、字幕を消す口はない。
   tc-streaming では、中断した行の字幕が次の字幕が届くか 6 秒経つまで残る。戻ったときは、
   表示中のスライドと違う行の字幕が出る。字幕を消す口を足すかどうかは未定(足すなら v1 のまま
   追加できる)。
6. **本書で決めていない: 音声のない行の字幕と声のずれ。** 進行役が音声を付けないとき、舞台は
   行を受けてから合成するので、字幕が声より約 1 秒先に出る(tts-auto で実測)。
