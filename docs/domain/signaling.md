# ドメインモデル: シグナリング（WebRTC 待ち合わせ）

<!-- 本書は DDD モデリング手続の合意記録であり、コードを含まない。要件の正典は docs/specs/11-webrtc-signaling.md、層構造の正典は docs/architecture.md §2 にあり、本書はそれらに優先しない。 -->

## 1. コンテキスト定義とスコープ

- 責任: 自宅ピア（Tesroid サーバー）と車載ピア（車載ブラウザ）を Cloudflare Worker 上で待ち合わせさせ、両者の認証、SDP / ICE 候補の中継、短期 TURN 認証情報の発行と失効を行う。映像・音声・操作データは一切通さない。
- スコープ外:
  - WebRTC 接続そのもの、DataChannel 上の多重化プロトコル（ストリーミング配信コンテキスト、Plan 009 Phase 2〜3）
  - PIN 認証（認証コンテキスト。DataChannel 開通後に従来どおり行う）
  - Worker・シークレット・TURN キーの作成（インストーラ、Plan 009 Phase 4）
- 対応ディレクトリ: `signaling/`（Cloudflare Worker。npm ワークスペース外の独立デプロイ単位）。メッセージ型と検証は `shared/src/signaling/` を唯一の正典とする。

## 2. ユビキタス言語

| 業務用語 | コード上の英語名（正典） | 定義 | 禁止別名 |
| :--- | :--- | :--- | :--- |
| 待ち合わせ部屋 | `SignalingRoom` | 1 Worker に 1 つだけ存在する Durable Object。自宅ピア 1 と車載ピア 1 の席を持つ | `channel`, `lobby` |
| ピアロール | `PeerRole`（`home` / `car`） | 部屋の席の種類。セッションロール（`PRIMARY` 等）とは別概念 | `server`/`client`（ロールとして） |
| ペアリングトークン | `pairingToken` | 車載ピアが提示する長期の共有秘密。ブックマーク URL のフラグメントに置く | `password`, `pin` |
| 自宅鍵 | `homeSecret` | 自宅ピアが HMAC 署名に使う共有秘密 | `apiKey` |
| シグナル | `signal` メッセージ | SDP または ICE 候補を不透明なまま相手席へ転送するメッセージ | `relay`（TURN 中継と混同するため） |
| TURN 認証情報 | `TurnCredential` | Cloudflare Realtime TURN の短期 `username` / `credential` | `turnToken` |

## 3. ドメインイベントとコマンド

| 名称 | 種別 | トリガー元 | 主なペイロード | 対象集約 | 既存 FSM への集約可否 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `PeerAuthenticated` | event | Worker 入口の認証 | `role`, 接続 | `SignalingRoom` | 不可（Tesroid サーバー外の独立集約。部屋専用の単一遷移関数 `transitionRoom` に集約） |
| `PeerLeft` | event | WebSocket close / error | `role`, 接続 | `SignalingRoom` | 同上 |
| `PeerStale` | event | 自動応答 ping の途絶検出 | `role` | `SignalingRoom` | 同上 |
| `SendSignal` | command | 認証済みピア | 不透明な `data` | `SignalingRoom` | 状態を変えない（転送のみ） |
| `RequestTurn` | command | 認証済みピア | なし | `SignalingRoom` | 状態を変えない（発行記録のみ） |

## 4. 集約と不変条件

### 集約: `SignalingRoom`

- 集約ルート: `SignalingRoom` Durable Object（SQLite ストレージ、WebSocket Hibernation API）
- 内部メンバー: 席（`home` / `car`）ごとの接続、発行済み TURN 認証情報の記録
- 不変条件:
  1. 各ロールの席は高々 1 接続。認証済み接続しか席に着けない。
  2. 既存接続が生存している席への同ロール接続は拒否する。既存接続が無応答（自動応答 ping の途絶）と判定された場合に限り、新接続が置き換える。
  3. `signal` は送信者と異なるロールの席にだけ届く。相手不在なら破棄し、送信者へ `peer-absent` を返す。
  4. TURN 認証情報は認証済み接続にだけ発行し、その接続の終了時に失効させる。
- 状態変更経路: 席の占有状態は純粋遷移関数 `transitionRoom(state, event) => { nextState, effects }` へのイベント投入のみで変える（bool フラグで状態を表さない）。

## 5. 値オブジェクトと公開契約

| VO 名 | 属性 | 不変性・等値性の根拠 |
| :--- | :--- | :--- |
| `PeerRole` | `"home" \| "car"` | 列挙値 |
| `HomeAuthProof` | `ts`（Unix 秒）, `mac`（base64url） | 署名対象 `home:<ts>` と許容時刻差で検証。再計算で等値判定 |
| `TurnCredential` | `username`, `credential`, `expiresAt` | Cloudflare 発行値。`username` で一意 |

- 公開契約: `shared/src/signaling/` のメッセージ型・定数（サブプロトコル名、許容時刻差、最大メッセージ長）と純粋検証関数。

## 6. 他のコンテキストとの関係

| 相手コンテキスト | 方向 | 契約 | architecture.md §2.3 対応行 |
| :--- | :--- | :--- | :--- |
| サーバー `interfaces/webrtc`（自宅ピア） | シグナリング ← 自宅ピア | `shared/src/signaling/` のメッセージと `PeerSignal`（仕様 12 §2.2） | `interfaces` 層のアダプタ（ドメイン間 Port ではない） |
| クライアント `transport/webrtc`（車載ピア） | シグナリング ← 車載ピア | 同上 | 同上 |
| Cloudflare Realtime TURN | シグナリング → 外部 API | `generate-ice-servers` / `revoke` HTTP API | 外部 I/O 境界（Port Fake で試験） |

## 7. 未決事項

- なし（Worker 名は環境ごとの設定値。推奨形は仕様書 11 §3）。
