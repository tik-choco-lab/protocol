# tc-books の localStorage キー

複式簿記の会計/家計簿アプリ。mistlib 使用: あり(暗号化バックアップバンドルの `storage_add` CID保存に使う)

| キー | スキーマ | 書き手 | 読み手 | 出典 |
|---|---|---|---|---|
| `tc-books:books-v1` | `{ v: 1; books: Book[]; activeBookId: string }`(帳簿の一覧。`Book` は `id`・`name`・`kind`・`createdAt`・`roomId`・`shared` など) | tc-books | tc-books | tc-books/src/lib/store.ts:46 |
| `tc-books:journal-v1:<bookId>` | `{ v: 1; entries }`(帳簿ごとの仕訳) | tc-books | tc-books | tc-books/src/lib/store.ts:57-59。接尾辞のない `tc-books:journal-v1` は旧形式で、起動時に `:default` へ移す |
| `tc-books:accounts-v1:<bookId>` | `{ v: 1; accounts }`(帳簿ごとの勘定科目) | tc-books | tc-books | tc-books/src/lib/store.ts:63-65。旧 `tc-books:accounts-v1` も同様に移す |
| `tc-books:receipt-drafts-v1:<bookId>` | 領収書の下書き(最大10件) | tc-books | tc-books | tc-books/src/lib/store.ts:66-68。旧 `tc-books:receipt-drafts-v1` も同様に移す |
| `tc-books:issued-receipts-v1:<bookId>` | `{ v: 1; receipts }`(発行した領収書) | tc-books | tc-books | tc-books/src/lib/store.ts:69-71 |
| `tc-books:receipt-issuer-v1:<bookId>` | 領収書の発行者情報 | tc-books | tc-books | tc-books/src/lib/store.ts:72-74 |
| `tc-books:import-ids-v1` | `Record<string, string>`(取り込み済みの行の ID 対応。重複取り込みの防止) | tc-books | tc-books | tc-books/src/lib/store.ts:1194 |
| `tc-books:settings-v1` | アプリ設定 | tc-books | tc-books | tc-books本体 |
| `tc-books:settings-tab` | 設定画面で開いていたタブ | tc-books | tc-books | tc-books/src/views/SettingsView.tsx:75 |
| `tc-books:theme` | テーマ設定 | tc-books | tc-books | tc-books本体 |
| `tc-books:locale` | 表示言語 | tc-books | tc-books | tc-books/src/lib/locale.ts:11 |
| `tc-books:ai-locale` | AI 応答の言語 | tc-books | tc-books | tc-books/src/components/BooksAiSettings.tsx:32 |
| `tc-books:onboarding-done` | 初回案内の完了フラグ | tc-books | tc-books | tc-books/src/lib/onboarding.ts:7 |
| `tc-books:node-id` | mistlib ノードID | tc-books | tc-books | tc-books/src/lib/mistClient.ts:39。CLI の `vault sync` は実行ごとに新しいノードIDを使い、ライブラリへ保存しない(下記「特記事項」) |
| `tc-books:vault-metadata-v1` | `{ v: 1; baseline; clock; change: "local" \| "restore"; records }`(MistVault 同期のレコード単位の改訂情報) | tc-books | tc-books | tc-books/src/lib/vault/metadata.ts:24 |
| `tc-books:index-metadata-v2` | `{ scopes; rotations; pendingRotations? }`(帳簿ルームの範囲と、共有停止時のルーム切り替えの記録) | tc-books | tc-books | tc-books/src/lib/vault/indexMetadata.ts:96 |
| `tc-books:vault-part-v1:<partId>` | 画像などの分割データの CID 参照(`partId` は `f:` + SHA-256 hex、1件最大 10 MiB) | tc-books | tc-books | tc-books/src/lib/vault/parts.ts:6 |
| `tc-books:mcp-access-v1:<pairing>:<bookKey>` | `"none" \| "read" \| "gateway" \| "write" \| "destructive"`(アプリの MCP 提供で、帳簿ごとに許す操作)。`<pairing>` は mistl とのペアリング(`mist-mcp:v1:pairing` のチケットの `[iss, id]` の JSON)、`<bookKey>` は `[book.id, book.roomId, book.createdAt]` の JSON | tc-books | tc-books | tc-books/src/lib/mcpAccess.ts:12。ペアリングが変わると以前の権限は参照されない。未設定は `none` |
| `tc-books:mcp-journal-history-v1:<book>` | MCP 経由の仕訳変更の履歴(`<book>` は `[book.id, book.createdAt]` の JSON) | tc-books | tc-books | tc-books/src/lib/store.ts:45,60-62 |
| `tc-books:cli-mcp-access-v1` | `Record<bookKey, "none" \| "read" \| "write" \| "destructive" \| "all">`(CLI の `tc-books mcp` が帳簿ごとに許す操作。未設定の帳簿は `write`) | tc-books CLI | tc-books CLI | tc-books/cli/mcp.ts:27-31。CLI のライブラリ(SQLite)にだけ置き、`vault sync` のブラウザには渡さない |
| `tc-books:backup-publish-state-v1` | `{ v: 1; signature: string }`(バックアップバンドルの内容シグネチャ。タイムスタンプ相当を除いたSHA-256) | tc-books | tc-books | `books-backup` トピックの発行側変更検知用(無限churn防止)。契約対象外のアプリローカルキー |
| `tc-shared-books-backup-v1` | `SharedRecord`(`meta` は `BooksBackupMeta`。詳細は [../SHARED_BUS.md](../SHARED_BUS.md)) | tc-books | **tc-storage(クロスアプリ読み取り)** | 共有バスの真の共有キー(アプリ名プレフィックスなし)。詳細は [../SHARED_BUS.md](../SHARED_BUS.md) の `books-backup` トピック |

