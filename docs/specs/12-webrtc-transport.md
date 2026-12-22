# 仕様書 12: WebRTC トランスポート（DataChannel による WebSocket・REST の代替経路）

## 1. 概要と目的

仕様 03 の単一多重化 WebSocket と、仕様 01〜10 の REST API を、WebRTC の DataChannel でも運べるようにする。自宅（Tesroid サーバー）と車載ブラウザは、仕様 11 のシグナリング Worker で待ち合わせ、直結できなければ Cloudflare Realtime TURN を経由する。目的は、外部公開経路を CDN（Tunnel の Public Hostname）から外すこと。仕様 03 のフレーム形式・状態機械・輻輳制御は変更しない。既定の経路は WebSocket のまま。

---

## 2. 機能要件（入力・処理・出力・状態遷移）

### 2.1 経路の有効化（サーバー）

- 入力: 環境変数 `SIGNAL_URL`（シグナリング Worker の `wss://…/ws`）と `SIGNAL_HOME_SECRET`（仕様 11 の自宅鍵）。
- 両方がそろったときだけ WebRTC 経路を有効にする。片方でも欠ければ無効で、外部へは一切接続しない。
- `SIGNAL_HOME_SECRET` は起動時に読み取ったら `process.env` から削除し、子プロセス（Chrome、FFmpeg）へ引き継がない。

### 2.2 自宅ピア（サーバー）

- 仕様 11 の自宅ピアとしてシグナリング Worker に接続する。切断されたら指数バックオフ（1 秒〜30 秒）で再接続する。接続中は 10 秒ごとに `ping` を送る。
- `welcome` を受けたら `turn-request` を送り、得た `iceServers` を以後の PeerConnection に使う（`turn-unavailable` なら STUN のみ）。
- 車載ピアから `signal` で SDP offer を受けたら、PeerConnection を作って answer を返す。ICE 候補は `signal` で相互に中継する。車載ピアの PeerConnection は同時に 1 つだけとし、新しい offer は古い PeerConnection を閉じてから受理する。

- 状態の変化は構造化ログ `webrtc_lifecycle` に `phase`（`signal_open` / `signal_reconnect` / `peer_state` / `channel_error` / `candidate_rejected`）として記録する。ICE 候補・SDP・IP アドレス・秘密情報は記録しない。

### 2.3 DataChannel の種類

すべて信頼性あり・順序保証（`ordered: true`、再送制限なし）。仕様 03 の WebSocket と同じ配送特性にする。

| ラベル | 作成側 | 役割 |
| :--- | :--- | :--- |
| `tesroid-media:<n>` | 車載ピア | WebSocket 1 本に相当する。`<n>` は接続ごとの連番。開くたびに、サーバーでは新しい `SessionTransportPort` として扱う |
| `tesroid-rpc` | 車載ピア | REST API の要求と応答 |

### 2.4 DataChannel フレーミング

- DataChannel の 1 メッセージは、先頭 1 バイトの種別と本体からなる。
  - `0x00`: 続きがある断片
  - `0x01`: 最後の断片（ここまでを連結した本体が、元の 1 メッセージ）
  - `0x02`: クローズ通知。本体は UTF-8 の JSON `{"code":<数値>,"reason":<文字列>}`
- 断片の本体は最大 16 KiB（`DATACHANNEL_CHUNK_BYTES`）。元のメッセージを断片に分け、受信側で連結して元のバイト列に戻す。
- `tesroid-media` で送るメッセージは、仕様 03 のバイナリフレームそのもの。

### 2.5 WebSocket 相当の振る舞い（`tesroid-media`）

- サーバー: チャネルが開いたら `coordinator.handleWsOpen`、復元したメッセージは `handleWsBinaryMessage`、チャネルが閉じたら `handleWsClose` を呼ぶ。WebSocket 経路と同じ関数を使い、配信ドメインには手を入れない。
- `SessionTransportPort.getBufferedAmount()` は、DataChannel の `bufferedAmount` を返す。仕様 03 §2.3 の高低水位ヒステリシスは、この値でそのまま動く。
- `SessionTransportPort.close(code, reason)` は、クローズ通知（`0x02`）を送ってからチャネルを閉じる。
- クライアント: `WebSocketLike` を実装し、`ReconnectingWsClient` の `createSocket` に渡す。クローズ通知を受けたら、その `code` と `reason` で `onclose` を発火する。クローズ通知なしにチャネルが閉じたら `1006` で発火する。

