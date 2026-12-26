# tc-protocol

`tik-choco` 配下のアプリ群(tc-note, tc-pdf-viewer, tc-storage, tc-chat, tc-translate,
tc-mistllm, tc-vrm-viewer, tc-home, tc-news, tc-lingo)が暗黙に共有している「同一オリジンでのデータ共有」
契約を明文化するための仕様リポジトリです。

## 目的

これらのアプリは同一ドメインのサブパス(例 `tik-choco.github.io/<app>/`)で配信され、
ブラウザの `localStorage` と `mistlib` の OPFS バックエンド(コンテンツアドレス型ストア、
`storage_add` / `storage_get`)をオリジン単位で共有します。アプリ間連携は主に
「相手アプリの localStorage キーとスキーマを直接読む」方式で実現されています
(例: tc-note が tc-pdf-viewer の `mist_ocr_markdown_index` を読む)。

この暗黙の契約はコードを読まないと分からず、キー名の衝突やスキーマ変更による破壊が
起きやすいため、本リポジトリでキー一覧・スキーマ・命名規約・進化ルールを記録します。

## 共有モデル

- **localStorage**: オリジン単位で共有される同期ストレージ。各アプリは自分のキーに加え、
  他アプリのキーを直接 `getItem`/`setItem` することがある。
- **OPFS (mistlib 経由)**: `mistlib` の `storage_add`/`storage_get` はコンテンツアドレス
  (CID)型のバイトストアで、内部的に OPFS を使う。同一オリジンであれば mistlib を使う
  どのアプリからも同じ CID で同じデータを読み書きできる。
- **開発環境の注意**: dev サーバーは通常アプリごとに別ポート(`localhost:5173` など)で
  動くため、**別オリジン扱いとなり localStorage/OPFS は共有されない**。クロスアプリ連携の
  動作確認は、本番同様に同一オリジンの単一サブパス配信(または同一ポートでのビルド済み
  静的ホスティング)で行うこと。

## 原則: ランタイム依存禁止

このリポジトリは **npm パッケージとして各アプリから import されることを意図していません**。
以前 `file:` 依存の `tc-interop` パッケージを作って運用しようとしたが、モノレポでない
複数リポジトリ構成では `file:` 依存がビルド・デプロイ時に壊れやすく、廃止した経緯があります。

tc-protocol はあくまで**仕様ドキュメントと参照用の型定義**のみを提供します。各アプリは
必要なキー・スキーマをこのドキュメントを見ながら自分のコード内に直接実装してください
(`types/` の `.d.ts` はコピー&参照用であり、依存関係としては import しません)。

## バージョニング方針

- キー単位でスキーマを破壊的に変更する場合は、**新しいキー名を使う**か、値に
  `version` フィールドを追加してアプリ側で分岐する。
- 既存キーの値の意味を変えずにフィールドを追加する場合(後方互換)は同じキーのままでよい。
- 詳細は [docs/conventions.md](docs/conventions.md) を参照。

## ドキュメント構成

- [docs/keys/](docs/keys/) : アプリごとの localStorage キーカタログ
- [docs/conventions.md](docs/conventions.md) : 命名規約・スキーマ進化ルール・新しい通信・保存形式の暗号方式と版・クロスアプリ読み取りの原則
- [docs/did-identity.md](docs/did-identity.md) : tc-storage/tc-chat/tc-vrm-viewer が共有する DID identity の統一仕様
- [docs/mistllm-wire.md](docs/mistllm-wire.md) : tc-mistllm の P2P ワイヤプロトコル(mistlib ルーム上の JSON メッセージ)仕様
- [docs/escrow-changed.md](docs/escrow-changed.md) : 分散保管庫(tc-escrow v1)の変更を端末へすぐ知らせるメッセージの仕様
- [docs/SHARED_BUS.md](docs/SHARED_BUS.md) : ファミリー各アプリが使う汎用共有バス
  (CIDポインタ + BroadcastChannel通知)`sharedBus` の仕様
- [docs/app-manifest.md](docs/app-manifest.md) : 各アプリが自己申告する起動状況/参加トピック
  マニフェスト `appManifest` の仕様
- [docs/llm-config.md](docs/llm-config.md) : LLM/TTS/STT の接続設定を共有する `llmConfig`
  (`tc-shared-llm-config-v1`)の仕様
- [docs/mist-signaling.md](docs/mist-signaling.md) : mistlib `MistNode` 構築に必須の Nostr
  シグナリング名前空間(`inviteSalt`/`inviteCode`)を全アプリで固定する `mistSignaling` の仕様
- [docs/vrm-model-library.md](docs/vrm-model-library.md) : tc-vrm-viewer/tc-town/tc-travel が
  共有する VRMモデルライブラリ(IndexedDB `tc-vrm-viewer`/`models`)の仕様
- [docs/signed-envelope-v2.md](docs/signed-envelope-v2.md) : mistseed / mistl 共通の正規 JSON・署名付き record / peer エンベロープ仕様
- [docs/user-profile-v2.md](docs/user-profile-v2.md) : `tc:profile` (本人プロフィール) / `tc:avatar` (ルーム内 VRM アバター) の仕様
- [docs/stage-link-v1.md](docs/stage-link-v1.md) : 同じマシン上の進行役(tc-presenter 等)と
  舞台(tc-streaming 等)が字幕・アバターの発話・言い終わりを受け渡す loopback HTTP 契約 Stage Link v1
  (`tc-stage-link/1`。旧 local-narration.md と tc-streaming の stage-link.md 草案を統合)
- [docs/avatar-link-v1.md](docs/avatar-link-v1.md) : アバターホストと brain が mistlib ルームで
  発話・感情・口の動きを受け渡す Avatar Link v1(`tc-avatar-link/1`。tc-streaming から移管)
- [docs/vrm-avatar-v1.md](docs/vrm-avatar-v1.md) : TCAV 暗号化 VRM と後継の共有ライブラリ(IndexedDB `tc-vrm-library`)の仕様
- [../plans/auth/](../plans/auth/README.md) : 認証済みセッション(**確定**)と、Grant・状態記録(**草案**。方針と細部は承認済み)
- [test-vectors/](test-vectors/README.md) : TypeScript / Rust 共通の再現可能な JSON テストベクターと生成方法
- [reference/](reference/) : sharedBus/appManifest/llmConfig/mistSignaling の正本(参照実装)。
  `scripts/sync-vendored.mjs` が各アプリへ配布する
- [types/](types/) : 各アプリの値スキーマの TypeScript 型定義(参照用)
