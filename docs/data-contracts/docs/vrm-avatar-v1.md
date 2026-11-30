# VRM アバター暗号化コンテンツ v1 (TCAV)

共有コンテンツストアに公開するアバターの VRM は、**常に TCAV で暗号化したバイト列**とする。
平文はローカルのインポート・レンダリング処理中にのみ扱う。ルーム参加者にはレンダリングのため
復号鍵を渡すため、この仕様はストア・他ピアのブロックキャッシュ・エスクローにそのまま使える
`.vrm` ファイルを残さないためのものであり、アクセス制御や DRM ではない。

## TCAV v1 バイトレイアウト

| オフセット (0始まり) | 長さ | 内容 |
|---:|---:|---|
| 0 | 4 | ASCII `TCAV` (`54 43 41 56` hex) |
| 4 | 1 | バージョン `01` hex |
| 5 | 12 | IV (96ビット) |
| 17 | 平文 VRM のバイト数 | AES-256-GCM ciphertext |
| ciphertext の直後 | 16 | GCM authentication tag (128ビット) |

ヘッダ先頭5バイト(`54 43 41 56 01`)が AAD (additional authenticated data)。暗号化のたびに
CSPRNG で新しい256ビット鍵と12バイト IV を生成し、ciphertext + tag を格納する。
コンテンツストアへの発行ファイル名は `avatar.tcav`。暗号化済みサイズは平文サイズ + 33バイト。
鍵自体は TCAV ファイルには格納しない。

先頭が `TCAV` のものは暗号化コンテンツとして扱い、未知バージョン、短すぎるヘッダ/tag、
鍵なし、GCM 認証失敗はエラーとする。鍵付き ref に対し TCAV でないバイト列が返る場合も
エラー。これらを平文としてパースし直さない。平文は後述の旧ベア CID の互換読み取りにのみ許す。

## 識別子と `vrmRef`

| 識別子 | 内容・用途 |
|---|---|
| `vrmChecksum` | 暗号化**前**の VRM バイト列の SHA-256、小文字 hex 64文字。暗号化し直しても同じモデルを識別 |
| `cid` | コンテンツストアに保存されたオブジェクト(TCAV v1 では暗号文)の CID。fetch / pin / block cache のキー |
| `vrmRef` | `cid` と復号鍵を結合した参照。旧形式は裸の `cid` |

`vrmRef` は `mistseed/src/avatar/index.ts` の `parseAvatarRef` / `formatAvatarRef` と同じ文法。
読み取り時には前後の空白を `trim()` (ECMAScript の trim 相当)で除く。trim 後1〜128文字。
発行側は空白なしの参照を使う。

```text
SEALED_REF = ^([A-Za-z0-9:_-]{1,84})\.([A-Za-z0-9_-]{43})$
BARE_REF   = ^[A-Za-z0-9:_-]{1,128}$
```

鍵は32バイトの正規 base64url (padding なし、43文字)。デコード後の長さを確認し、再エンコード
して同じ文字列になる場合にのみ有効とする(余剰ビットが立っている表記等は不正)。CID の字句
検査はコンテンツストアで解決可能なことの証明ではない。参照に鍵がある場合、取得には `cid`
だけを用いる。`vrmRef` 全体を CID として扱わない。

送信者は初回の発行で得た `vrmRef` をローカルで保持し、同じモデルをルームに参加するたびに
再暗号化しない(既存参照を再利用)。鍵付き参照はローカル保存と
[tc:avatar](user-profile-v2.md) の room-bound peer メッセージに限定する。公開カタログや
中継可能なレコード、ログ、ブロックキャッシュのキーには含めない。

## 取得・キャッシュ

1. `vrmRef` をパースして `cid` / `key?` に分ける。不正なら取得しない。
2. メモリキャッシュを確認する(後述の上限)。署名済みの参照と整合するモデルのみ再利用する。
3. `cid` で取得する。暗号化形式は最大 `50 MiB + 33` バイト、旧平文は最大 `50 MiB`。
   受信サイズを制限し、タイムアウトやキュー制限を適用する。
4. TCAV ヘッダ/バージョンを確認し、鍵と形式が整合する場合だけ復号する。
   平文はメモリ内でのみ得る(旧平文の場合もアプリのディスクキャッシュには平文を書かない)。