### 2.6 REST API の運搬（`tesroid-rpc`）

- 要求: UTF-8 の JSON `{"id":<数値>,"method":<文字列>,"path":<文字列>,"headers":{…},"body":<文字列|null>}`。`path` は `/api/` で始まるものだけを受け付ける。
- サーバーは Fastify の `inject` で同じ HTTP ルートを呼び、応答を `{"id":…,"status":<数値>,"headers":{"content-type":…},"body":<文字列>}` で返す。
- 渡すヘッダーは `authorization`、`content-type`、`accept` だけ。それ以外は捨てる。
- `inject` の接続元アドレスは `192.0.2.1`（RFC 5737 の文書用アドレス）に固定する。既定のままだと接続元が `127.0.0.1` になり、ループバックならトークンを求めないルート（仕様 08 §2.1 のメトリクス・テレメトリ）が、車からトークンなしで使えてしまうため。
- クライアント: `FetchLike` を実装し、`FetchRestApiClient` の `fetchImpl` に渡す。応答が 30 秒以内に来なければ、`fetch` と同じく例外で失敗する。

### 2.7 経路の選択（クライアント）

- ページ URL のフラグメントに `signal=<シグナリング URL>` と `pair=<ペアリングトークン>` の両方があるときだけ WebRTC 経路を使う。それ以外は従来どおり WebSocket と HTTP を使う。
- ペアリングトークンは URL フラグメントからだけ読む。`localStorage` / `sessionStorage` には保存しない（AGENTS.md §4-3）。

---

## 3. 非機能要件・制約条件

- 自宅側の WebRTC 実装は node-datachannel（libdatachannel、MPL-2.0）。2 Mbps 送信時の CPU 使用率は 2.6%（同一ホストのループバックで実測。werift は 4.9%）。
- 配信ドメイン（`server/src/domains/*`）と、クライアントの再生エンジン（`client/src/media`）は変更しない。追加は `server/src/interfaces/webrtc/`、`client/src/transport/webrtc/`、`shared/src/signaling/` に限る。
- 映像の再送なし化（部分信頼性）は本仕様の対象外。実車走行の結果を見て別仕様で判断する。
- `SIGNAL_HOME_SECRET` とペアリングトークンは、ログ・応答・テレメトリに出さない（AGENTS.md §4-9）。

## 4. 判明しているエッジケースとエラー時の振る舞い

| エッジケース | 期待振る舞い |
| :--- | :--- |
| 1 フレームが DataChannel のメッセージ上限（Chrome 256 KiB、werift 64 KiB）を超える | §2.4 の断片化で送る |
| 車が回線断から復帰し、新しい offer を送る | 古い PeerConnection を閉じ、その上の `tesroid-media` は `handleWsClose(id, 1006)` で解放してから受理する |
| PeerConnection が `failed` になる | その上の全 `tesroid-media` を `1006` で閉じたものとして扱う。クライアントの `ReconnectingWsClient` の再接続で新しいチャネルが張られる |
| シグナリング Worker に届かない | 自宅ピアは再接続を続ける。WebSocket 経路（LAN・Tunnel）には影響しない |
| `tesroid-rpc` に `/api/` 以外の `path` | `400` を返す |
| `tesroid-rpc` で `x-forwarded-for` などの転送ヘッダーを送る | 捨てる（接続元の判定に使わせない） |

## 5. 受け入れ条件（テスト観点）

- **AC-01 (断片化と復元)**:
  - **Given** 16 KiB を超える任意のバイト列
  - **When** 送信側の断片化と受信側の復元を通す
  - **Then** 復元結果が元のバイト列と一致する。
- **AC-02 (未設定時の無効化)**:
  - **Given** `SIGNAL_URL` または `SIGNAL_HOME_SECRET` が未設定
  - **When** サーバーが起動する
  - **Then** WebRTC 経路は作られず、シグナリング Worker へ接続しない。
