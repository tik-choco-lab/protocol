# ユーザープロフィール v2 (`tc:profile` / `tc:avatar`)

アプリ・端末横断の本人プロフィール(2D の表示情報)と、ルーム内の VRM アバター(3D)を
分離する契約。[TC Signed Envelope v2](signed-envelope-v2.md) による本人認証・署名を使う。
表示名・画像等は本人の自己申告であり、管理者権限やライセンスの証明には使わない。

## `tc:profile`: 永続レコード

| エンベロープのフィールド | 値 |
|---|---|
| `v` / `kind` / `type` | `2` / `"record"` / `"tc:profile"` |
| `collection` | `"tc:profile"` |
| `recordId` | `personId` (本人 DID。`grant` を付ける場合は root) |
| `op` | `"put"` 固定 |
| `rev` | 1 から始まる正の整数 |

```ts
type ProfileBody = {
  displayName: string
  bio?: string
  color?: string
  links?: { url: string; label?: string }[]
  imageCid?: string
  emoji?: string
  updatedAt: number
}
```

| フィールド | 制約 |
|---|---|
| `displayName` | 必須。前後の空白を除去済みであること(未 trim は不正)。1〜64 Unicode スカラー値、かつ256 UTF-8 バイト以下。制御文字(Unicode `Cc`、C0/C1)不可 |
| `bio` | 1,000スカラー値以下、かつ4,000 UTF-8 バイト以下。改行可。プレーンテキストまたは HTML を無効化した Markdown で表示する |
| `color` | `^#[0-9a-f]{6}$` (小文字 `#rrggbb`) |
| `links` | 1〜8要素。各要素は `url` 必須、`label` optional。`url` は絶対 HTTP/HTTPS URL、512 UTF-8 バイト以下、ユーザー情報(資格情報)・空白なし。`label` は32スカラー値以下 |
| `imageCid` | コンテンツストアの CID。1〜128 ASCII 文字。画像本体のインライン化は禁止 |
| `emoji` | 拡張書記素クラスタ(Unicode UAX #29)ちょうど1個、32 UTF-8 バイト以下。画像の表示用フォールバック |
| `updatedAt` | Unix epoch milliseconds (非負の安全な整数)。プロフィール内容を変更した時だけ更新 |

文字数は UTF-16 の `length` ではなくスカラー値の個数(emoji のみ書記素クラスタ数)。
`displayName` の trim・URL の空白検査には Unicode `White_Space` と U+FEFF を使う。
URL は `http://` または `https://` (scheme の大文字小文字は区別しない)で始まり、
非空ホストを持つ妥当な絶対 URL (WHATWG URL パーサーで検証可能)であること。制御文字・バックスラッシュ・authority の `@`
(空の userinfo も含む)は許さない。受信時に URL を正規化して署名対象を変えない。
`imageCid` はベア CID の文字集合 `[A-Za-z0-9:_-]` を使う(鍵付き VRM ref、data URL は不可)。
読み手は `ProfileBody` / link 要素 / `AvatarBody` の未知フィールドを受理し、表示には使わない
(署名対象としては受信したまま保持する。[conventions.md](conventions.md) のスキーマ進化ルールに従い、
optional フィールドは本仕様の改訂で追加する)。書き手は自分が定義していない未知フィールドを出さない。
ただし `vrmRef`・`avatarCid`・`portrait`・`avatarBase64`・`avatarDataUrl` は予約名で、`ProfileBody` に
含まれていれば不正(鍵付き VRM ref やインライン画像を中継可能なプロフィールに載せないため)。

### 更新・認可

- 書き手は現在の勝者の `rev` を確認して `rev = previous + 1` (初回1)とする。
  内容が変わった場合の `updatedAt = max(now, previous.updatedAt + 1)` (初回は `now`)。
  再送・再取得・再署名だけで本文を変更しない場合は `updatedAt` を進めない。
- 毎回**完全なスナップショット**を送る。optional フィールドの省略はクリアを意味し、
  過去の値とのフィールド単位マージや `null` によるクリアは行わない。
- エンベロープの検証に成功し、`recordId` が検証結果の `person` と一致することが作者の認可条件
  (`personId` とは比べない。旧形式の委譲が付いた端末の署名は、本人のプロフィールとして認めない)。端末が署名するときは、
  用途 `profile`、資源 `*` の [Grant](signed-envelope-v2.md#grant) を付ける。本人の別 leaf からの更新も同一レコードとし、エンベロープの
  `(rev, ts, digest)` で収束させる。`body.updatedAt` は merge の優先順位には使わない。
- `tc:profile` は record だがゲームルームでも渡せるよう、署名を含む**全体を7,800 UTF-8
  バイト以下**とする。各フィールドの上限を満たしていても合計が超える場合は書き手が署名前に
  内容を調整する。外側の peer に内包して送る場合はその overhead も別途加味する。
- プロフィールには **VRM フィールドを持たない**。VRM ref は `tc:avatar` でのみ送る。

### 画像アセット

`imageCid` は mistlib 等のコンテンツストアに pin した画像の CID。

| 項目 | 制約 |
|---|---|
| 形状・寸法 | 正方形、256 × 256 px 以下 |
| 形式 | WebP 推奨。JPEG / PNG も可 |
| サイズ | 128 KiB (131,072バイト) 以下 |

書き手は必要に応じてリサイズ・再エンコードしてから保存する。受信側は取得時にバイト数を
制限し、形式の magic bytes と実際にデコードした画像の寸法を検査する。CID や MIME の自己申告
だけでは信用しない。サイズ超過・形式不一致・解決/デコード失敗では画像未取得として扱う。

表示フォールバック順は **画像 → emoji → `color` の上に表示名の頭文字 → 汎用シルエット**。
画像が無い/使えない場合のみ次に進む。`color` がない場合はアプリの既定色を使い、利用できる
表示名もない場合は汎用シルエットにする。

## `tc:avatar`: ルーム内の VRM アバター

`v: 2`, `kind: "peer"`, `type: "tc:avatar"` とし、ルーム・送信者・宛先・時刻・nonce の
検証は [signed-envelope-v2.md](signed-envelope-v2.md) に従う。

```ts
type AvatarBody = {
  vrmRef: string
  vrmChecksum?: string  // 平文 VRM の SHA-256、小文字 hex 64文字
  thumbCid?: string     // VRM 内蔵サムネイルの CID (後継 VRM 仕様参照)
}
```

`body` は上のフィールドのみで構成する。`vrmRef` は128文字以下の `<cid>` (旧来の非暗号化モデル)または
`<cid>.<base64url 32-byte key>` (TCAV v1)。新規発行は TCAV を使い、裸の CID は旧形式を
読む場合のみ。書き手は trim 済み、読み手は trim 後の長さで判定する。
[vrm-avatar-v1.md](vrm-avatar-v1.md) が正確な文法・暗号化・取得上限を定める。
`thumbCid` は `imageCid` と同じ CID 字句制約を使うが、画像の上限等は VRM の仕様を参照。

鍵を含み得る `vrmRef` は**受信ルームに束縛された peer メッセージでのみ**ネットワーク送信する。
中継可能な record、公開カタログ、`tc:profile` や共有バスのメタデータ等へ含めてはならない。
ルーム参加者はレンダリングのために鍵を取得できる。この仕組みはアクセス制御ではない。

## 同一オリジンでの共有

[SHARED_BUS.md](SHARED_BUS.md) の汎用バスに以下のトピックを定義する。

| 項目 | 値 |
|---|---|
| topic | `user-profile` |
| localStorage キー | `tc-shared-user-profile-v1` |
| BroadcastChannel | `tc-shared-bus-v1` (既存契約のまま) |
| `SharedRecord.cid` | 最新の署名済み `tc:profile` エンベロープ JSON 全体を保存した CID (空文字不可) |
| `SharedRecord.meta` | `{}` (表示用ヒントは署名された本文から得る) |

書き手は署名・サイズ検証済みの完全なエンベロープを保存してから
`publishShared("user-profile", cid, {})` を呼ぶ。読み手は起動時 `readShared`、以後
`subscribeShared` で通知を受けて CID を解決し、エンベロープと本人を確認してマージする。
ローカルユーザー自身のプロフィールとして使うのは、そのユーザーが検証結果の `person` である
レコードのみ。バスの `from` / ISO 8601 の `updatedAt` は認証や rev の代替ではない。
読み取り失敗時は直前の検証済み状態を保持する。競合時は record の順序規則を用い、古い
ポインタの再通知で巻き戻さない。

旧 `tc-shared-profile-v1` は**再利用しない**。将来 `SHARED_BUS.md` のトピック一覧にも
`user-profile` を追記する(本仕様が先行して定義。既存バスの形式は変更しない)。

## プロフィールに含めない情報

- ルーム固有のニックネーム(ルーム側の状態)。
- presence (`online`, 参加ルーム一覧, `lastSeen` 等)。
- 言語・テーマ等のローカル設定。

## レガシーからの移行

**出典アプリ/形式ごとにマッピングを選ぶ**こと。同じ `avatarCid` でも画像と VRM の意味が
異なるため、フィールド名だけで判定しない。

| 出典 | `tc:profile` への変換 | `tc:avatar` / その他 |
|---|---|---|
| tc-linkai ローカル `{name, color, portrait, avatarCid, uid}` | `name` → `displayName`、`color`、`portrait` (インライン data URL) → 再エンコードして `imageCid` | `avatarCid` は VRM → `vrmRef`、`uid` はローカル alias のまま |
| gdm-world `gdmw:profile` | `displayName`, `bio`, `links`, `updatedAt`、`avatarCid` は画像 → `imageCid` | flat v1 record の元の署名/委譲を検証 |
| mistl IPC / peer profile | `display_name` (IPC) / `name` (peer) → `displayName`、`bio`、`avatar_cid` は画像 → `imageCid`、`avatar_thumb` / `avatar` (inline thumbnail) → 再エンコードして `imageCid`、`updated_at` (RFC 3339) → epoch ms | peer は `mistl-profile-v1` の規則で検証 |
| tc-chat 共有レコード | `display_name` / `name` → `displayName`、`bio`、`avatar` は画像 CID → `imageCid` | `vrm` は VRM CID → `vrmRef` |
| tc-chat peer record | `avatarCid` は画像 → `imageCid` | 旧 peer の規則で検証 |
| tc-vrm-viewer / tc-vrsns2 共有レコード | `name` → `displayName`、`avatarMime` + `avatarBase64` → 再エンコードして `imageCid` | VRM ライブラリは別契約 |
| tc-vrsns2 game profile | VRM と画像を混同しない | `avatarCid` は VRM → `vrmRef` |
| tc-travel | `avatarImage` / member の `avatarCid` は2D JPEG → `imageCid`、`avatarEmoji` → `emoji` | `vrmCid` は VRM → `vrmRef` |
| tc-storage | `profileName` → `displayName` | |
| tc-town | `displayName` | |
| tc-note | `name` → `displayName`、`color` | |
| tc-news | `userName` → `displayName` | |
| tc-jukebox | `displayName` | |

画像 CID が利用できる場合は取得・検査し、上限等が合わない場合は画像を再エンコードして
新しい CID を得る。異なる画像候補の優先順位はユーザーが選択できるローカル移行処理とし、
古い VRM CID は旧モデルの読み取り用とする(新規公開前に TCAV 化)。フィールドの欠落・不正値は
ローカル移行時に入力を補正/確認するが、既存の署名済みオブジェクトを書き換えない。

署名があるレガシーは必ず元の仕様で検証してから表示用に変換する。未署名データは
**ローカルの候補**に留め、所有者が新しい `tc:profile` を署名するまで v2 として共有しない。
旧 `did` / `didSig` は DID 所有証明であり、添付されたプロフィール全体を署名したものではない。

## 関連実装・テストベクター

- tc-linkai: `src/profile/localProfile.ts` (ローカルプロフィールと VRM ref)
- gdm-world: `src/lib/wires.ts` / `catalogStore.ts` (`gdmw:profile`)
- mistl: `src/identity/mod.rs` (`Profile`), `src/net/peer_profile.rs` (`PeerProfile`)
- mistseed: `src/peer.ts` / `docs/peer-proof.md` (旧 peer の DID 所有証明)

[tc-profile.json](../test-vectors/tc-profile.json) は本文制約の正例・負例。
エンベロープの署名/委譲は [signed-envelope-v2.json](../test-vectors/signed-envelope-v2.json) を参照。
