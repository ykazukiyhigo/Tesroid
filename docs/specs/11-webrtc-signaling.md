# 仕様書 11: WebRTC シグナリング Worker（待ち合わせ・認証・TURN 認証情報）

## 1. 概要と目的

外部公開経路を Cloudflare Tunnel（Public Hostname = CDN リバースプロキシ経由で映像を流す構成）から、WebRTC の DataChannel で自宅と車を直接（直結できなければ Cloudflare Realtime TURN 経由で）つなぐ構成へ移すための、待ち合わせ専用 Worker を定義する。Worker は映像を通さない。用語は [`docs/domain/signaling.md`](../domain/signaling.md) に従う。既存の仕様 01（認証）・03（転送）は置き換えず、Plan 009 の後続 Phase で接続する。

---

## 2. 機能要件（入力・処理・出力・状態遷移）

### 2.1 配信物とルーティング

- `GET /` などの静的パスは Workers Static Assets から配信する。`/` は、同じ版の Tesroid クライアント（`client/` のビルド成果物）。`/signal-check/` は、2 ピアの開通確認ページ。静的ページは秘密情報を含まない。
- `/ws` だけを Worker のコードで処理する。`Upgrade: websocket` を伴わない `/ws` は `426` を返す。

### 2.2 認証（Worker 入口で完結し、認証前は待ち合わせ部屋に触れない）

- WebSocket のサブプロトコル（`Sec-WebSocket-Protocol`）で資格を提示する。URL のクエリには資格を載せない（アクセスログへの残留を避けるため）。
  - 1 つ目は常に `tesroid-signal.v1`。成功時、Worker はこれを選択して返す。
  - 車載ピア: 2 つ目に `car.<pairingToken>`。`pairingToken` は Worker シークレット `PAIRING_TOKEN` と定数時間比較する。
  - 自宅ピア: 2 つ目に `home.<ts>.<mac>`。`mac = base64url(HMAC-SHA256(HOME_SECRET, "home:" + ts))`。`|now - ts| <= 60` 秒のみ有効。
- 失敗時はアップグレードせず `401` を返す。理由の詳細は返さない。
- 同一送信元 IP からの `/ws` への接続試行（成否を問わない）が 60 秒間に 20 回を超えたら、資格を検証せず `429` を返す（Workers Rate Limiting バインディング。計数は Cloudflare の拠点ごと）。
- 認証に成功した接続だけを待ち合わせ部屋（単一の Durable Object）へ渡す。

### 2.3 待ち合わせ部屋

- 席は `home` と `car` の 2 つ。状態は純粋遷移関数 `transitionRoom(state, event)` だけで変える。
- 受理時、本人へ `{"type":"welcome","role":<自分>,"peer":"present"|"absent"}` を送る。相手が在席なら相手へ `{"type":"peer","state":"joined"}` を送る。
- 退席（close / error）時、相手へ `{"type":"peer","state":"left"}` を送る。
- 同ロールの席が生存接続で埋まっている場合、新接続は受理直後に close コード `4409` で閉じる。既存接続の自動応答 ping（`ping`→`pong`）が 30 秒以上途絶えている場合は、既存接続を `4410` で閉じて新接続を着席させる。

### 2.4 シグナル中継

- 入力: `{"type":"signal","data":<任意の JSON>}`。
- 処理: `data` を変更せず、相手席へ `{"type":"signal","data":…}` として転送する。送信者へは返さない。
- 相手不在なら破棄し、送信者へ `{"type":"peer-absent"}` を返す。
- 1 メッセージは 64 KiB まで。超過・JSON 不正・未知の `type` は close コード `1008`（超過は `1009`）で閉じる。

### 2.5 TURN 認証情報