- **AC-03 (自宅鍵の環境変数からの除去)**:
  - **Given** 両方の環境変数が設定されている
  - **When** WebRTC 経路の設定を読み取る
  - **Then** `process.env.SIGNAL_HOME_SECRET` が未定義になる。
- **AC-04 (media チャネルのセッション登録)**:
  - **Given** 自宅ピアと車載ピアの PeerConnection が確立している
  - **When** 車載ピアが `tesroid-media:1` を開く
  - **Then** サーバーの coordinator に新しいトランスポートが登録される。
- **AC-05 (media チャネルの双方向転送)**:
  - **Given** 開いた `tesroid-media:1`
  - **When** 双方が 100 KiB のバイナリメッセージを送る
  - **Then** 相手側で同一のバイト列として 1 メッセージずつ受け取る。
- **AC-06 (クローズ通知の送信)**:
  - **Given** 開いた `tesroid-media:1`
  - **When** サーバーがトランスポートを `close(4009, "reason")` で閉じる
  - **Then** 車載ピアが `code=4009`、`reason="reason"` のクローズ通知を受け取り、coordinator には `4009` で切断が伝わる。
- **AC-07 (送信待ち量の反映)**:
  - **Given** 開いた `tesroid-media:1`
  - **When** サーバーがトランスポートの `getBufferedAmount()` を呼ぶ
  - **Then** DataChannel の `bufferedAmount` と同じ値が返る。
- **AC-08 (REST の運搬)**:
  - **Given** 開いた `tesroid-rpc`
  - **When** `GET /api/status` の要求を送る
  - **Then** HTTP で同じルートを呼んだ場合と同じ status と本文が返る。
- **AC-09 (REST の認証ヘッダー透過)**:
  - **Given** 開いた `tesroid-rpc`
  - **When** `Authorization` ヘッダー付きで認証が必要なルートを呼ぶ
  - **Then** HTTP 経路と同じ認可結果になる。
- **AC-10 (`/api/` 以外の拒否)**:
  - **Given** 開いた `tesroid-rpc`
  - **When** `path` が `/` の要求を送る
  - **Then** `400` が返る。
- **AC-13 (REST のループバック扱いの禁止)**:
  - **Given** 開いた `tesroid-rpc`
  - **When** トークンなしで `GET /api/metrics/summary` を呼ぶ
  - **Then** `401` が返る（HTTP でループバックから呼んだ場合と異なり、素通りしない）。
- **AC-11 (経路の選択)**:
  - **Given** URL フラグメントに `signal` と `pair` の片方しかない
  - **When** クライアントが起動する
  - **Then** 従来の WebSocket と HTTP を使う。
- **AC-14 (クローズ通知の WebSocketLike への反映)**:
  - **Given** media チャネル上の `WebSocketLike`
  - **When** `code=4009`、`reason="reason"` のクローズ通知を受け取る
  - **Then** `onclose` が `code=4009`、`reason="reason"` で 1 回だけ発火する。
- **AC-15 (FetchLike の応答変換)**:
  - **Given** rpc チャネル上の `FetchLike`
  - **When** `fetch("/api/status")` に対し、status `200` と JSON 本文の応答が届く
  - **Then** 同じ status と本文を持つ `Response` で解決する。
- **AC-16 (RPC 応答の時間切れ)**:
  - **Given** rpc チャネル上の `FetchLike`
  - **When** 30 秒以内に応答が届かない
  - **Then** 例外で失敗する。
- **AC-12 (LAN 内 PC での同等動作)**:
  - **Given** WebRTC 経路を有効にした Tesroid と、`signal` と `pair` 付きで開いた PC ブラウザ
  - **When** PIN で認証して視聴する
  - **Then** 映像が描画され、タップ操作がリモートのブラウザに届く。

## 6. 要確認事項

- 指示書は、制御を信頼性あり、映像を再送なし（または期限付き）のチャネルに分ける構成を提案している。本仕様は、依頼者の決定（2026-12-22）により、まず全チャネルを信頼性ありにする。仕様 03 の再送前提の設計（`CATCHUP`、無欠落蓄積）を変えずに済むため。再送なし化は、実車走行（Plan 009 Phase 5）の結果を見て判断する。
