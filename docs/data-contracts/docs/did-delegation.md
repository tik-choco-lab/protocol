# DID 委譲チェーン v1

> **DelegationV1 は旧形式。** [Grant](../../plans/auth/grant.md) を実装した版からは発行せず、本人の根拠にもしない。この文書の
> DelegationV1 の規則は、過去のデータとファイル署名を読むときのもの。[ペアリング](#経路a-ペアリングmistlib-ルーム経由推奨)は
> v2 に改め、Grant を渡す。

[did-identity.md](did-identity.md) の共有 DID は「同一オリジンに閉じた1つの did:key」であり、
別ブラウザ・別マシン・dev環境(別ポート)では別 DID になるため「同一人物」を表現できない。

この文書は、**恒久的な本人ID(root)がデバイス/オリジン鍵(leaf)へ署名で委譲する**ことで
オリジン境界を越えて同一ユーザーを識別する仕組みを定める。

- チェーン深さは **1 固定**(root → leaf のみ。sub-delegation なし)。
- root 鍵の custodian は **mistl**(推奨)。mistl を持たないユーザーは委譲なしで
  従来どおり leaf がそのまま本人IDとして扱われる。
- P2P ワイヤでの送信者解決は**失効リストを参照しない**。委譲は `exp` 付きの短命とし、再発行で回す。
  ファイル署名(`.tcsig`)については、root が署名する失効文書 `tc-sign:revocation` を
  検証者が選んで適用できる([失効](#失効ファイル署名)を参照)。
- 検証側は**後方互換**: 委譲が添付されていなければ従来どおり `fromId` の署名だけを検証する。

正典実装は `@tik-choco/mistai/identity`(mistai リポジトリ `src/identity/`)と
mistl の `src/identity/delegation.rs` / `src/identity/pairing.rs`。
アプリは自前で再実装せず、必ずこのどちらかを使う。

## 共有キー

| キー | ストレージ | 所有者 | スキーマ |
|---|---|---|---|
| `tc-shared-did-delegation-v1` | localStorage(アプリ名プレフィックスなし) | 共同所有(全 tc-* アプリ) | 旧形式。`DelegationV1` の JSON 文字列。新しく書かない |
| `tc-shared-did-grants-v1` | 同上 | 同上 | `GrantV1` の配列の JSON 文字列。64 個まで |

`tc-shared-llm-config-v1` と同じ「共同所有・ロックなし・last-write-wins」パターン。
CID 間接参照(`tc-shared-did-identity-cid-v1` 方式)は使わない ―― 委譲レコードは数百バイトで、
mistlib 未初期化でも読めることに価値があるため、値を直接 localStorage に置く。

`tc-shared-did-grants-v1` の Grant は秘密ではない(受け手の鍵が無ければ使えない)。足すときは期限から 30 日を過ぎたものを除き、発行者・受け手・`rel`・
用途・操作・資源が同じものを置き換える。使う前に毎回検証する。
期限切れのものは権限に使わず、[状態の表示](../../plans/auth/grant.md#状態の表示)と、つなぎ直す root を知るためだけに残す。旧キーに委譲があって使える Grant が無ければ、ペアリングの
やり直しを案内する。

値が壊れている・期限切れ・`leaf` がこのオリジンの DID と一致しない場合、読み手は
**キーを消さずに単に無視する**(別デバイス/別 leaf 向けの委譲を上書きしないため)。

## DelegationV1

```ts
type DelegationV1 = {
  v: 1
  root: string   // did:key(root 鍵の DID。本人の恒久ID)
  leaf: string   // did:key(委譲先。ブラウザ側の従来 identity)
  iat: string    // 発行時刻
  exp: string    // 有効期限
  sig: string    // root 鍵による署名
}
```

### 時刻形式

`iat` / `exp` は **RFC 3339 UTC・ミリ秒精度・`Z` サフィックス固定**
(例 `2026-07-28T04:05:06.789Z`)。JS の `Date#toISOString()` の出力形式そのもの。
Rust 側は `Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)` が同じ形式を出す。
`+00:00` オフセット形式や秒精度は**発行してはならない**(検証側は寛容にパースしてよい)。

### 署名

- 署名対象は `sig` を除いたオブジェクトの **stableStringify**(キーソート・`undefined` 除去の
  決定的 JSON)。キーがソートされる結果、対象文字列は常に
  `{"exp":...,"iat":...,"leaf":...,"root":...,"v":1}` の順になる。
- stableStringify の規約は [global-articles-wire.md](global-articles-wire.md) の `wireSign` と同一
  (除外するキー名だけが `signature` ではなく `sig`)。
- 署名は payload の **UTF-8 バイト列**に対する Ed25519、**パディングなし base64url** で符号化。
  `wireSign` の `signature` と同じ符号化。

### 検証規則

`verifyDelegation(delegation, { now, leaf? })` は以下をすべて満たすときのみ真:

1. `v === 1`、`root` / `leaf` / `iat` / `exp` / `sig` がすべて文字列。
2. `root` と `leaf` が well-formed な Ed25519 `did:key`(`0xed01` multicodec)。
3. `root !== leaf`(自己委譲は無意味なので拒否)。
4. `iat` / `exp` がパース可能で `iat < exp`。
5. `exp - iat <= 400日`(サニティ上限。無期限委譲の防止)。
6. `iat - 5分 <= now <= exp + 5分`(クロックスキュー許容 5 分)。
7. `sig` が `root` の鍵で検証できる。
8. `leaf` が指定された場合は `delegation.leaf === leaf`。

推奨 TTL は 60 日(範囲 1〜365 日)。漏洩時は委譲を再発行せず期限切れを待ち、leaf をローテーションする。
その leaf がファイル署名にも使われていた場合は、あわせて失効文書を発行する([失効](#失効ファイル署名))。

## ワイヤへの添付と送信者の解決

署名付きワイヤ(`tc-chat:post` / `tc-news:article` / …)は optional フィールド
`delegation?: DelegationV1` を持てる。

### 送信側

`delegation` は**署名の前に**ワイヤへ入れる。`wireSign` はフィールドホワイトリストを持たず
`signature` 以外の全フィールドを署名対象にするため、委譲も自動的に署名で保護される
(第三者が委譲を差し替え・剥奪すると署名が壊れる)。旧実装の検証側も、知らないフィールドを
含めて stableStringify するだけなので**そのまま検証が通る**。

### 受信側

次は旧形式の規則。Grant を実装した版では、手順 5 の代わりに送信者を leaf とし、「旧形式」と示す。

```
1. 従来どおり fromId(= leaf)の署名を検証。失敗なら破棄。
2. delegation が無ければ、送信者は fromId。終了(従来動作)。
3. delegation.leaf !== fromId なら **委譲だけ無視**(メッセージ自体は fromId 名義で有効)。
4. verifyDelegation に失敗したら **委譲だけ無視**(同上)。
5. すべて通れば送信者を root に帰属させる。表示・信頼判断・同一人物判定は root 基準。
```

解決結果の型:

```ts
type ResolvedSender = {
  id: string        // 同一人物判定に使うID: 委譲が有効なら root、そうでなければ leaf
  leaf: string      // 常に wire.fromId
  root?: string     // 委譲が有効なときのみ
  delegated: boolean
}
```

「委譲が壊れていてもメッセージは leaf 名義で有効」という縮退が重要 ―― 委譲の期限切れが
メッセージの消失に化けてはならない。

## root 鍵の保持

root custodian としての mistl は、「常駐して web app 群の永続性を代行する」という
mistl 全体の位置付けの identity 面での現れである。

| 保持者 | 保存場所 | 備考 |
|---|---|---|
| mistl(推奨) | `<data_dir>/identity/`(PKCS8) | 既存の identity 機構をそのまま root に使う |
| ブラウザのみ | 現行の共有 DID がそのまま root | 委譲なし。チェーン導入前と完全に同じ動作 |

mistl には tc-storage 互換の暗号化エンベロープ(AES-256-GCM + PBKDF2-SHA256 210k、
`identity::crypto`)があるため、root 鍵の持ち出し・バックアップはこの形式で行う。

## 発行経路

### 経路A: ペアリング(mistlib ルーム経由、推奨)

mistl の localhost HTTP API は CORS ヘッダを一切返さない設計(`x-mistl-ui: 1` 必須 +
Host 検証)なので、`tik-choco.github.io` のブラウザから直接は叩けない。
一方 mistl もブラウザアプリも mistlib ノードになれるため、**使い捨てルームでの
ペアリング**が最も摩擦の少ない経路になる。

```
mistl:    mistl key pair
          → ペアリングコード XXXX-XXXX-XXXX-XXXX を表示、導出ルームに join して待機
ブラウザ:  コードを入力 → 同じルームに join → leaf DID を送る
mistl:    コード由来の MAC を検証 → 用途ごとの Grant を署名して返す → セッション終了
ブラウザ:  MAC と Grant を検証 → tc-shared-did-grants-v1 に保存
```

#### ペアリングコード

- アルファベット: `0123456789ABCDEFGHJKMNPQRSTVWXYZ`(32文字。Crockford base32 から
  紛らわしい `I` `L` `O` `U` を除いたもの)。
- コードは**16文字**。16 個の暗号論的乱数バイトから `alphabet[byte & 0x1f]` で生成する
  (32 が 256 を割り切るので一様)。エントロピー 80 ビット。
- 表示は `XXXX-XXXX-XXXX-XXXX`。ハイフンは表示のみで、正規化で除去される。
- **正規化**(入力を受け取った側が必ず適用): 大文字化 → `I`/`L` を `1` に、`O` を `0` に
  置換 → アルファベット外の文字をすべて除去。結果がちょうど16文字でなければ不正なコード。

#### 導出

`code` は正規化済み16文字。`sha256` の出力は生の32バイト。

| 導出物 | 定義 |
|---|---|
| ルームID | `"tc-did-pair-" + hexLower(sha256("tc-did-pair-v1\|room\|" + code)).slice(0, 32)` |
| MAC鍵 | `sha256("tc-did-pair-v1\|mac\|" + code)`(生32バイト) |

ルームIDがコード由来なので、**コードを知らない者はルームを見つけられない**。

#### メッセージ(v2)

JSON を UTF-8 バイト列にして mistlib の raw メッセージとして**ルームへブロードキャスト**する
(mistlib はブロードキャストを送信者自身へループバックしないので、2ピアなら双方向
ブロードキャストで足りる)。`DELIVERY_RELIABLE`。

```ts
type PairRequest = {
  v: 2
  type: 'tc-did-pair:request'
  leaf: string     // ブラウザ側の did:key
  nonce: string    // 32桁の小文字hex(16バイト乱数)
  app: string      // 'tc-storage' 等。ログ/確認表示用。'mistl' は mistl だけが使う
  use: string[]    // 求める用途。1〜16 個、重複なし
  mac: string
}

type PairResponse = {
  v: 2
  type: 'tc-did-pair:response'
  nonce: string    // リクエストの nonce をそのまま返す
  grants: GrantV1[]
  mac: string
}

type PairError = {
  v: 2
  type: 'tc-did-pair:error'
  nonce: string
  code: 'expired' | 'rejected' | 'internal'
  message: string
  mac: string
}
```

[Grant](../../plans/auth/grant.md) を渡す。`delegation: DelegationV1` を返す v1 のメッセージは、送らず、受け付けない。
部屋とコードの導出は v1 と同じなので、旧版の mistl とのペアリングは時間切れになる。上に無いフィールドは無視するが、MAC の
対象には含める。

**用途**: ブラウザの既定の要求は `chat`、`profile`、`ai`、`escrow`、`sync`。`tunnel`、`file-sign`、`agreement` は、利用者が
選んだときだけ足す。mistl は求められた用途と `app` を画面に示し、利用者が認めたものだけを発行する。要求より少なくてよい。
知らない用途は発行しない。1 つも発行しなければ `rejected` を返す。

**2 台目の mistl** も同じ v2 で端末にする。2 台目は自分の鍵と DID を保ち、root 鍵は渡さない。渡す用途は画面で選び、`tunnel` は既定で
外す。端末になった mistl は、本人の端末を増やせない([`rel`](../../plans/auth/grant.md#rel-本人の端末とほかの人))。

**端末の種類**: リクエストに種類のフィールドは無い。mistl は、`app` が `mistl` と完全に一致すれば `native`、ほかは `browser` として
[状態記録](../../plans/auth/state.md#形式)に載せる。`app` は自己申告で、MAC はコードを知っていることしか示さない。種類は表示だけに使う。
mistl 以外の常駐アプリが端末になるときは、`app` の名前を増やさず、リクエストに省略可能なフィールドを足す。

**受け取り**: ブラウザは、自分の `nonce` で MAC の正しいレスポンスについて、`grants` が次をすべて満たすことを確かめる。
1 つでも満たさなければ、全部を捨ててペアリングを失敗で終える。

- 1 個以上で、要求した用途の数以下。用途は要求したもので、用途ごとに 1 つまで
- 形が正しく、`rel` が `device`、`par` が `null`、`aud` が自分の `leaf`、`iss` の署名が正しい
- `iss` がすべて同じ
- 今使える(`nbf - 120000 <= now < exp`)

`mac` = `base64url_nopad(HMAC-SHA256(MAC鍵, utf8(stableStringify(メッセージから mac を除いたもの))))`。

- MAC の対象は、キーを UTF-16 コード単位の順に並べた JSON。文字列と整数だけなので、[正規 JSON](signed-envelope-v2.md#正規-json-canonical-json) と同じ
  バイト列になる。鍵の導出の `tc-did-pair-v1` は v2 でも変えない。
- リクエストの MAC は「送り手がコードを知っている」ことを証明する。これが無いと、
  ルームに紛れ込んだ第三者が自分の leaf への Grant を騙し取れる。
- レスポンスの MAC は「返してきたのがコードを表示した本人の mistl だ」ことを証明する。
- 双方とも **MAC 検証に失敗したメッセージは黙って捨てる**(エラーも返さない)。

#### タイミングと寿命

| 項目 | 既定値 |
|---|---|
| ペアリングセッションの寿命 | 5 分(`mistl key pair --timeout`) |
| ブラウザ側のリクエスト再送間隔 | 3 秒(相手の join が遅れることがあるため) |
| ブラウザ側の全体タイムアウト | 60 秒 |
| mistl 側の応答の再送 | 1 秒おきに 4 回。最後の 1 秒後に離脱する |

セッションは**ワンショット**: mistl は 1 台に発行したら、その時点でコードを無効化し、以後のリクエストには応じない。
送った直後に離脱すると応答が失われることがあるので、**同じバイト列**の応答を再送してから離脱する。再送のために Grant を作り直さない。
`rejected` などのエラーも同じように再送する。リクエストは 1 件ずつ処理し、再送されたリクエストに二重に発行しない。
受け取る側は、最初の正しい応答だけを使う。タイムアウト時は、再送せずに離脱する。

### 経路B: 手動転送(コピペ / QR)

mistlib を使わない・使えない場合のフォールバック。

```
mistl key delegate --leaf did:key:z...
→ Grant の配列の JSON を標準出力
```

ユーザーがブラウザ側アプリに貼り付け、アプリが経路A の「受け取り」と同じ検査をして `tc-shared-did-grants-v1` へ保存する。
MAC が無いので、発行者の DID を画面に示して確かめてもらう。

## 失効(ファイル署名)

委譲の失効は、mistsign のファイル署名(`.tcsig` v1)の検証にだけ使う任意の文書で表す。
形式と検証規則の正本は mistsign CLI(`tik-choco/tc-sign`)の `docs/DESIGN.md` §7.2 で、
ここでは各実装の分担と配布・取得・検証の流れだけを定める。P2P ワイヤの
[受信側](#受信側)の手順は失効文書を参照せず、`exp` だけで判定する(受信時点で配布済みの
文書を前提にできないため)。

### 失効文書 `tc-sign:revocation` v1

root の鍵で署名した署名付きワイヤ([global-articles-wire.md](global-articles-wire.md) の
`wireSign` と同じ署名方法。`fromId` = root)。

```ts
type RevocationV1 = {
  type: 'tc-sign:revocation'
  v: 1
  fromId: string        // root の did:key(発行者)
  issuedAt: string      // 時刻形式は DelegationV1 と同じ(ミリ秒・Z)
  revoked: Array<{
    leaf: string        // 失効させる leaf の did:key。重複不可、root と同じ DID は不可
    revokedAt: string   // この時刻以降の署名を信用しない。過去も可、未来は issuedAt + 5 分まで
    reason?: string     // 最大 1000 文字
  }>                    // 1〜10000 件
  signature: string
}
```

- 失効の単位は「root がその leaf に出した委譲すべて」(DelegationV1 には ID がない)。
- 失効は追加だけ。新しい文書は以前の項目をすべて含め、同じ leaf は早いほうの
  `revokedAt` を残す。古い文書を渡されても失効が戻ることはない。
- 文書全体は最大 1 MiB。root 自身の鍵の失効は扱わない(検証者が信頼する一覧から外す)。

### 発行

| root の保持者 | コマンド | 備考 |
|---|---|---|
| mistsign の鍵ストア | `mistsign key revoke --leaf DID [--at 時刻] [--reason 文] [--from 既存文書] [-o 出力]` | mistsign 自身の鍵が root の場合 |
| mistl | `mistl key revoke --leaf DID [--at 時刻] [--reason 文] [--from 既存文書] [-o 出力]` | daemon が root 鍵で署名し、鍵は mistl の外に出ない。以前の失効は自動で引き継ぐ |

`mistl key export` で書き出した鍵を `mistsign key revoke --root-key` に渡す方法は、root 鍵が mistl の外に出るため使わない。

### 配布と取得

- 文書は 1 つの JSON ファイルで、root の署名により改ざんを検出できるため、配布経路は問わない
  (自分のサイトに置く、メールで渡す、合意の束 `mistsign:agreement` の `revocations` に入れる等)。
- 共有キーや固定の配布先は定めない。検証ツールは**自動で取得しない**(検証はオフライン)。
  どの文書を適用するかは検証者が選ぶ。
- 最新の文書だけを渡せば足りる(以前の項目をすべて含むため)。受け取った側が複数の文書を
  持っていても、最も早い `revokedAt` が使われるので順序は問わない。

### 検証

| 実装 | 使い方 |
|---|---|
| mistsign CLI | `mistsign verify --revocations FILE …`(複数回指定可) |
| mistl | `mistl verify --revocations FILE …`(mistsign CLI を呼ぶ) |
| Web(`@tik-choco/mistsign`) | `verify({ …, options: { revocations } })`。個別には `@tik-choco/mistsign/trust` の `parseRevocation` / `evaluateRevocations` |

規則の要点(詳細は tc-sign `docs/DESIGN.md` §7.2):

1. 渡された文書は形式と署名をすべて検証し、1 つでも不正なら検証全体をエラーにする。
2. 署名に添付された `delegation.root` が文書の `fromId` と一致し、署名の `fromId`(leaf)が
   `revoked` にあれば適用する(委譲自体の有効性は問わない)。複数あれば最も早い `revokedAt`。
3. 適用される場合、RFC 3161 の時刻証明が確認でき、その時刻 < `revokedAt` のときだけ有効のまま。
   自己申告の `signedAt` だけでは失効前と認めない。
4. 委譲のない署名や別の root の委譲には適用しない。ただし leaf が載っていれば注意を表示する。

### mistl の capability 取消との違い

mistl の `mistl-cap-revoke-v1`(`mistl authz` の capability ID を並べ、P2P で再送し、受信時点で
効く取消)は別の仕組みで、DelegationV1 や `.tcsig` には効かない。失効文書は後日オフラインで
検証されるファイル署名のために「いつから無効か」を持つ。

## 移行

既存の tc-storage DID は nodeId・共有リンク署名に使われ「顔が知られている」ため、
**既存 DID を root に昇格**させるのが基本方針:

1. ブラウザから既存 identity を暗号化エンベロープでエクスポート(tc-storage に既存機能)。
2. mistl にインポートして root にする。
3. ブラウザ側は新しい leaf 鍵を生成し、root から委譲を受ける。
4. ブラウザの nodeId は leaf DID に変わる(nodeId は元来デバイス単位の識別子なので許容)。

mistl を使わないユーザーは何もしなくてよい(手順 0 件、現行動作のまま)。

## 非採用案

- **ハッシュチェーン**: 個人 identity の紐付けに必要なのは「root がこの leaf を認めた」という
  **認可**であって、順序づけられた改ざん検知ではない。署名1本で足りる。
- **生鍵のコピー同期**(mistl とブラウザで同じ秘密鍵を持つ): 全ブラウザ文脈に root 鍵が
  露出し、デバイス単位の切り離しもできない。委譲の利点が全部消える。
- **ブロックチェーン**: 個人 identity の委譲に全体合意は不要。
- **UCAN フル実装**(capability・多段委譲): 現時点の用途(送信者の本人性)に対して過剰。
  スキーマに `v` があるので、必要になってから拡張する。
- **mistl の localhost API に CORS を開ける**: `tik-choco.github.io` を許可オリジンに
  加えれば経路Aは不要になるが、その瞬間から任意のページが CSRF 的に daemon を叩ける
  余地を作る(現在の「CORS ヘッダを返さない」設計はこれを構造的に防いでいる)。
  ペアリングのために恒久的な穴を開けるのは割に合わない。

## 未決事項

用途の制限と P2P での失効は、後継の [Grant](../../plans/auth/grant.md) と
[状態記録](../../plans/auth/state.md) で扱う。Grant に切り替えた版は、v1 の発行をやめ、移行期間を置かずに受け入れも終える
([切り替え](../../plans/auth/grant.md#delegationv1-との関係))。この文書の規則は、切り替える前の版と、過去のデータや
ファイル署名を読むときのもの。下の項目のうち、用途の制限と P2P の失効は v1 では行わない。

- [ ] P2P ワイヤの送信者解決に失効文書を適用するか(現状は適用しない。配布経路と、
      受信時点で文書を持っていない場合の扱いを決める必要がある)。
- [ ] leaf の粒度: 現状はオリジン単位(既存の共有 DID をそのまま leaf に流用)。
      デバイス単位まで割るかは未定。
- [ ] `scope` フィールド(アプリ名等での用途制限)の要否。v1 では持たない。
- [ ] tc-storage 共有リンクの署名を root 帰属にするかどうか(リンク検証側の対応範囲)。