- 入力: 認証済み接続からの `{"type":"turn-request"}`。
- 処理: Worker シークレット `TURN_KEY_ID` / `TURN_KEY_API_TOKEN` を使い、Cloudflare Realtime の `POST /v1/turn/keys/{id}/credentials/generate-ice-servers`（`ttl` = 14400 秒）を呼ぶ。発行した `username` を部屋のストレージに接続と結び付けて記録する。
- 出力: `{"type":"turn","iceServers":[…],"expiresAt":<Unix 秒>}`。
- 接続の退席時、その接続に発行した認証情報を `POST …/credentials/{username}/revoke` で失効させ、記録を消す。
- TURN シークレット未設定、または発行 API の失敗時は `{"type":"turn-unavailable"}` を返す（STUN のみで続行できる）。

---

## 3. 非機能要件・制約条件

- Worker は映像・音声・操作データを中継しない（CDN 条項の対象となる配信経路を作らない）。
- 想定負荷: 1 Worker = 1 家庭。Workers Free プランの範囲で運用できること（WebSocket Hibernation API を使い、待機中の課金時間を発生させない）。
- シークレット（`PAIRING_TOKEN`, `HOME_SECRET`, `TURN_KEY_ID`, `TURN_KEY_API_TOKEN`）はログ・応答・静的ページに出さない（AGENTS.md §4-9）。
- デプロイは Cloudflare CLI `cf`（`cloudflare.config.ts`）で行う。
- Worker 名は `.env` の `TESROID_WORKER_NAME` から読み、`cloudflare.config.ts` はそれを参照する。初回に決めて固定する（改名は新しい Worker の作成になり、URL が変わる）。推奨形は `tesroid-<英小文字と数字のランダム 6 文字>`。DNS ラベル規則（63 文字以内、英小文字・数字・ハイフン、先頭と末尾にハイフン不可）に合わない名前は拒否する。

## 4. 判明しているエッジケースとエラー時の振る舞い

| エッジケース | 期待振る舞い |
| :--- | :--- |
| 半開き TCP で旧接続が残ったまま車が再接続 | 自動応答 ping の途絶 30 秒以上で旧接続を `4410` で閉じ、新接続を着席させる |
| 自宅の時計が大きくずれている | `401`（`ts` の許容差 60 秒を超えるため）。自宅側は NTP 同期を前提とする |
| 両ピアが同時に退席し部屋が休眠 | 状態はストレージから復元し、未失効の TURN 認証情報は次の起動時に失効させる |
| TURN 発行 API が 5xx | `turn-unavailable` を返す。接続は維持する |
| 他人がペアリングトークンを総当たり | 接続試行 20 回 / 60 秒を超えると `429`。トークンは 256 ビット乱数で、総当たりは成立しない |
| 車の回線断で再接続を繰り返す | 正当な再接続は 60 秒に数回程度で、上限 20 回に届かない |

## 5. 受け入れ条件（テスト観点）

- **AC-01 (静的ページの配信)**:
  - **Given** デプロイ済みまたはローカルの Worker
  - **When** 資格なしで `GET /signal-check/` を要求する
  - **Then** `200` で開通確認ページが返り、本文にシークレットの値を含まない。
- **AC-19 (クライアントの配信)**:
  - **Given** デプロイ済みまたはローカルの Worker
  - **When** 資格なしで `GET /` を要求する
  - **Then** `200` で Tesroid クライアントの `index.html`（`#app` を含む）が返り、本文にシークレットの値を含まない。
- **AC-02 (WebSocket 以外の `/ws` 拒否)**:
  - **Given** Worker
  - **When** `Upgrade` ヘッダーなしで `GET /ws` を要求する
  - **Then** `426` が返る。
- **AC-03 (車載ピアのトークン不一致拒否)**:
  - **Given** `PAIRING_TOKEN` が設定された Worker
  - **When** 異なる `car.<token>` で WebSocket 接続を試みる
  - **Then** `401` が返り、アップグレードされない。
- **AC-04 (自宅ピアの署名不正拒否)**:
  - **Given** `HOME_SECRET` が設定された Worker
  - **When** 誤った鍵で作った `home.<ts>.<mac>` で接続を試みる
  - **Then** `401` が返る。
- **AC-05 (自宅ピアの時刻差超過拒否)**:
  - **Given** `HOME_SECRET` が設定された Worker
  - **When** 正しい鍵で 61 秒以上前の `ts` に署名して接続を試みる
  - **Then** `401` が返る。
