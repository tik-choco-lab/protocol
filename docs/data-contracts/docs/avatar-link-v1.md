# Avatar Link プロトコル v1 (`tc-avatar-link/1`)

[mistlib](https://github.com/tik-choco-lab/mistlib) のルームで JSON をやり取りする軽量なプロトコルです。キャラクターを描画する **アバターホスト**（例：tc-streaming の Live2D オーバーレイ）と、キャラクターの発言や感情を決める **brain**（例：tc-npc）が、互いの実装に依存せずに連携できます。相手のコードのインポートや HTTP API の呼び出し、プロセスの共有は不要です。この仕様に従えば、どちらのロールも実装できます。

本書が正(仕様の管理元)。tc-streaming の `docs/avatar-link.md`(英語・中国語版を含む)から移した。
同じマシンの HTTP で指示を送る場合は [Stage Link v1](stage-link-v1.md) を使う(メッセージの意味は本書に従う)。

## トランスポート

| 項目 | 値 |
| --- | --- |
| エンジン | mistlib `0.7.3-beta.6`（Web：`@tik-choco/mistlib-web@0.3.1-beta.5`、ネイティブ：`mistlib-native` のタグ `v0.7.3-beta.6`） |
| シグナリング | Nostr、tik-choco の共有名前空間（[mist-signaling.md](mist-signaling.md)）：`inviteSalt = "tik-choco-v1"`、`inviteCode = "tik-choco-public-v1"`、リレー指定なし（mistlib が既定の一覧を取得）、`discoveryKind 25049`、`messageKind 25050`、`ttlSeconds 600` |
| ルーム | 既定値は `tc-avatar-link-v1`。名前空間は公開されているため、運用者は非公開のルーム ID（例：`tc-avatar-link-v1:<random>`）を選ぶことを推奨します（SHOULD）。 |
| ペイロード | mist の raw メッセージ（`EVENT_RAW`）1 件につき UTF-8 の JSON オブジェクト 1 個 |
| 配信方式 | `mouth` は `DELIVERY_UNRELIABLE` (2)、それ以外はすべて `DELIVERY_RELIABLE` (0) |
| 宛先 | メッセージで別途指定されていない限り、ルーム全体にブロードキャストします（宛先は空または null）。 |

名前空間は公開されており、**ルームへの参加は操作の許可を意味しません**。ホストは、どの brain ID からの指示を受け付けるかを運用者が指定できるようにすることを推奨します（SHOULD、既定ではすべて受け付けます）。

## エンベロープ

```jsonc
{
  "v": 1,                       // protocol version; receivers ignore other versions
  "t": "say",                   // message type (below)
  "id": "b2c1…",                // unique per message (uuid or random hex)
  "from": "tc-npc-1a2b3c4d",    // sender's stable id (mist node id is fine)
  "role": "brain",              // "brain" | "host"
  "ts": 1763800000000,          // sender's ms epoch
  // …type-specific fields
}
```

未定義の `t` の値やフィールドは、将来のバージョンとの互換性のために無視しなければなりません（MUST）。

## 感情ラベル

`neutral | happy | angry | sad | relaxed | surprised` は、VRM の表情と tc-npc の感情モデルで使われる 6 種類のラベルです。ホストは各ラベルを使用中のモデルの表情やモーション（Live2D など）に割り当てます。未定義のラベルは `neutral` として扱います。

## メッセージ

### 参加・退出（両ロール共通）

| `t` | フィールド | 意味 |
| --- | --- | --- |
| `hello` | `name: string`, `caps: string[]` | 参加時と、他のピアからの `hello` への応答時（ピアごとに 1 回）に送信します。`caps` は送信者が処理または生成できるメッセージタイプの一覧です。 |
| `bye` | — | 退出前に可能な限り送信します。 |

ピアは 30 秒ごとに `hello` を再送することを推奨します（SHOULD）。90 秒間通信のないピアは退出したものとみなします。

### ホスト → brain

| `t` | フィールド | 意味 |
| --- | --- | --- |
| `input` | `text: string`, `speaker?: string`, `source?: "chat" \| "voice" \| "operator" \| "event"`, `to?: string` | 視聴者のチャット、運用者が入力した文、テキスト化した配信イベントなど、キャラクターが応答する対象です。`to` で 1 つの brain ID を指定します。省略時はすべての brain が対象です。 |
| `state` | `speaking: boolean`, `lineId?: string` | ホスト側で音声を再生する brain に、ホスト側の再生状態を伝えます。 |

### brain → ホスト

| `t` | フィールド | 意味 |
| --- | --- | --- |
| `say` | `lineId: string`, `text: string`, `emotion?: Emotion`, `audio?: "host" \| "brain"`, `inReplyTo?: string` | 字幕や吹き出しに表示し、キャラクターに演じさせるセリフです。`audio: "host"`（既定）では、ホストが音声を合成・再生し、その音声に合わせて口を動かします。`audio: "brain"` では、brain が自身で音声を再生し、`mouth` の値を連続送信します。`inReplyTo` は応答先の `input.id` です。 |
| `delta` | `lineId: string`, `text: string` | 生成中の `say` の任意のプレビューです。`text` にはその時点までに生成された全文が入ります。同じ `lineId` の最終的な `say` がプレビューに取って代わります。 |
| `silent` | `inReplyTo?: string`, `reason?: string` | brain が応答しないことを選びました。 |
| `emotion` | `emotion: Emotion`, `weight?: number (0..1)` | 発話せずに表情を変えます。 |
| `motion` | `name: string` | ホストに指定された名前のモーションやジェスチャーのグループ（`idle`、`nod`、`wave` など）があれば再生します。未定義の名前は無視します。 |
| `speaking` | `active: boolean`, `lineId?: string` | brain 側での音声再生の開始・停止を通知します（`audio: "brain"` の場合）。 |
| `mouth` | `level: number (0..1)` | brain 側から送る口の開き具合です。`speaking` 中に約 20–30 Hz で送ります。配信は保証されません。 |
| `stop` | — | 現在のセリフを即座に中断します。 |

## メッセージの流れ

ホスト側で音声を再生する場合（既定）

```
host  → input  {id:"i1", text:"こんにちは", speaker:"viewer42", source:"chat"}
brain → delta  {lineId:"l1", text:"こんに"}            (optional)
brain → say    {lineId:"l1", text:"こんにちは、viewer42さん！", emotion:"happy", inReplyTo:"i1"}
host  → state  {speaking:true,  lineId:"l1"}
host  → state  {speaking:false, lineId:"l1"}
```

brain 側で音声を再生する場合（例：tc-npc が自身のスピーカーで合成音声を再生）

```
brain → say      {lineId:"l2", text:"…", emotion:"relaxed", audio:"brain"}
brain → speaking {active:true, lineId:"l2"}
brain → mouth    {level:0.42} …(repeated)
brain → speaking {active:false, lineId:"l2"}
```

## バージョン管理

互換性のない変更に限り、`v` を増やします。新しいメッセージタイプや任意フィールドの追加では `v: 1` を維持します。
