# tc-papers の localStorage キー

論文レビューアプリ。mistlib 使用: あり(暗号化バックアップバンドルの `storage_add` CID保存に使う)

| キー | スキーマ | 書き手 | 読み手 | 出典 |
|---|---|---|---|---|
| `tc-papers:reviews-v1` | 論文レビュー一覧(`Paper[]`) | tc-papers | tc-papers | tc-papers本体 |
| `tc-papers:backup-publish-state-v1` | `{ v: 1; signature: string }`(バックアップバンドルの内容シグネチャ。タイムスタンプ・`progress`相当を除いたSHA-256) | tc-papers | tc-papers | `papers-backup` トピックの発行側変更検知用(無限churn防止)。契約対象外のアプリローカルキー |
| `tc-shared-papers-backup-v1` | `SharedRecord`(`meta` は `PapersBackupMeta`。詳細は [../SHARED_BUS.md](../SHARED_BUS.md)) | tc-papers | **tc-storage(クロスアプリ読み取り)** | 共有バスの真の共有キー(アプリ名プレフィックスなし)。詳細は [../SHARED_BUS.md](../SHARED_BUS.md) の `papers-backup` トピック |

## クロスアプリ読み取り (pull 型)

| 読むキー | 所有者 | 用途 | 出典 |
|---|---|---|---|
| `mist_files_index` | tc-pdf-viewer | 「tc-pdf-viewer から選ぶ」で PDF 一覧を表示し、選んだ PDF 本体を mistlib `storage_get(cid)` で取得して tc-papers の IndexedDB (`tc-papers:pdfs-v1`) へコピーする。読み取り専用 | tc-papers/src/lib/pdfViewerLibrary.ts |
| `tc-app-manifest:tc-pdf-viewer` | tc-pdf-viewer | 一覧が空のとき「未訪問」か「PDF 0 件」かを見分ける案内用 | tc-papers/src/lib/pdfViewerLibrary.ts |

マニフェストの `reads` に `mist_files_index` を列挙する。

`tc-papers:reviews-v1` の各 `Paper` は任意フィールド `study`(理解モードのストーリーグラフと理解ツリー。
`{ createdAt, model, thesis, nodes, edges, tree, questions, followUps }`、型は tc-papers/src/types.ts の `Study`)
を持つことがある。`papers-backup` バンドルにもそのまま含まれる。

## 共有バス参加 (sharedBus)

tc-papers は [../SHARED_BUS.md](../SHARED_BUS.md) の汎用共有バス(`tc-shared-<topic>-v1` +
BroadcastChannel `tc-shared-bus-v1`)を vendor コピーしている(`tc-papers/src/lib/sharedBus.ts`)。
参加しているトピック:

- **`papers-backup`(書き手)**: レビュー/キューの変更にデバウンス後追従して
  `publishShared("papers-backup", "", meta)` を呼ぶ(起動時にも1回発行)。使い捨て
  AES-256-GCM鍵で暗号化したバックアップバンドル(`tc-papers:reviews-v1` の生配列。PDF本体は
  含まない)を mistlib の `storage_add` でCID化し、安定ID `tc-papers-backup` に対する
  「生きているコピーは常に1つ」の単一レコード置換パターンを採る(`books-backup` と同型)。
  各論文の一時的な `progress` フィールドは変更検知シグネチャから除外し、進行中のティックごとの
  再発行を防ぐ。読み手(tc-storage)の挙動を含む詳細は [../SHARED_BUS.md](../SHARED_BUS.md) の
  「既存トピック: `papers-backup`」を参照。

## app-manifest

`publishes: ["papers-backup"]` を追加すること(既存の `consumes`/`reads` はアプリ本体側の
実装に従う。詳細は [app-manifest.md](../app-manifest.md))。

## 特記事項

- 本ドキュメントは tc-papers のエコシステム契約登録(sharedBus / papers-backup 参加)のみを
  対象とする。ローカル専用キーの詳細スキーマは本体実装の確定後に追記する。
