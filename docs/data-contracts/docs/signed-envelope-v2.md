# TC Signed Envelope v2

mistseed (TypeScript) / mistl (Rust) および tc 系アプリが共通に使う、署名付き JSON の
エンベロープ仕様。永続・中継可能なレコード(`record`)と、ルーム内の一時的なメッセージ
(`peer`)を同じ署名方式で扱う。既存の v1 は読み取り互換のために残し、v2 は別の署名ドメインとする。

## 動機

従来の `stableStringify` は JS の `localeCompare` (実装によっては `Intl.Collator('en')`)に
依存する一方、Rust の `stable_stringify` は `str::cmp` による順序を使う。大文字/小文字、
非 ASCII キー等では順序が一致する保証がない。また、JS と Rust では浮動小数点数、指数表記、
負のゼロ等の JSON 化も異なる。署名済みバイト列を言語間で一意に復元するため、以下の正規化を
新たに定義する。v1 の署名対象の定義を変更してはならない。

## 正規 JSON (canonical JSON)

署名・digest の入力を得る唯一の JSON シリアライゼーションを次のように定める。

- UTF-8、BOM なし。構造上の空白・改行を挿入しない。末尾改行もなし。
- オブジェクトのキーは**符号なし UTF-16 コード単位の辞書順**(先頭の異なる単位の数値が
  小さい方が先。共通の接頭辞なら短い方が先)で再帰的にソートする。JS の文字列の序数比較、
  Rust の UTF-16 列(`encode_utf16`)の比較に相当する。ロケール比較・UTF-8 バイト順・Unicode
  スカラー値順ではない。補助平面の文字もサロゲートペアの2単位として比較する。
- 配列の要素順は変更しない。キーが数字らしい文字列でも数値順にしない。
- キー・文字列とも `"` は `\"`、`\` は `\\`、U+0008/000C/000A/000D/0009 はそれぞれ
  `\b` / `\f` / `\n` / `\r` / `\t` にする。他の U+0000〜U+001F は `\u00xx`
  (16進2桁は小文字)。それ以外は**エスケープしない**(`/`、非 ASCII、U+2028/U+2029 もそのまま)。
  Unicode 正規化(NFC 等)は一切行わない。
- 数値は `-(2^53-1)` 〜 `2^53-1` (両端含む)の整数のみ。10進の最短整数表記、
  先頭ゼロなし、`0` は `0`。小数部、指数、`-0` は値が整数相当でも入力として不正。
- `true` / `false` / `null` は JSON の表記のまま。optional なプロパティがない場合は
  **省略**する(`null` で代用しない)。ただしスキーマが明示的に許す `null` (例: `toPeerId`)や
  `body` の値として許す `null` は有効。`undefined` 等の JSON でない値は表現しない。

例(キーの混在): `{"A":1,"a":2,"é":3,"😀":4,"":5}` (最後のキーは U+E000)。

受信時は JSON の空白や等価な文字列エスケープ、キーの入力順が異なっていてもよいが、
パーサーは正規化**前**に不正な UTF-8、BOM、重複キー(エスケープを復号した後も比較)、
孤立サロゲート(キー・値とも)、不正な数値トークン、128 段を超える入れ子(最上位の値を深さ1と数え、
オブジェクト・配列の入れ子の深さが129以上なら理由 `depth`)を拒否する。通常の `JSON.parse` や
`serde_json::Value` のみに変換してから検査すると、重複キーや `1.0` / `1e0` / `-0` 等の
字句情報を失うため不十分。元の JSON を検査できるパーサーを使うこと。

## エンベロープ

```ts
type SignedEnvelopeV2 = {
  v: 2
  kind: 'record' | 'peer'
  type: string          // 名前空間付き(例: 'tc:profile')
  fromId: string        // 署名鍵の Ed25519 did:key (leaf)
  personId: string      // 本人の Ed25519 did:key (root、Grant なしなら fromId)
  ts: number            // Unix epoch milliseconds (非負の安全な整数)
  body: Record<string, unknown>
  grant?: GrantV1       // 本人が署名鍵の端末に出した device の Grant
  delegation?: DelegationV1 // 旧形式。読み取りだけ
  signature: string     // 64バイトの Ed25519 署名、base64url (padding なし)
} & (RecordFields | PeerFields)