5. 平文サイズを検査し、`vrmChecksum` が提供されていれば SHA-256 を比較する。不一致なら破棄。
6. VRM としてパース・レンダリングする。途中失敗時は代替表示とし、不正なバイト列をモデルにしない。

| 項目 | 上限 |
|---|---:|
| 平文 VRM | 50 MiB (52,428,800バイト) |
| 外来モデルのディスクキャッシュ(暗号化済みバイトの合計) | 200 MiB |
| メモリ転送キャッシュ | デスクトップ48 MiB / タッチ端末32 MiB |
| 同時ダウンロード | デスクトップ4 / タッチ端末2 |
| ダウンロード待ちキュー | 64件 |
| fetch タイムアウト | 30秒 |

外来モデルのディスクキャッシュは同一オリジンの共有ライブラリ全体で LRU 等により上限を守る。
メモリ転送キャッシュ・同時実行数・待ちキューは各実行コンテキストで適用する。
自分がインポートしたモデルとは区別し、
外来モデルを平文で保存しない。メモリキャッシュ上限を超える単一モデルは取得上限内でも
キャッシュには残さない。キャッシュヒットでも checksum/鍵の条件を満たさない場合は使用しない。
キャッシュの保存に失敗した場合も平文保存へ縮退しない。

## モデルメタデータ (`VrmModelV1`)

発行済みモデルのローカルメタデータとカタログの共通形。`vrmRef` は**ローカル専用**フィールド。
外部カタログに掲載するときは `vrmRef` を除いた射影を使い、鍵は掲載しない。

```ts
type VrmModelV1 = {
  v: 1
  vrmRef: string              // ローカルで保持する参照。公開カタログでは省く
  vrmChecksum: string
  name: string                // モデルの表示名 (ファイル名等)
  size: number                // 平文 VRM のバイト数
  thumbCid?: string           // 内蔵サムネイルがある場合の CID
  ownerDid?: string           // 所有者として記録する Ed25519 did:key
  createdAt: number           // Unix epoch milliseconds
  updatedAt: number           // Unix epoch milliseconds
  meta: {
    vrmVersion: '0.x' | '1.0'
    title?: string
    authors: string[]
    licenseName?: string
    licenseUrl?: string
    avatarPermission: 'author' | 'licensed' | 'everyone' | 'unknown'
    commercialUsage?: string
    allowRedistribution?: boolean
    modification?: string
    creditNotation?: string
  }
}
type VrmCatalogModelV1 = Omit<VrmModelV1, 'vrmRef'>
```

`size` / 日時は非負の安全な整数(`size` は上記50 MiB以下)。`thumbCid` は VRM に内蔵された
サムネイルを画像として再エンコードしたもの(192 KiB = 196,608バイト以下、内蔵画像がない/不正な
場合は省略)。CID は [user-profile-v2.md](user-profile-v2.md) の字句制約に従う。`meta` は
VRM に記載された情報を表示するためのスキーマであり、不明なフィールドは省略する
(`authors` は不明なら空配列)。`ownerDid` は申告・記録上の所有者であって、作者やライセンスの
権利者を証明するものではない。

### VRM 0.x / 1.0 のメタデータ対応

`tc-linkai/src/world/vrmLicense.ts` の読み取り・許諾区分に合わせて正規化する。
VRM 0.x と 1.0 のライセンス表現が同じ意味になるとは限らないため、元のバージョンを保持する。

| 正規化後 | VRM 0.x (旧 meta) | VRM 1.0 (新 meta) |
|---|---|---|
| `vrmVersion` | `metaVersion: '0'` → `0.x` | `metaVersion: '1'` → `1.0` |
| `title` | `title` | `name` |
| `authors` | `author` を1要素の配列に | `authors` (配列) |
| `licenseName` | `licenseName` | 対応項目なし(存在する場合のみ保存) |
| `licenseUrl` | 有効な `otherLicenseUrl`、なければ `otherPermissionUrl` | `licenseUrl` |
| `avatarPermission` | `allowedUserName`: `OnlyAuthor` → `author`、`ExplicitlyLicensedPerson` → `licensed`、`Everyone` → `everyone` | `avatarPermission`: `onlyAuthor` → `author`、`onlySeparatelyLicensedPerson` → `licensed`、`everyone` → `everyone` |
| `commercialUsage` | `commercialUssageName` (原仕様の綴り、`Allow` / `Disallow` 等) | `commercialUsage` (`personalNonProfit` / `personalProfit` / `corporation` 等) |
| `allowRedistribution` | 対応なし | `allowRedistribution` (boolean) |
| `modification` | 対応なし | `modification` |
| `creditNotation` | 対応なし | `creditNotation` |

