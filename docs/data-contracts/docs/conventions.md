# 規約

## 新規キーの命名規約

- 新規キーは **`tc-<app>:<name>`** 形式(コロン区切り、`tc-note`/`tc-chat`/`tc-mistllm` が
  概ねこの規約に従っている)を推奨する。
- 既存の `mist_*`(tc-pdf-viewer)、`tc-<app>-<name>-v1`(tc-storage/tc-translate/tc-home/
  tc-pdf-viewer、ハイフン区切り+version サフィックス)はレガシーとして**現状維持**する。
  リネームによるクロスアプリ読み取りの破壊を避けるため、既存キーは移行しない。
- スキーマを破壊的に変更しない限り、既存キーのままフィールド追加は可能(下記「スキーマ進化
  ルール」参照)。
- アプリを横断して共有することを意図した「共有キー」(例: `tc-shared-did-identity-cid-v1`)は、
  あえてアプリ名プレフィックスを付けず `tc-shared-<name>` 形式にする。現状この方式は
  DID identity で tc-storage・tc-chat・tc-vrm-viewer・tc-news・tc-vrsns2 の5アプリが採用しており、
  仕様は [docs/did-identity.md](did-identity.md) を参照。新たに真の共有データを設計する場合は
  この方式を検討すること。

## スキーマ進化ルール

1. **後方互換な変更**(フィールド追加、optional 化)は同じキーのままでよい。読み手は
   未知フィールドを無視し、欠落フィールドにはデフォルト値を当てる実装にすること。
2. **破壊的な変更**(型変更、必須フィールド削除、意味変更)は以下のいずれかを取る:
   - 新しいキー名を使う(例: `tc-storage-settings-v1` → `tc-storage-settings-v2`)。
   - 値に `version` フィールドを持たせ、読み手がバージョンごとに分岐する。
3. **旧形式フォールバックの例**: tc-pdf-viewer の `mist_ocr_markdown_index` /
   `mist_translated_markdown_index` は、値が裸のCID文字列(最古)/`{ content: string }`
   インラインオブジェクト(旧)/`{ cid: string, updatedAt: number, ... }`(現行)の3形式で
   存在する([docs/keys/tc-pdf-viewer.md](keys/tc-pdf-viewer.md) 参照)。新規書き込みは常に
   現行形式だが、読み取り側は3形式すべてをハンドリングするパーサーを書き、いずれか1つに
   決め打ちしないこと。tc-note の `importDocument.ts` がこのパターンの実装例。

## 新しい通信・保存形式の暗号方式と版

このリポジトリで今後定義する通信・保存形式には、**方式の識別子 `suite` と形式の版
`version` を必ず含める**。既存形式の後継版も対象とする。例えば、鍵共有のメッセージ、
署名付きレコード、暗号化した保存データに適用する。

- 各形式の仕様で、`version` ごとのデータの構造と、`suite` ごとに使う暗号方式の組み合わせ
  (鍵共有、鍵導出、暗号化、署名など、その形式で使うもの)を定める。方式を差し替えるときは
  新しい `suite` を割り当て、既存の識別子の意味を変えない。
- 読み手は対応する `version` と `suite` の組み合わせだけを受け入れる。新形式でどちらかが
  欠けている場合や未対応の組み合わせの場合は拒否する。上のスキーマ進化ルールによる
  デフォルト値の補完や旧形式へのフォールバックは行わない。
- 新しい鍵共有では、P-256 や X25519 などの従来方式だけで共有鍵を確立してはならない。
  耐量子計算機暗号による鍵共有と併用し、従来方式だけに切り替える選択肢も設けない。

既存形式には遡って適用しない。例えば [EncryptedPayload v1](encrypted-bundle.md) の保存データは
従来どおり読み取り、[Signed Envelope](signed-envelope-v2.md) の既存の署名は各版で定めた
正規化・署名対象・検証手順を維持する。新しい必須項目の追加や既存データの書き換えは行わない。

## クロスアプリ読み取りの原則

- **読み手が防御的にパースする**。他アプリのキーを読む場合、`JSON.parse` は必ず
  try/catch し、フィールドの型を検証してからデフォルト値にフォールバックすること
  (書き手側のスキーマ変更で壊れることを前提にする)。
- **書き手は他アプリを知らない**。あるアプリのキーを別アプリが読んでいても、書き手側の
  実装はそれを意識せず自分のドメインのためだけにスキーマを進化させてよい。クロスアプリ
  読み取りの互換性維持は読み手側の責務。
- クロスアプリで読まれているキーがあれば、書き手アプリの `docs/keys/<app>.md` にその旨
  (読み手アプリ名)を明記する。本リポジトリ調査で判明している既知のクロスアプリ読み取り:
  - tc-note → tc-pdf-viewer: `mist_ocr_markdown_index`, `mist_translated_markdown_index`
  - tc-note → tc-translate: `tc-translate-history-v1`(キー名がハードコードで衝突・共有)
  - tc-storage ⇄ tc-chat ⇄ tc-vrm-viewer ⇄ tc-news ⇄ tc-vrsns2: DID identity は `tc-shared-did-identity-cid-v1`
    経由で共有される(各アプリのローカルミラーキーは独立だが最終的に同一DIDへ収束する)。
    詳細は [docs/did-identity.md](did-identity.md) 参照。
  - tc-pdf-viewer → tc-note: OCR Markdown インデックスは `mist_ocr_markdown_index` の直接
    クロスアプリ読み取りに加え、汎用共有バス `sharedBus`(`tc-shared-<topic>-v1` +
    BroadcastChannel `tc-shared-bus-v1`)のトピック `ocr-markdown-index` 経由でも共有される。
    tc-note / tc-storage / tc-pdf-viewer の3アプリに同一契約の `sharedBus` モジュールが
    vendor コピーされている。詳細は [docs/SHARED_BUS.md](SHARED_BUS.md) 参照。

## 開発時の注意(再掲)

dev サーバーはアプリごとに別ポートで動くため localStorage/OPFS は共有されない。
クロスアプリ連携を確認する際は、本番相当の同一オリジン配信で行うこと(README.md 参照)。