type RecordFields = {
  kind: 'record'
  collection: string
  recordId: string
  rev: number           // 1 以上の安全な整数
  op: 'put' | 'delete'
}

type PeerFields = {
  kind: 'peer'
  roomId: string
  peerId: string        // transport 送信元 ID
  toPeerId: string | null // null は broadcast。省略不可
  nonce: string         // 16バイト乱数、base64url (padding なし)
}
```

`body` は JSON オブジェクト(配列・`null` 不可)。`type` は `^[a-z0-9][a-z0-9.-]*(:[a-z0-9][a-z0-9.-]*)+$` に一致する文字列(小文字の名前空間を
単一の `:` で区切る。例: `tc:profile`、`gdmw:profile`、`tc-linkai:profile`)、各識別子は空でない文字列とし、長さは後述の上限に従う。`kind` に対応しない
側の固有フィールドは持たない。それ以外の将来の拡張フィールドも署名対象であり、未知の
フィールドを無視する場合も署名・digest を求める際には除去しない。用途ごとの `body` と
認可は `type` の仕様に従う。

### 署名と本人 ID

署名対象は次の文字列全体の UTF-8 バイト列(`\n` は LF 1バイト):

```
tc-signed-envelope/v2\n<正規 JSON (トップレベルの signature だけを除く)>
```

`signature` という名前でも `body` 内や他の入れ子にあるフィールドは除去しない。署名は
`fromId` の鍵による Ed25519。署名文字列は padding なしの正規 base64url (`[A-Za-z0-9_-]`
86文字、復号して64バイト、再符号化して同じ文字列)。DID は [did-identity.md](did-identity.md)
の Ed25519 `did:key` (56文字、`did:key:z` + base58btc の `ed 01` + 32バイト公開鍵)。

- `grant` も `delegation` もない: `personId === fromId` が必須(理由 `person`)。
- `grant` がある: 下の「[Grant](#grant)」に従う。
- 両方がある: 拒否する(理由 `schema`)。
- `delegation` がある: **旧形式**。新しく発行しない。検証に通っても本人を示さず、`person` は `fromId`(端末)になる。
  形式は [did-delegation.md](did-delegation.md) の `DelegationV1` のまま
  (深さ1、scope なし)。`delegation.leaf === fromId` かつ `delegation.root === personId`
  であり、root の委譲署名と時刻・最大400日の有効期間等の v1 検証規則を満たすこと。
  委譲自体の署名は従来どおり `sig` を除いた `{"exp":...,"iat":...,"leaf":...,"root":...,"v":1}`
  に対するもの(v2 ドメイン接頭辞を付けない)。発行時刻は v1 の RFC 3339 UTC ミリ秒形式。
  v1 の読み取り時刻形式に対する寛容さは変更しない。発行側は v1 定義のフィールドだけを使い、
  その他のフィールドを scope 等の認可の根拠にしない。外側の v2 署名は `delegation` 全体
  (`sig` を含む)を保護する。
- 不一致、無効な Grant・委譲、署名失敗は**エンベロープ全体を無効**とする。v1 のように leaf 名義へ
  縮退させない。

検証成功時の本人解決結果は `{ leaf, person, delegated, legacyDelegation }`。`leaf` は常に `fromId`。

| 付いているもの | `person` | `delegated` | `legacyDelegation` |
|---|---|---|---|
| なし | `fromId` | `false` | `false` |
| 有効な `grant` | `personId` | `true` | `false` |
| 有効な `delegation` | `fromId` | `false` | `true` |

`legacyDelegation` が真のものは、端末の名義で表示し、「旧形式」と分かるようにする。`personId` は表示にも認可にも使わない。
そのため、`recordId` が本人(root)を指す `tc:profile` などは、認可で拒否される。本人性は用途上の認可と別である。

### Grant

`grant` は、本人が署名鍵の端末に出した [Grant](../../plans/auth/grant.md) を 1 つ、JSON オブジェクトのまま入れる。
外側の署名が `grant` 全体(`sig` を含む)を保護する。`grant` を知らない実装は、`personId` が `fromId` と違うので
`person` で拒否する。端末の名義に落ちることはない。

先に、オブジェクトであることと、正規 JSON で 2,048 バイト以下であることを調べる(理由 `schema`)。次をすべて満たさなければ
理由 `grant` で拒否する。どの検査で落ちたかは区別しない。

1. Grant の形が正しい(grant.md の「検証」の 1)。
2. `rel` が `device`、`par` が `null`、`iss === personId`、`aud === fromId`。
3. `lim` が無い。中継や再配布で何人もが検証する署名では使用量を数えられず、無視すると発行者の意図より広く認めてしまうため。
4. `type` の仕様が用途・操作・資源を定めていて、Grant がそれを認める(grant.md の「検証」の 2)。`holder` は `fromId`、
   `verifier` は検証者の DID、`timeProven` は偽。時刻 `at` は、record では署名された `ts`、peer では受信時刻。
5. 失効と root の引き継ぎは、`ts` に関係なく適用する。`ts` は署名者の申告で、失効の前に偽れるため。

| `type` | 用途 | 操作 | 資源 |
|---|---|---|---|
| `tc:profile`、`mistseed:achievements` | `profile` | `publish` | `*`(部屋に属さない record なので、部屋を限った Grant では足りない) |
| `tc:avatar`、`mistseed:lobby-*` | `profile` | `publish` | 部屋(`roomId`) |
| ほか | その型の仕様が定める。定めていない型は拒否する | | |

部屋は、grant.md の「資源」の書き方で 1 つの区切りにする。期限を過ぎた record も、`ts` の時点で有効なら受け取る。後から失効が
分かったら、保存済みのものも本人の名義で扱わない。消さずに、端末の名義と失効済みであることを示す。

## 永続レコード (`kind: "record"`)

- `collection` / `type` / `recordId` の組でレコードを識別する。書き手の署名を検証すれば
  どのピアを経由してもよく、transport 送信者は作者である必要がない。
- `ts > now + 300_000` は不正。過去のレコードに鮮度期限はない。Grant と委譲の期限は受信時刻では
  なく**署名された `ts`** で評価する。旧形式の委譲には v1 のクロックスキュー(両端含む)
  `iat - 300_000 <= ts <= exp + 300_000` を適用する。そのため `exp` を過ぎて同期しても、
  レコードの `ts` で有効だった委譲は有効。委譲は時刻証明サービスではなく、`ts` は署名者の申告。
- **record digest** = `hexLower(SHA-256(UTF-8(正規 JSON(署名を含む全エンベロープ))))`。
  64文字の小文字 hex。署名ドメイン接頭辞は digest には含めない。同期・重複排除にはこの値を
  使用する。同じ digest を再度受け取っても状態を変更しない。
- 同じ識別子の認可済みレコード同士は `(rev, ts, digest)` を辞書順に比較し、大きい方が勝つ。
  まず `rev`、同値なら `ts` を数値比較し、両方同値なら digest の序数比較(固定長小文字 hex)。
  到着順には依存しない。作者が誰であっても無条件に上書きできるという意味ではない。
- `op: "put"` は内容、`op: "delete"` は署名付き tombstone。delete にも `body` は必要
  (内容不要の型では `{}`)。tombstone も同じ比較規則を適用して保持し、古い put の再到着で
  復活させない。後の put の許可は用途の認可規則による。

## ルームメッセージ (`kind: "peer"`)

受信側は次をすべて満たす場合のみ受理する。

- `roomId` は実際の受信ルーム、`peerId` は transport が検証した送信元 ID、`toPeerId` は
  自分の transport ID または `null`。自己申告の値から受信コンテキストを作ってはならない。
- `|now - ts| <= 120_000` (2分、両端含む)。record と異なり、Grant と旧形式の委譲は **now** で
  検証する(委譲には v1 の5分スキューを維持)。
- 送信ごとに CSPRNG で生成した16バイトの `nonce` を padding なしの正規 base64url
  (22文字、復号・再符号化一致)で送る。`(roomId, peerId, fromId)` ごとの nonce を保持し、
  既出なら拒否する。キャッシュは件数を制限し、期限切れを除去する。未来方向の鮮度許容でも
  再受理しないよう、少なくとも `max(受理時刻, ts) + 120_000` までは同じ nonce を保持する
  (境界含む)。容量不足時は有効なエントリを捨てて再送を許可せず、新規受理を抑制する。

record を peer で運ぶときは `body` 内に**元の署名付き record エンベロープ**を入れ、外側と
独立に検証する。内側は record の `ts` を使用し、外側の送信者を内側の作者とみなさない。

## サイズ上限

| 対象 | 上限 |
|---|---:|
| peer エンベロープ全体 | 7,800 UTF-8 バイト |
| record エンベロープ全体 | 56 KiB (57,344バイト) |
| `roomId` / `peerId` / `toPeerId` (文字列の場合) / `recordId` / `collection` / `type` (各) | 128 UTF-8 バイト |
| `grant` 内包オブジェクト(正規 JSON) | 2 KiB (2,048バイト) |
| `delegation` 内包オブジェクト(正規 JSON) | 1 KiB (1,024バイト) |

署名を含む受信 JSON の実バイト数(空白等も含む)で全体上限を検査する。送信側は正規 JSON を
使い、ゲーム transport の8 KiB フレーム用の余白を残す。直接送る record が7,800バイト以内でも、
peer に内包する場合は外側を含めてこの上限内であること。収まらない場合は大きな内容を CID
参照にする。署名後にフィールドを落とす・切り詰めることは**禁止**(v1 の proof の委譲省略とは異なる)。

## 受信フロー

1. サイズ(種類が未確定の場合はまず最大の56 KiB。peer 経路では7,800バイトを先に適用)。
2. 厳密な JSON パース(正規 JSON 節の拒否条件)。
3. スキーマ・バージョン・種類別サイズ/フィールド上限の検査。
4. peer のルーム/送信元/宛先/鮮度、または record の未来時刻制限。
5. `fromId` の署名検証。
6. Grant・旧形式の委譲・`personId` の検証(成功時のみ `{ leaf, person, delegated, legacyDelegation }` を得る)。
7. peer の nonce 再送拒否、または record の digest による重複排除。
8. アプリケーション認可(所有権、用途別 `body` 制約、ルーム参加権限等)。
9. マージ/メッセージ適用。認可成功時に重複排除状態を更新し、同じ入力が並行して受理されないよう
   重複判定と登録を一体として扱う。

## v1 との互換性

| 既存形式 | 署名/検証の扱い |
|---|---|
| mistseed の flat wire (`src/identity/wire.ts`, `stableStringify.ts`) | 元の stableStringify で検証。無効な委譲は leaf に縮退 |
| mistseed / tc-linkai の peer proof `did` / `didSig` | `mistseed/peer-did/v1\n<room>\n<peerId>` または `tc-linkai/peer-did/v1\n<room>\n<peerId>` (信頼済み context のみ)。proof はプロフィール本文を署名していない |
| gdm-world の flat v1 record (`wires.ts`, `catalogStore.ts`, `delegation.ts`) | 元の署名・作者判定・マージ規則で検証 |
| mistl の `t: "mistl-did-hello-v1"` (`net/peer_auth.rs`) | `node`・room・署名・時刻・hex nonce 等の元の規則で検証 |
| mistl の `t: "mistl-profile-v1"` (`net/peer_profile.rs`) | transport/DID の対応、元の署名・プロフィール規則で検証 |

それぞれの v1 は元の署名規則で検証してから内部表示/同期用の表現へ正規化する。
署名付きの原データを v2 に再シリアライズして署名済みとみなさない。元の署名対象となった
オブジェクト/原文を保持し、署名済みレガシーオブジェクト自体は再シリアライズしない。
v2 を名乗る無効な入力を v1 として再試行しない。新規 v2 発行は所有者の新しい署名を必要とする。

## 関連仕様・テストベクター

- [user-profile-v2.md](user-profile-v2.md) (`tc:profile` / `tc:avatar`)
- [vrm-avatar-v1.md](vrm-avatar-v1.md) (TCAV 暗号化コンテンツ)
- [canonical-json.json](../test-vectors/canonical-json.json) / [signed-envelope-v2.json](../test-vectors/signed-envelope-v2.json)
  (言語間テスト用。入力は生 JSON 文字列/バイト列として扱う)
