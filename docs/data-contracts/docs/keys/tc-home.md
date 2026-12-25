# tc-home の localStorage キー

mistlib 使用: あり(`@tik-choco/mistseed` 経由。`tc-home/src/utils/mist.ts` が
`configureNode({ app: 'tc-home' })` を呼び、ページで1つの共有ノードを使う)。用途は、
サイト一覧と設定の端末間同期(P2Pルーム)と、背景画像の保存(`storage_add`/`storage_get`)。

| キー | スキーマ | 書き手 | 読み手 | 出典 |
|---|---|---|---|---|
| `tc-home-sites` | `Site[]`(`{ id: string; url: string; title: string; hostname: string; addedAt: number }`。配列順がタイルの並び順) | tc-home | tc-home | tc-home/src/hooks/useSites.ts:4 |
| `tc-home-settings` | `Settings`(`{ theme: 'light' \| 'dark' \| 'auto'; backgroundUrl: string; tileStyle: 'standard' \| 'frosted'; accentColor: string }`) | tc-home | tc-home | tc-home/src/hooks/useSettings.ts:10 |
| `tc-home-icon-discovery` | `Record<string, { icon: string \| null; at: number }>`(サイトURL→アイコン探索結果のキャッシュ、TTL付き、上限200件) | tc-home | tc-home | tc-home/src/utils/iconDiscovery.ts:6 |
| `tc-home-onboarding-done` | `"1"`(初回オンボーディング完了フラグ) | tc-home | tc-home | tc-home/src/lib/onboarding.ts:5 |
| `tc-home-onboarding-pending` | `"1"`(初回オンボーディング表示中フラグ。完了時に削除) | tc-home | tc-home | tc-home/src/lib/onboarding.ts:9 |
| `tc-home-device-id`(廃止) | `string`(旧ノードID。下記特記事項参照) | (旧)tc-home | (旧)tc-home | mistseed への移行で削除した tc-home/src/utils/device.ts |

## 特記事項

- **ノードIDは localStorage に置かない**: mistseed の共有ノードが `sessionStorage` の
  `tc-home:node-id`(UUID)に保存する。タブごとに別の値になり、同じタブの再読み込みでは
  同じ値を使う。`sessionStorage` が使えないときはページ内のメモリにだけ持つ。
- **`tc-home-device-id` は廃止**: 自前の `MistNode` を使っていた頃のノードID。移行も削除も
  しないため、以前から使っている端末には古い値が残ることがあるが、読むコードはない。
- `tc-home-sites` と `tc-home-settings` のキーと形式は、mistseed への移行で変わっていない。
- `tc-home-settings` の `backgroundUrl` は、URL のほかに `mist:<CID>`(mistlib storage に
  保存した画像)を取る。`theme` の無い旧形式の `darkMode: boolean` も読み込み時に受け付ける。
- 接続設定(`inviteSalt`/`inviteCode`)は mistseed が持つ値を使い、`mistSignaling.ts` の
  vendor コピーは持たない([../mist-signaling.md](../mist-signaling.md) 参照)。
- キー命名が `tc-home-<name>`(ハイフン区切り、versionサフィックスなし)で、
  tc-storage/tc-translate(`-v1` サフィックスあり)と微妙に異なる。
- 他アプリとの直接のクロスアプリ読み取りは確認されなかった。