## 共有バス参加 (sharedBus)

tc-books は [../SHARED_BUS.md](../SHARED_BUS.md) の汎用共有バス(`tc-shared-<topic>-v1` +
BroadcastChannel `tc-shared-bus-v1`)を vendor コピーしている(`tc-books/src/lib/sharedBus.ts`)。
参加しているトピック:

- **`books-backup`(書き手)**: 仕訳/勘定科目/アプリ設定の変更にデバウンス後追従して
  `publishShared("books-backup", "", meta)` を呼ぶ(起動時にも1回発行)。使い捨て
  AES-256-GCM鍵で暗号化したバックアップバンドルを mistlib の `storage_add` でCID化し、
  安定ID `tc-books-backup` に対する「生きているコピーは常に1つ」の単一レコード置換パターンを
  採る(`town-backup` と同型)。読み手(tc-storage)の挙動を含む詳細は
  [../SHARED_BUS.md](../SHARED_BUS.md) の「既存トピック: `books-backup`」を参照。

## app-manifest

`publishes: ["books-backup"]`, `consumes: []`, `reads: []`([app-manifest.md](../app-manifest.md)参照)。

## 特記事項

- 本ドキュメントは tc-books のエコシステム契約登録(sharedBus / app-manifest / llm-config
  参加)のみを対象とする。ローカル専用キーの詳細スキーマ(仕訳・勘定科目の型など)は
  tc-books本体の実装確定後に追記する。上の表のローカルキーは 2026-12-09 時点の tc-books develop
  (作業ツリーを含む)から拾ったもの。
- イベント名 `tc-books-data-changed`・`tc-books:locale-change`・`tc-books:ai-locale-change` は
  同一タブ内の通知用で、localStorage のキーではない。sessionStorage の `tc-books-cli` は
  CLI が起動したブラウザでの初期化済みの印。
- **MCP の権限**: アプリと CLI は別々に権限を持つ。アプリは mistl とのペアリングごと・帳簿ごとに
  `tc-books:mcp-access-v1:` を持ち、未設定は `none`(何も許さない)。CLI は
  `tc-books:cli-mcp-access-v1` を持ち、未設定の帳簿は `write`(読み取りと追加。tc-books 0.1 の
  CLI の動作を保つため)。CLI は変更ごとに確認しないので、確認は MCP クライアント側で行う。
  CLI の権限は `vault sync` のブラウザに渡さないので、同期で広がることはない。
- **CLI のノードID**: `tc-books vault sync` は TC Presenter と同じく実行ごとに新しいノードIDを使う。
  同じノードIDで短時間に再起動すると、mistlib 0.8.0-beta.6 までは相手(mistl など)の送信の
  通し番号が前回の接続から続き、新しいプロセスの並べ替えバッファで保留されて要求が
  タイムアウトするため。mistlib の修正(相手の通し番号が 1 に戻ったら自分の送信側も 1 から
  始め直す。mistlib develop の 1d5f2aa、未リリース)が公開版に入り、相手側(mistl を含む)が
  それを使うようになるまでは、この回避策を外さない。