- **AC-06 (接続試行のレート制限)**:
  - **Given** 同一 IP から 60 秒以内に 20 回 `/ws` への接続を試みた状態
  - **When** 21 回目の接続を試みる
  - **Then** 資格の正否にかかわらず `429` が返る。
- **AC-07 (受理時の welcome)**:
  - **Given** 空の部屋
  - **When** 正しい資格で車載ピアが接続する
  - **Then** サブプロトコル `tesroid-signal.v1` で受理され、`{"type":"welcome","role":"car","peer":"absent"}` を受け取る。
- **AC-08 (相手着席の通知)**:
  - **Given** 車載ピアが在席する部屋
  - **When** 自宅ピアが正しい資格で接続する
  - **Then** 車載ピアが `{"type":"peer","state":"joined"}` を受け取る。
- **AC-09 (シグナルの相手席への転送)**:
  - **Given** 両ピアが在席する部屋
  - **When** 車載ピアが `{"type":"signal","data":X}` を送る
  - **Then** 自宅ピアが同一の `data` を持つ `signal` を受け取り、車載ピアには返らない。
- **AC-10 (相手不在時の peer-absent)**:
  - **Given** 車載ピアだけが在席する部屋
  - **When** 車載ピアが `signal` を送る
  - **Then** 車載ピアが `{"type":"peer-absent"}` を受け取る。
- **AC-11 (生存席への同ロール接続拒否)**:
  - **Given** 生存中の車載ピアが在席する部屋
  - **When** 2 本目の車載ピアが正しい資格で接続する
  - **Then** 2 本目が close コード `4409` で閉じられ、1 本目は在席を続ける。
- **AC-12 (無応答席の置き換え)**:
  - **Given** 自動応答 ping が 30 秒以上途絶えた車載ピアが在席する部屋
  - **When** 新しい車載ピアが正しい資格で接続する
  - **Then** 旧接続が `4410` で閉じられ、新接続が `welcome` を受け取る。
- **AC-13 (相手退席の通知)**:
  - **Given** 両ピアが在席する部屋
  - **When** 自宅ピアが切断する
  - **Then** 車載ピアが `{"type":"peer","state":"left"}` を受け取る。
- **AC-14 (不正メッセージでの切断)**:
  - **Given** 在席中のピア
  - **When** JSON でない文字列または未知の `type` を送る
  - **Then** close コード `1008` で閉じられる。
- **AC-15 (TURN 認証情報の発行)**:
  - **Given** TURN シークレットが設定された Worker と在席中のピア
  - **When** `turn-request` を送る
  - **Then** `username` と `credential` を含む `iceServers` と、14400 秒以内の `expiresAt` を受け取る。
- **AC-16 (退席時の TURN 失効)**:
  - **Given** TURN 認証情報を受け取ったピア
  - **When** そのピアが切断する
  - **Then** その `username` の失効 API が呼ばれる。
- **AC-17 (TURN 発行失敗時の turn-unavailable)**:
  - **Given** TURN の発行 API が失敗を返す状態の Worker（未設定時も同じ経路）
  - **When** 在席中のピアが `turn-request` を送る
  - **Then** `{"type":"turn-unavailable"}` を受け取り、接続は維持される。
- **AC-18 (2 ブラウザ間の DataChannel 開通)**:
  - **Given** Worker と、開通確認ページを開いた 2 つのブラウザ（自宅役・車役）
  - **When** 両者がそれぞれの資格で接続し、`signal` で SDP と ICE 候補を交換する
  - **Then** 両者の間で DataChannel が `open` になり、メッセージが往復する。

## 6. 要確認事項

- 指示書は自宅ピアの認証を「HMAC チャレンジ」としている。本仕様は、Worker 入口で状態を持たずに検証できる時刻付き HMAC（§2.2）とする。チャレンジ往復のために、認証前の接続を部屋に入れずに済むようにするため。
- ペアリングトークンの再発行手順とインストーラでの生成は Plan 009 Phase 4 で定める。