許諾区分が不明なら `unknown`、他の項目の値が分からない場合は省略する。`commercialUsage`
等の文字列はバージョンごとの値を保持し、0.x の値を1.0のより細かな区分に推測変換しない。
URL は妥当な HTTP/HTTPS のみを表示し、表示先の HTML 等にそのまま挿入しない。`undefined` と
`false` (明示的な再配布不可)は別の意味。不明な情報を許可として扱わない。

## 同一オリジンの共有 VRM ライブラリ

[vrm-model-library.md](vrm-model-library.md) の `tc-vrm-viewer` / `models` (平文 data URL の
`FileRecord`)に対する後継仕様。各アプリが直接開くブラウザの IndexedDB を以下に統一する。

| 項目 | 値 |
|---|---|
| DB 名 | `tc-vrm-library` |
| DB バージョン | `1` |
| オブジェクトストア | `models`, `metadata`, `keys`, `aliases` |

ストア間で同じ保存 ID (`storageId`、文字列)を使用する。TCAV のコンテンツ CID が分かる場合は
`cid:<cid>`、未公開のローカル暗号化モデル/旧平文をローカルのみで暗号化した場合は
`local:<vrmChecksum>` を使う。全ストアは out-of-line key (keyPath なし、autoIncrement なし)。
新 DB の初回作成時は全4ストアを同じバージョン変更トランザクションで作成し、参加アプリ間で
スキーマ変更を調整する。

```ts
type LibraryMetadataV1 = {
  model: VrmModelV1 | VrmCatalogModelV1
  origin: 'local' | 'foreign'  // 自己インポート / 他ユーザー由来
  lastUsedAt: number           // epoch ms (外来キャッシュの LRU 用)
  pin?: boolean               // 旧 vault のアップロード pin 設定を保持
  pending?: boolean           // 旧 vault の保留アップロード設定を保持
}
```

| ストア | キー | 値 |
|---|---|---|
| `models` | `storageId` | TCAV 暗号化 payload (`ArrayBuffer`)。受信済み TCAV は原バイト列のまま格納可能 |
| `metadata` | `storageId` | `LibraryMetadataV1`。`model` は参照保持が必要な自己発行モデルでは `VrmModelV1`、未公開・外来などでは `VrmCatalogModelV1` |
| `keys` | `storageId` | 非抽出可能(`extractable: false`)な AES-GCM `CryptoKey` (IndexedDB structured clone) |
| `aliases` | 配列キー `['checksum', checksum]` / `['record', appName, oldId]` / `['cid', oldCid]` | 解決先 `storageId` (文字列) |

インポート/移行は checksum で同一モデルを解決し、古い ID は alias で保持する。CID 別の
暗号文は区別し、checksum の alias は利用する1件を指す。暗号化 payload、メタデータ、鍵、alias
の書き込みを整合させる(トランザクション)。自己発行モデルは外来モデルキャッシュの LRU 対象外。
旧共有 `tc-vrm-viewer` DB の ID は tc-town 等から読み取った場合も
`['record', 'tc-vrm-viewer', oldId]` に統一し、他の旧 DB はそれぞれの出典アプリ名を使用する。
外来キャッシュの容量判定と書き込み/eviction は競合するタブ間で整合させる。
受信鍵は CryptoKey に import して復号に使い、外来キャッシュに生鍵を別途永続化する必要はない。
未公開ローカルモデルを初回公開する場合はメモリ内で復号し、新しく TCAV 化して発行、その
`vrmRef` をローカルに保存する。自己発行時に再送用の生鍵を含む `vrmRef` を保存する場合も
公開用メタデータと混同しない。非抽出鍵だけから再送用の生鍵を export することはできない。

**信頼境界は同一オリジン**。同一オリジンの別スクリプトも DB を読み書きでき、CryptoKey で
復号操作を呼べる。非抽出鍵は書き出しを抑えるものであり、同一オリジン内のアクセス制御ではない。

