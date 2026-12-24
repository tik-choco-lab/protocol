# Grant v1(草案)

Status: **草案**([README](README.md#承認済みの方針) の D2・D6・D7 と Q2〜Q6・Q11 は承認済み)

権限の委譲を 1 つの形式にまとめる。`DelegationV1`(本人の端末)、`mistl-cap-v1`(ほかの人への許可)、MCP ticket を
これに置き換える。土台は `mistl-cap-v1` の「子は親より広くできない」という規則。

## 形式

```ts
type GrantV1 = {
  t: 'mist-grant'
  v: 1
  id: string              // 32 桁の小文字 hex
  iss: string             // 発行者の DID
  aud: string             // 受け手の DID。iss と違うこと
  rel: 'device' | 'guest' // 受け手は、発行者本人の端末か、ほかの人か
  use: Purpose            // 用途。1 つだけ
  act: string[]           // 操作。1〜8 個、昇順、重複なし
  res: string             // 資源
  nbf: number             // 開始
  exp: number             // 期限
  par: GrantV1 | null     // 親。無ければ null(省略しない)
  to?: string[]           // 使える相手(検証者)の DID。1〜8 個、昇順、重複なし
  lim?: {                 // 使用量の上限。3 つの max のうち 1 つ以上
    period: 'day' | 'month' | 'total'
    max_requests?: number
    max_output_chars?: number
    max_stored_bytes?: number
  }
  sig: string             // iss の鍵による署名
}
```

- 署名対象は `mist-grant/v1\n` + 正規 JSON(最上位の `sig` だけを除く)。親は `sig` を含めてそのまま入る。
- `act`・`to` の昇順は UTF-16 コード単位の比較。ASCII なので byte 順と同じ。
- 全体で 8 KiB(8192 byte、受け取ったままの長さ)、鎖は 3 段まで。
- 複数の用途を渡すときは、用途の数だけ Grant を発行する。

### `rel`: 本人の端末と、ほかの人

2 つを区別しないと、「自分の AI を使ってよい」と渡した相手が、発行者本人として扱われてしまう。

| `rel` | 意味 | 置き換えるもの |
|---|---|---|
| `device` | 受け手は発行者本人の端末。行為は発行者のものになる | DelegationV1 |
| `guest` | 受け手は別の人。発行者の許可を使うが、行為は受け手のもの | mistl-cap-v1、MCP ticket |

`device` の Grant は、親が無いか、親が `guest` のときだけ発行できる。端末が端末を増やすことはできない。

root から順にたどり、`person` を決める。最初は根の `iss`。`device` では変えず、`guest` ではその `aud` に移す。
根の `iss` を `authority`(許可した人)と呼ぶ。

| 鎖 | `authority` | `person` |
|---|---|---|
| Alice →device→ Alice の電話 | Alice | Alice |
| Alice →guest→ Bob | Alice | Bob |
| Alice →guest→ Bob →device→ Bob の PC | Alice | Bob |
| Alice →device→ Alice の電話 →guest→ Bob | Alice | Bob |

## 用途

| `use` | `act` | `rel` | 期間の上限 | ブラウザの端末へ既定で渡す |
|---|---|---|---|---|
| `chat` | `post` | `device` | 14 日 | ○ |
| `profile` | `publish` | `device` | 14 日 | ○ |
| `ai` | `infer` | 両方 | 14 日 | ○ |
| `escrow` | `read`、`write` | 両方 | 14 日 | ○ |
| `tunnel` | `connect`、`stdio` | 両方 | **24 時間** | × |
| `file-sign` | `sign` | `device` | 14 日 | × |
| `agreement` | `accept` | `device` | **24 時間** | × |

- 知らない `use` と `act` は拒否する。用途を足すときは、この表を先に更新する。
- 既定の期間は、上限が 14 日の用途で 7 日、24 時間の用途で 24 時間。残りが半分を切ったら、発行者の mistl が新しい `id` で
  出し直す。失効した受け手には出し直さない。
- ブラウザへの既定は発行側の規則。× の用途は、利用者が用途を選んで明示したときだけ渡す。
  `mistl key link-mistsign` は `file-sign` だけを渡し、`agreement` は別の指定を要る形にする。
- 端末が受け取った `ai` などの Grant は、本人として使うためのもの。ほかの人へ渡す権限が要らなければ、
  発行側の画面で再発行の操作を見せない。

## 資源

`*`、または `/` で区切った 1〜8 個の区切り。全体で 512 byte まで。

- 区切りに使える文字は `A-Z a-z 0-9 . _ ~ : -`。ほかは UTF-8 の byte ごとに `%XX`(大文字の hex)で書く。
  そのまま書ける文字を `%XX` で書いたもの、空の区切りは拒否する。
- 最後の区切りだけは `*` にできる。

親 P が子 C を含むのは、次のどれかのとき。

1. P が `*`
2. P と C が同じ文字列
3. P が `<接頭辞>/*` で、C が `<接頭辞>/` で始まる

要求の資源は、次の表のとおりに書く。Grant の側は、上の `*` と `<接頭辞>/*` も使える(`chat` の `*` はすべての部屋)。
検証では上の一般の書き方だけを調べ、用途ごとの形は調べない。形の違う資源は要求と一致しないので、許可にならない。

| `use` | 要求の資源 |
|---|---|
| `chat`、`profile` | `<部屋>` |
| `ai` | `*`(モデルごとの制限は v1 に無い) |
| `escrow` | `<部屋>/<slot>` |
| `tunnel` | `tcp/<host>/<port>`、`udp/<host>/<port>`、`stdio/<名前>`。Grant に `*` を使うのは勧めない |
| `file-sign` | `*` |
| `agreement` | `<合意書の ID>` |

`mistl-cap-v1` の部屋名は `/` を含められる。写すときは部屋名を 1 つの区切りにし、`/` を `%2F` と書く。

## 検証

入力は、受け取ったままの Grant と次の情報。

| 名前 | 意味 |
|---|---|
| `at` | 判定する時刻。セッションでは現在時刻、ファイル署名では mistsign の判定時刻 |
| `timeProven` | `at` が時刻証明(RFC 3161)で確かめたものか。セッションでは偽 |
| `holder` | セッションの DID、またはファイルに署名した DID。**ノード ID から引いた DID は使わない** |
| `verifier` | 検証者自身の DID |
| `use`、`act`、`res` | 要求の内容。`use` は、要求を運んだセッションの用途と同じ |
| `trustedRoots` | 許可の発行を認める DID(自分自身と、手元の設定) |
| 状態記録 | [state.md](state.md) で取り込んだもの |

**1. 形**。提示された Grant から親へ順に、各段で次を調べる。

| 順 | 検査 | `reason` |
|---|---|---|
| 1 | 全体が 8192 byte 以内 | `size` |
| 2 | 厳密な JSON | canonical-json の理由 |
| 3 | 3 段以内 | `depth` |
| 4 | フィールドの集合と型、DID、`iss` ≠ `aud`、`nbf` < `exp`、資源の書き方、`sig` が 64 byte | `schema` |
| 5 | 知っている用途 | `unknown-purpose` |
| 6 | その用途にある操作 | `unknown-action` |
| 7 | 用途に合う `rel`。`device` の親は無いか `guest` | `rel` |
| 8 | `exp - nbf` が用途の上限以内 | `lifetime` |

検査 1 と 2 は全体に 1 回。3〜8 を、ある段で終えてから親の段へ進む。7 で見る親の `rel` が正しい値でないときは、
ここでは落とさず、親の段の 4 で `schema` にする。

**2. 権限**。同じ順に、各段で次を調べる。`期待する受け手` は、最初が `holder`、次からは 1 つ前の段の `iss`。

| 順 | 検査 | `reason` |
|---|---|---|
| 1 | `nbf - 120000 <= at < exp` | `time` |
| 2 | `aud` が期待する受け手 | `audience` |
| 3 | `use` が要求と同じ | `purpose` |
| 4 | `act` に要求の操作がある | `action` |
| 5 | `res` が要求の資源を含む | `resource` |
| 6 | `to` があれば `verifier` を含む | `verifier` |
| 7 | 失効していない(下記) | `revoked` |
| 8 | 親があれば、親より広くない(下記) | `attenuation` |
| 9 | `iss` の鍵で署名を検証できる | `signature` |

**3. 根**。鎖に `guest` が 1 つでもあれば、`authority` が `trustedRoots` に入っていること(`untrusted-root`)。
`device` だけの鎖は「誰か」を示すだけで、許可にはならない。`person` を手元の allow 規則や、署名者の期待値と照らす。

**4. 状態記録**。用途ごとの[状態記録の扱い](#失効と状態記録)に従う。

すべて通れば `{ holder, person, authority }` を得る。1 つでも落ちたら、その Grant は使わない。DelegationV1 のように
「委譲だけ無視して続ける」扱いにはしないが、`holder` 本人として別に許可されているかは判断してよい。

### 親より広くない

子は次をすべて満たす。

- `iss` が親の `aud`、`use` が親と同じ、`act` が親の部分集合、`res` を親の `res` が含む
- `nbf` が親以降、`exp` が親以前
- 親に `to` があれば、子にも `to` があり、その部分集合
- 親に `lim` があれば、子にも `lim` があり、`period` が同じで、親にある `max_*` が子にもあり、親以下

`lim` は**検証者ごと**の上限で、検証者の間で合算しない。全体の量を抑えたいときは `to` を 1 人にする。
使用量は、鎖の中で `lim` を持つすべての段に、`(iss, id)` ごとに付ける。どれか 1 つでも足りなければ、どの段にも付けずに断る。

## 失効と状態記録

各段について、その段から根までの `iss` の状態記録をすべて見る。次のどれかなら失効。

- その発行者の記録が、その段の `aud` を失効した端末に載せている
- その発行者の記録が、その段の `id` を失効した Grant に載せている
- その発行者の root 鍵が[引き継がれている](state.md#root-鍵の引き継ぎ)(`retiredAt` を失効の時刻とする)

`file-sign` と `agreement` だけは、`timeProven` が真で `at` が失効の時刻より前なら有効のままにする。
失効の時刻が複数あれば最も早いものを使う。ほかの用途では、失効の時刻に関係なくただちに無効にする。

### 状態記録を取得できないとき

| 用途 | 記録が無い、または古い | 番号の衝突を見た |
|---|---|---|
| `chat`、`profile`、`ai`、`escrow` | 期限まで許可 | 許可を続け、本人に知らせる |
| `tunnel` | **拒否** | **拒否** |
| `file-sign` | 有効のまま「失効は未確認」と表示。検証者の設定で拒否にできる | **拒否** |
| `agreement` | **拒否**(合意の成立を保留) | **拒否** |

記録が要る相手は、`authority` と、`device` の Grant の発行者全員。根から順に、相手ごとに次を調べる。
**判定に使う記録**は、保存している記録のうち `ts` が `at + 5 分` 以内で、番号が最も大きいもの。
セッションでは最新の記録になる。過去の合意では、後から端末を足した記録を根拠にしないための条件になる。

| 順 | 検査 | 対象の用途 | `reason` |
|---|---|---|---|
| 1 | 判定に使う記録がある | `tunnel`、`agreement` | `state-unavailable` |
| 2 | 番号の衝突が無い | `tunnel`、`agreement`、`file-sign` | `state-conflict` |
| 3 | 判定に使う記録の `ts` が `at - 24 時間` 以降 | `tunnel`、`agreement` | `state-stale` |
| 4 | その相手が発行した `device` の `aud` が、判定に使う記録の `devices` にある | `tunnel`、`agreement` | `device-unlisted` |

`agreement` の束には、承諾の時点の状態記録を入れる。後から検証する人が、その時点の端末の一覧を確かめられる。後で分かった失効は、上の「失効」の規則で別に適用する。
`ts` は本人の申告なので、承諾の署名と時刻証明の対象に記録の digest も含める。含め方は T20 で決める。

Grant を使わず、`holder` 自身が allow 規則に載っている場合は、記録が無くても許可してよい。ただし、`holder` の記録に
番号の衝突があれば重い用途(`tunnel`、`file-sign`、`agreement`)を、引き継ぎがあればすべての用途を止める。
`person` として allow 規則に当てる root も同じ。

## 運び方

| 場面 | 方法 |
|---|---|
| root から本人の端末へ、最初に渡す | [ペアリング v2](../../data-contracts/docs/did-delegation.md#メッセージv2)、または手動の転送 |
| 発行者から受け手へ、出し直しやほかの人への許可を渡す | `capability` のセッションの `grant` メッセージ |
| 受け手から検証者へ、要求の前に提示する | 同上 |
| 署名した record やルームメッセージに添える | Envelope v2 の [`grant` フィールド](../../data-contracts/docs/signed-envelope-v2.md#grant)。親の無い `device` だけ |

`grant` メッセージの形式は [state.md の「`capability` のメッセージ」](state.md#capability-のメッセージ)。受け取った側は、セッションの
DID と比べて扱いを決める。どちらでもないものと、署名の合わないものは捨てる。

- `aud` がセッションの DID: 相手の**提示**。相手がほかの用途のセッションで送る要求の判断に使う。相手ごとに 16 個まで持つ。
  発行者を一時的に[知っている root](state.md#取り込み) とし、置けなければその Grant を断る。検証の結果は覚えておかず、
  要求のたびに検証し直す。
- `iss` がセッションの DID で、`aud` が自分: 相手からの**交付**。自分の Grant として保存する。発行者ごとに 16 個まで。

## DelegationV1 との関係

旧形式の仕様は [did-delegation.md](../../data-contracts/docs/did-delegation.md)。v1 には用途も ID も無く、深さは 1、
P2P では失効を見ない。

| v1 | Grant |
|---|---|
| `root` / `leaf` | `iss` / `aud`、`rel: "device"` |
| `iat` / `exp`(文字列) | `nbf` / `exp`(ミリ秒の整数) |
| 期限の後も 5 分許す | 許さない。開始の前だけ 2 分許す |
| 用途なし | `use`、`act`、`res` が必須 |
| 無効なら leaf 名義に縮退 | 無効なら使わない |

**切り替え**: Grant を実装した版から、v1 の委譲を受け入れない(Q2)。移行期間、受け入れ終了日、互換の設定は置かない。
旧形式が残る間は、チャット用に委譲した鍵で本人の署名ができてしまうため。

- セッションと P2P のどの用途でも、v1 を本人の根拠にしない。`chat` と `profile` も例外にしない。
- 同じ版で、v1 の発行をやめて Grant に置き換える。v1 を自動で Grant に変換しない。root が新しく署名する。
- 委譲済みの端末は、root が Grant を出し直すまで本人として扱われず、端末の DID のままになる。画面とリリースノートで案内する。
- **保存済みのデータは消さない。** v1 の委譲が付いた過去の投稿などは、書き手の署名だけを検証し、本人ではなく端末の鍵の名義で
  表示して、「旧形式」と分かるようにする。`person` と許可の判断には使わない。
- 委譲済みの端末は、[ペアリング v2](../../data-contracts/docs/did-delegation.md#メッセージv2) で Grant を受け取り直す。

**ファイル署名と合意書**(mistsign。実装は T20):

- `file-sign` の Grant の無い委譲付きの署名は、既定で拒否する。過去に署名したファイルを確かめるときだけ、検証者が明示して
  v1 を読む設定を使える。結果には「旧形式の委譲」と必ず示し、Grant で確かめたものと区別する。
- 合意書には `agreement` の Grant が要る。v1 を読む設定は、合意書には使えないようにする。
- 委譲を使わず root の鍵で直接署名したものは、この変更の対象外。

## mistl-cap-v1、MCP ticket との関係

| mistl-cap-v1 | Grant |
|---|---|
| `fromId` / `aud` | `iss` / `aud`、`rel: "guest"` |
| `svc` | `use` |
| `act`、`to`、`lim`、`nbf`、`exp` | 同じ意味。`to: []` は使えない |
| `res` | 部屋名を 1 つの区切りとして書き直す |
| `prf` | `par`(無いときは `null`) |
| `mistl-cap-revoke-v1` | 状態記録の `revoked.grants` |
| 最長 366 日 | 用途の上限まで |

狭める規則、開始の許容 2 分、期限の後を許さない点、3 段、8 KiB は同じ。

MCP ticket は、Noise の固定鍵・origin・instance・epoch も束縛している。Grant だけでは置き換わらない。MCP の wire を
変えない間は ticket をそのまま使い、統合は MCP の次の版で決める。用途 `mcp` もそのときに足す。
