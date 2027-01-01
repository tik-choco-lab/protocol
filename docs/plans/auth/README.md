# 計画書: 認証済みセッション・Grant・状態記録

Status: [セッション](session.md)は**確定**。[Grant](grant.md)、[状態記録](state.md)、[保管庫コードの配布](vault.md)は**草案**
(方針 D1〜D8、細部 Q2〜Q11、同一アカウントの S1〜S11、データの同期の V1〜V5 は承認済み。
製品の実装でベクタを通し、下の「[まだ決めていないこと](#まだ決めていないこと)」が片付いたら確定する)
Created: 2026-12-24
対象: mistl、mistseed、mistai、mistsign(TypeScript / CLI)

相手が誰で、何をしてよいかを、手元の検証だけで判断するための 3 つの仕様と、その上で本人の端末に保管庫コードを配る仕様。認証サーバー、全体の台帳、
全員の合意は置かない。

| 文書 | 状態 | 決めること | 検証ベクタ |
|---|---|---|---|
| [session.md](session.md) | 確定 | 通信相手の DID を通信路に束縛する | [auth-session-v1.json](../../data-contracts/test-vectors/auth-session-v1.json) |
| [grant.md](grant.md) | 草案 | 用途・資源・期限を限った権限の委譲 | [auth-grant-v1.json](../../data-contracts/test-vectors/auth-grant-v1.json) |
| [state.md](state.md) | 草案 | 端末の一覧、失効、root 鍵の引き継ぎ | [auth-state-v1.json](../../data-contracts/test-vectors/auth-state-v1.json) |
| [vault.md](vault.md) | 草案 | 本人の端末への保管庫コードの配布 | [auth-vault-v1.json](../../data-contracts/test-vectors/auth-vault-v1.json) |

ベクタの形式は [test-vectors/README.md](../../data-contracts/test-vectors/README.md) に書く。mistseed へ写すときは、
mistseed の `scripts/sync-vectors.mjs` の `files` に、上の 4 つと[運び方](#運び方)のファイル名を足す。

## 守る不変条件

> ノード ID(`from`)は宛先・経路・流量制限にだけ使う。許可の根拠は、通信路に束縛した DID か、
> メッセージ自体の署名だけ。

- 認証の情報が無い、古い、読めないときに、「検証なしで許可」へ切り替えない。
- 知らない用途・版・フィールドは拒否する。
- 中継ノード、Nostr relay、保存先は信頼しない。これらが悪意を持っても、できるのは遅延・欠落・観測まで。

## 共通の規則

- **正規 JSON と厳密なパース**は [signed-envelope-v2.md](../../data-contracts/docs/signed-envelope-v2.md) の
  「正規 JSON」の節に従う(ベクタは `canonical-json.json`)。拒否の理由の名前も同じものを使う。
- **DID** は 56 文字の Ed25519 `did:key`。小さい位数の点と、正規でない符号化(y ≥ 2^255 − 19)の公開鍵は拒否する。
  署名の検証より前に調べる。
- **base64url** は padding なしの正規形(復号して再び符号化すると同じ文字列)だけを受け入れる。
- **時刻**は Unix epoch のミリ秒(非負の安全な整数)。
- **ID**(セッションの `sid`、Grant の `id`)は 16 byte の乱数を小文字の hex 32 桁で書いたもの。
- **フィールドの集合は完全一致**。Envelope v2 は未知のフィールドを無視してよいが、ここでは拒否する。
  理解できない制限を無視すると、発行者の意図より広い権限を認めてしまうため。
- **署名の接頭辞**は種類ごとに分ける。`mist-grant/v1\n`、`mist-state/v1\n`、`mistl/peer-session/v1/binding|…`。
  MCP の値(`mist-mcp/…`)と Envelope v2 の値(`tc-signed-envelope/v2\n`)は使わない。

`accepted: false` の `reason` は試験用の名前で、相手に返すエラーではない。相手には、どの検査で落ちたかを知らせない。

## 3 つをつなぐ流れ

1. 用途ごとにセッションを張り、相手の DID(`holder`)を得る。
2. 相手は、必要なら Grant と状態記録を `capability` のセッションで提示する。
3. 受け手は Grant を検証し、`person`(行為の主体)と `authority`(許可した人)を得る。
4. 失効と状態記録を確かめ、手元の規則(deny → allow → Grant)で決める。

| 判断 | 規則 |
|---|---|
| `peer.person` | 有効な Grant があればその `person`、無ければ `holder`。セッションが無ければ未定義。旧形式の委譲は見ない |
| 端末間同期(`sync`) | 自分と相手の `person` が同じときだけ行う([端末間同期](grant.md#端末間同期))。`peer.can` は使わない |
| `peer.can(用途, 操作, 資源)` | セッションの用途が同じで、次のどちらかのときだけ真。ほかはすべて偽。(1) 手元の allow 規則が、`person` にその操作と資源を認めている。(2) `guest` を含む Grant が、同じ操作と資源について[検証](grant.md#検証)を通る |
| deny | `holder`、`person`、Grant の鎖に出てくる DID のどれに当たっても効く |

`peer.can(用途)` と短く書けるのは、操作が 1 つで資源を分けない用途(`ai` など)だけ。操作か資源を省いた呼び出しは、
`escrow` や `tunnel` では偽を返す。呼び出しのたびに判断し、結果を覚えておかない。

一度セッションで認証できた相手の DID は記憶し、以後はその相手を名乗る未認証の接続を本人と認めない(旧版への引き下げを防ぐ)。

位置同期などの高頻度の配信は、1 通ごとに署名しない。直接の相手とはセッションで守る。中継されたものは「未認証」と示し、
権限の判断に使わない。

## 承認済みの方針

2026-12-24 にオーナーが承認した。

| ID | 方針 | 仕様での扱い |
|---|---|---|
| D1 | 認証は先に mistl / mistai のセッション層に置き、後で mistlib の接続認証を足す | [session.md](session.md) 全体の前提 |
| D2 | did:key を続ける | 3 文書の DID の形式 |
| D3 | 許可リストを使う機能は、旧版との互換を切る。open モードはそのまま動かす | [旧版の相手](#旧版の相手) |
| D4 | authz の既定は open のまま。tunnel と stdio は認証済みセッションを必須にする | 同上 |
| D5 | 仕様は公開を続け、弱点の詳細だけは修正版を出してから公開する(2026-12-25 に見直して承認) | 仕様の文書とベクタは、修正版を待たずに公開する。弱点の詳細(未修正の問題の内容や突き方)は、修正版を出すまで載せない。出した後に公開するときは、その都度許可を得る |
| D6 | 委譲の期限は既定 7〜14 日で自動更新 | 上限 14 日、重い用途は 24 時間。既定は用途ごと(S4。[用途](grant.md#用途)) |
| D7 | DelegationV1、mistl-cap-v1、MCP ticket を Grant に統合する | [grant.md](grant.md) 全体の前提。MCP ticket の統合は MCP の次の版で行う |
| D8 | 失効は root が署名する状態記録を gossip で配る。全体の合意は使わない | [state.md](state.md) 全体の前提 |

### 旧版の相手

セッションを張れない相手は**未認証**とする。旧版と名乗ることも、それ自体が自己申告なので、特別に扱わない。

| 場面 | 未認証の相手 |
|---|---|
| tunnel と stdio | open モードでも拒否する |
| 許可リスト、allow 規則、Grant、相手ごとの上限を使う機能 | 拒否する |
| open モードのほかの機能 | 使える。ただし、その用途で[セッションを使うと記憶した相手](session.md#確立後の扱い)を名乗る平文は捨てる |
| 使用量 | 未認証の枠に付け、認証済みの DID の枠には付けない |
| deny 規則 | 名乗ったノード ID に当たれば拒否する |

互換のための設定や、旧方式に戻す処理は作らない。

### 細部

草案で確かめていた点も、同じ日にオーナーが承認した。番号は草案の質問番号(Q1 は方針の承認、Q12 は公開の順番で、D1〜D8 に含む)。

| # | 論点 | 決定 | 仕様 |
|---|---|---|---|
| Q2 | 旧形式の委譲(DelegationV1) | 移行期間を置かず、Grant に切り替える版から受け入れない。互換の設定も作らない。例外は、過去のファイル署名の確認と、共有カタログに切り替え前からある記録の読み取りの 2 つだけ。後者は、アプリに同梱する固定の一覧に載っている記録に限る(日時では判定しない)。旧委譲での新しい書き込みと権限の付与は拒否する | [DelegationV1 との関係](grant.md#delegationv1-との関係)、[共有カタログの、切り替え前の記録](grant.md#共有カタログの切り替え前の記録) |
| Q3 | Grant の期限の上限 | `tunnel` と `agreement` は 24 時間、ほかは 14 日 | [用途](grant.md#用途) |
| Q4 | `mistl-cap-v1` の最長 366 日 | 14 日に縮める。長く許可する相手は allow 規則に載せる | [mistl-cap-v1 との関係](grant.md#mistl-cap-v1mcp-ticket-との関係) |
| Q5 | `rel` と `act` | 必須 | [形式](grant.md#形式) |
| Q6 | 状態記録を取得できないとき | `tunnel` と `agreement` は拒否。ほかは Grant の期限まで許可 | [取得できないとき](grant.md#状態記録を取得できないとき) |
| Q7 | 重い用途に使う状態記録の新しさ | 24 時間以内。mistl が 6 時間ごとに番号を進めて署名し直す | 同上、[上限](state.md#上限) |
| Q8 | 端末の一覧 | 記録を受け取った人に見せる。端末名は入れない。台数と DID の対応は見え、広まると取り消せないので、発行の前に画面で知らせる | [形式](state.md#形式) |
| Q9 | 次の root 鍵 | **S2 に置き換えた**(前は「任意。作っていない人には警告を出す」) | [root 鍵の引き継ぎ](state.md#root-鍵の引き継ぎ) |
| Q10 | root の引き継ぎ後の、相手側の許可 | 自動で移さず、利用者が確かめる | 同上 |
| Q11 | 再委譲を禁じる印 | v1 では足さない。受け手が中継すれば同じことができ、印では防げない | [親より広くない](grant.md#親より広くない) |
| Q13 | セッションの通信形式 | mistl の実装のまま確定する | [session.md](session.md) |
| Q14 | セッションの用途 | `chat` と `profile` を足す | [用途](session.md#用途) |

Q2 の共有カタログの例外は、上の承認より後の 2026-12-31 に足した草案の規則で、まだ確定していない。

### 同一アカウント

同じ人の複数の端末を結ぶ方針。2026-12-25 にオーナーが承認した。迷ったら、危険の大きさで手間を変える。`chat` と `profile` は
止めずに続け、`tunnel`、`agreement`、鍵の引き継ぎは確認を求める。使いやすさのために検証は省かない。

| # | 論点 | 決定 | 仕様 |
|---|---|---|---|
| S1 | 誰を root にするか | mistl。1 人に 1 つ。ブラウザと 2 台目以降の mistl は端末 | [配り方](state.md#配り方) |
| S2 | 予備の root 鍵 | 最初に端末をつなぐときに作り、保管の確認まで済ませる。後回しもできるが、作るまで表示を出し続ける。Q9 を置き換える | [予備鍵の作り方](state.md#予備鍵の作り方) |
| S3 | root 鍵の保管 | OS の鍵保管で自動的に守る。使えない環境ではパスフレーズを選べる | mistl の実装で扱う |
| S4 | Grant の既定の期間 | `chat` と `profile` は 14 日、`ai`、`escrow`、`file-sign` は 7 日、`tunnel` と `agreement` は 24 時間。上限は変えない | [用途](grant.md#用途) |
| S5 | 本人の判定 | mistseed に集約し、アプリは `person` と `can` だけを使う | [3 つをつなぐ流れ](#3-つをつなぐ流れ) |
| S6 | ブラウザを root にする機能 | 後回し | [配り方](state.md#配り方) |
| S7 | 使いやすさと安全の両立 | 上の基準で決める | [状態の表示](grant.md#状態の表示) |
| S8 | 期限切れの端末の自動復帰 | `chat`、`profile`、`escrow` だけ、30 日以内、失効していない本人の端末に限る。`escrow` は同じ日に後から加えた | [更新と復帰](grant.md#更新と復帰) |
| S9 | 期限切れの `tunnel` の再開 | 30 日以内なら、本人の確認 1 回で戻す。先に root の mistl での承認、次にパスキー | 同上 |
| S10 | 外出先からの解除 | S9 と同じパスキーで行う | [まだ決めていないこと](#まだ決めていないこと) |
| S11 | 他人が管理する機械 | root を置かない。接続先として使い、相手の allow 規則には、端末ではなく利用者の root の DID を載せる | [3 つをつなぐ流れ](#3-つをつなぐ流れ) |

### データの同期

本人のどの端末でも同じデータを出す方針。2026-12-25 にオーナーが承認した。最初の対象は tc-storage、tc-books、tc-note、tc-chat。

| # | 論点 | 決定 | 仕様 |
|---|---|---|---|
| V1 | 複数の端末のデータ | ペアリングすれば自動で同じデータを出す。mistseed が mistvault を包む | [vault.md](vault.md) |
| V2 | バックアップの画面 | なくす。困る状況だけ小さく示す。「データが無い」と「確認できていない」を区別する | [前の保管庫から移す](vault.md#前の保管庫から移す) |
| V3 | 誤った削除への備え | 「元に戻す」と 30 日のゴミ箱を共通で用意する。できるまで、書き出しやバックアップの画面を消さない | mistseed の実装で扱う |
| V4 | 保存の形式 | 今の tc-escrow v1 のまま進める。[共有保管庫の v2](../mistvault-shared-auth-v2.md) は後にする | [vault.md](vault.md) の前提 |
| V5 | 最初の対象 | 上の 4 つ | 各アプリの実装で扱う |

### 端末間同期と旧形式の契約

2026-12-25 に、[D5](#承認済みの方針) に沿って、端末間同期と旧形式の契約の表示規則を仕様に掲載することが承認された。

| 論点 | 決定 | 仕様 |
|---|---|---|
| 旧形式の委譲で本人を確かめていた、端末間の直接の同期 | 用途 `sync` を足す。本人の端末どうしだけで、ブラウザにも既定で渡す。自動復帰は、S8 で承認した 3 つの用途に足さない | [端末間同期](grant.md#端末間同期)、[セッションの用途](session.md#用途) |
| 旧形式の委譲で承諾した契約 | 成立とは示さず、本文は残して見せる | [旧形式の契約の表示](grant.md#旧形式の契約の表示) |

この仕様に合わせるときの、各リポジトリの作業。

| リポジトリ | 作業 |
|---|---|
| mistl | Grant とセッションの用途、ペアリングで渡す用途に `sync` を足す |
| mistseed、mistai | Grant とセッションの用途に `sync` を足す。mistseed は、両者の `person` を比べる判定をアプリに出す |
| mistsign、tc-sign | 用途の表に `sync` を足す |
| tc-lingo | 端末間の自動同期に `sync` を使う。mistl、mistseed、mistai の対応の後に行う |
| tc-guild | [旧形式の契約の表示](grant.md#旧形式の契約の表示)に合わせる。Grant 対応の mistsign に上げる前か同時に行う |

### 運び方

T15 と T23 で決めるとしていた形式は mistseed の、再開の依頼は mistl の実装を元に決めた。実装の間で同じ byte 列を扱えるよう、ベクタを置く。

| 形式 | 仕様 | 検証ベクタ |
|---|---|---|
| ペアリング v2 | [did-delegation.md](../../data-contracts/docs/did-delegation.md#メッセージv2) | [auth-pairing-v2.json](../../data-contracts/test-vectors/auth-pairing-v2.json) |
| Envelope v2 の `grant` | [signed-envelope-v2.md](../../data-contracts/docs/signed-envelope-v2.md#grant) | [signed-envelope-v2.json](../../data-contracts/test-vectors/signed-envelope-v2.json) |
| `capability` のメッセージ | [state.md](state.md#capability-のメッセージ) | [auth-message-v1.json](../../data-contracts/test-vectors/auth-message-v1.json) |
| `tunnel` の再開の依頼 | [grant.md](grant.md#再開の依頼) | 同上 |
| 合意書の `stateDigest` と `states` | [grant.md](grant.md#合意書に添える状態記録) | [auth-state-v1.json](../../data-contracts/test-vectors/auth-state-v1.json) の `signing` (状態記録の digest のみ) |

### まだ決めていないこと

次は実装の作業で決め、決めたらこの文書とベクタに書く。

| 論点 | 決める作業 |
|---|---|
| 端末を外した後の、項目ごとの部屋の扱い。本人の確認後に作り直す案を[草案](vault.md#項目ごとの部屋を作り直す)に書いた。同時に始めたときの決め方と、共有相手が移ったことを伝える形式が残る | T35〜T36 |
| パスキーの確認ページのドメイン(オーナーが決める)と、確認の内容の形式 | T31 の段階 2 |
| 二重署名 v2 と時刻証明の前提(`mist-keys`、`did:mist`(仮称)、Grant v2)。採用した制約と未決の理由は[前提の記録](pqc-signature-prerequisites.md)に書く | 署名の形式と識別子の決定 |

DelegationV1 以外の旧形式(wireSign v1 など)の読み取りをいつ終えるかも決まっていない。Q2 はそこに広げない。

## 試作

仕様とベクタに食い違いが無いことを確かめるためのもの。製品には使わない。生成スクリプトとは別に、仕様から書いた。

| 言語 | 場所 | 対象 | 実行 |
|---|---|---|---|
| TypeScript | [prototypes/auth/ts](../../../prototypes/auth/ts) | 認証の 6 ファイルと `signed-envelope-v2.json`、`canonical-json.json` | `node prototypes/auth/ts/run.ts` |
| Rust | [prototypes/auth/rust](../../../prototypes/auth/rust) | 同上(Noise は `snow`) | `cargo test --locked --manifest-path prototypes/auth/rust/Cargo.toml` |
| Go | [internal/authdraft](../../../internal/authdraft) | Grant と状態記録(mistsign に関わる部分) | `go test ./internal/authdraft` |

TypeScript は、型の除去が有効な Node.js 22.18 以降で動く(配布元によっては無効になっている。その場合は公式のビルドを使う)。

セッションを Go で試さないのは、mistsign が通信路を持たず、オフラインの検証だけを行うため。