### 移行手順

各アプリは新 DB を優先して読み、必要な旧レコードを移行する。以下の順でモデルごとに処理する。

1. 旧 DB/参照を読み取り(旧 CID、ファイル ID、checksum、由来を保持)、既存の VRM をメモリに取得。
2. 平文サイズを検査し SHA-256 を算出。正常な既存 TCAV は認証・checksum を確認して再利用できる。
   平文しかない場合はローカルで暗号化する。移行それ自体では外来モデルを公開しない。
3. メタデータ/サムネイルを移し、`models` / `metadata` / `keys` / `aliases` を整合して書き込む。
   旧 `createdAt` / `updatedAt` の ISO 8601 は epoch ms に変換し、値がない場合は移行時刻を用いる。
   中断時に再試行できるよう、移行済み判定は新 DB の有効なエントリに基づく。
4. 自己モデルを新たに公開する場合は `avatar.tcav` の CID と鍵付き ref に切り替え、`tc:avatar`
   を送信する。ブラウザ側で復号失敗・DB 利用不可なら移行を中断し、平文保存で代替しない。

| アプリ | 旧データと切り替え |
|---|---|
| tc-vrm-viewer | `tc-vrm-viewer` v1 / `models` の `FileRecord.dataUrl` を読み、`id` / `checksum` を alias 化。新規インポート/取得/公開を新 DB へ切り替える |
| tc-town | 上記共用ライブラリの `blobKey` (旧 ID) / `vrmChecksum` で解決する処理を alias → 新 DB へ移行。キャラクター参照との対応を維持 |
| tc-travel | `tc-travel-vrm` v1 / `models` の `current` を移行。`character-index` の checksum、旧 `vrmCid` を alias から解決。旧 CID 取得時の平文はアプリのディスクに再保存しない。新しいルームアバターは TCAV ref を使う |
| tc-vrsns2 | `interop/vrmLibrary.ts` の旧共有ライブラリ checksum 参照、`tc-vrsns2-vault` v1 / `models` / `keys` の暗号化キャッシュ、game profile の `avatarCid` (VRM) を移行。自己モデルは TCAV 化、外来モデルは暗号化キャッシュにのみ保持 |
| tc-linkai | `tc-linkai-vault` v2 の `models` / `modelMeta` / `keys` (旧 vault の非抽出鍵)を利用してメモリ内で読み出す。受信 TCAV はそのまま、旧 vault に独自暗号化保存された VRM は TCAV に移す。旧 CID / checksum の alias、ローカルアップロードの pin/保留・由来を引き継ぐ。既存 `vrmRef` は利用可能なら再使用 |

**全アプリの移行が終わるまで旧 DB は読み取り可能なまま残す**。旧平文ライブラリへの新規
平文書き込みは止める。既存アプリの旧 ID / checksum / CID を壊さず、移行完了前に旧 DB を
削除しない。新規の他ユーザー由来モデルはどのアプリでも平文で保存しない。
`character-index` 等の公開用カタログに鍵付き `vrmRef` を追加する移行は行わず、VRM の同一性は
checksum で示す。復号に必要な参照のネットワーク配布は `tc:avatar` のルーム内に限定する。

## 旧ベア CID の VRM

旧 `vrmRef` が裸の CID で、取得結果が TCAV でない場合は引き続き平文 VRM として読み取れる
(サイズ・checksum・VRM パースの検査は必要)。裸 CID で TCAV が返った場合は鍵不足のエラー。
mistlib は取得したブロックを OPFS へそのまま永続化するため、旧平文 CID のブロックを後から
暗号化済みに変換することはできない(暗号文は別 CID になる)。既に残っている旧キャッシュにも
遡及できない。発行者は**新規の非暗号化 VRM 公開を停止**し、TCAV に切り替える。

## 関連実装・テストベクター

- mistseed: `src/avatar/index.ts` / `src/__tests__/avatar-seal.test.ts` (TCAV と ref)
- tc-linkai: `src/storage/modelVault.ts` (旧 vault), `src/world/vrmLicense.ts` (meta)
- [tcav-v1.json](../test-vectors/tcav-v1.json) (既存固定テストと同一の鍵・IV・平文・エンベロープ)
- [vrm-ref.json](../test-vectors/vrm-ref.json) (ref の文法と正規 base64url)
