# tc-linkai の localStorage キー

mistlib 使用: あり。tc-vrm-viewer 参照実装と同じ共有 DID identity 方式を使い、
identity レコードを mistlib の OPFS ストレージ(CID)に保存し、localStorage に共有CID
ポインタと自アプリのローカルミラーを持つ(`tc-linkai/src/profile/didIdentity.ts`,
`tc-linkai/src/profile/sharedStorage.ts`)。実 mistlib transport 使用時のみ共有ストレージへ
接続し、オフライン/ローカルテスト transport では localStorage のみで解決する。

identity に関係するキーのみのカタログ。他のアプリローカルキーは対象外。

| キー | スキーマ | 書き手 | 読み手 | 出典 |
|---|---|---|---|---|
| `tc-shared-did-identity-cid-v1` | `string`(mistlib storage 上の identity レコードの **CID**) | tc-storage, tc-chat, tc-vrm-viewer, tc-news, tc-vrsns2, **tc-linkai**(共有ストアが解決できない場合に保存) | tc-storage, tc-chat, tc-vrm-viewer, tc-news, tc-vrsns2, **tc-linkai** | tc-linkai/src/profile/didIdentity.ts(`sharedIdentityCidKey`)。詳細は [../did-identity.md](../did-identity.md) |
| `tc-linkai-did-identity-v1` | `DidIdentity` のJSONローカルミラー(`did`, `method: 'did:key'`, `keyType: 'Ed25519'`, `publicKeyMultibase`, `privateKeyPkcs8`, `createdAt`) | tc-linkai | tc-linkai | tc-linkai/src/profile/didIdentity.ts(`localMirrorKey`)。秘密鍵は PKCS#8 バイト列の base64、`createdAt` は ISO日時文字列 |
| `tc-linkai:party-resume:<room>` | `{ id: string; at: number }` のJSON。`id` はパーティID、`at` は保存時の `Date.now()`(ミリ秒)。10分間有効 | tc-linkai | tc-linkai | tc-linkai/src/play/PlayRuntime.ts(`readPartyResume`/`persistPartyResume`)、src/net/party/PartyManager.ts(`PARTY_AWAY_MS = 600_000`)。ルームごとの再参加同意ヒント |
| `tc-linkai:friends-v1` | `Friend[]` のJSON(上限200件)。各要素は `{ uid: string; name: string; color: string; portrait?: string; since: number; did?: string }`。`did` は検証済みDID(旧uidのみのエントリでは省略) | tc-linkai | tc-linkai | tc-linkai/src/profile/friends.ts(`FRIENDS_KEY`/`FRIEND_LIMIT`/`Friend`/`loadFriends`/`saveFriends`) |

## 設計メモ(ソースコードのコメントより)

- `tc-shared-did-identity-cid-v1` はアプリ名プレフィックスを付けない共有キー。
  tc-linkai は6番目の参加者であり、共有ストアを正としてローカルミラーを更新する。
  tc-storage のみローカル優先となる非対称ポリシーの詳細は
  [../did-identity.md](../did-identity.md) を参照。
- 共有ストアから解決できなければ、自アプリのミラー→`tc-storage-did-identity-v1` →
  `tc-chat-did-identity-v1` → `tc-vrm-viewer-did-identity-v1` → `tc-news-did-identity-v1` →
  `tc-vrsns2-did-identity-v1` の順にマイグレーションを試み、それも無ければ新規生成する
  (`legacyLocalStorageKeys`)。他アプリの旧キーは読み取りのみ。
- バックエンドは `storage_add('tc-shared', bytes)` / `storage_get(cid)` を使う。
  起動時の解決は `src/play/PlayRuntime.ts` の `resolvePeerDid` からバックグラウンドで
  行うベストエフォート処理であり、起動完了を待たせない。
- Ed25519/did:key の暗号処理と `cryptoEncoding.ts` は tc-vrm-viewer 参照実装から
  コピーしたもの。参照実装の暗号処理の正本は tc-storage。

## 特記事項

- P2Pピアは `profile` チャンネルの `did` / `didSig` で DID 所有証明を送る。
  ペイロード・エンコード・検証ルールは [../did-identity.md](../did-identity.md) の「用途」
  を参照。署名検証に成功した DID のみ `RemotePlayer.did` として信頼する。
- `party-resume` の読み取りは、`id` が空でない128文字以下の文字列、`at` が正の
  安全な整数かつ未来でなく、`at + PARTY_AWAY_MS > Date.now()` の場合にのみ有効。
  不正・期限切れの値は削除する。パーティ状態があれば保存し、状態が無ければ削除する。
  これは再参加の同意ヒントであり、リーダーが新しい peer id を再参加させるには、
  10分以内に戻ったメンバーの検証済み DID が以前のメンバーと一致する必要がある。
- フレンドは検証済み DID で照合し、旧 uid のみのエントリは初めて検証済み DID を
  確認した時点でその DID に紐付ける。`did` 未設定の旧エントリも残せる形状。
- 共有 DID の収束は同一オリジンに限る。別ブラウザ・別端末では別 DID になる。
  オリジンを越える同一ユーザーの識別は [../did-delegation.md](../did-delegation.md) の責務。
