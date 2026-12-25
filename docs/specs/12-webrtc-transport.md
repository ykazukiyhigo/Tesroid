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

- 状態の変化は構造化ログ `webrtc_lifecycle` に `phase`（`signal_open` / `signal_reconnect` / `peer_state` / `channel_error` / `candidate_rejected` / `peer_route` / `peer_stats`）として記録する。ICE 候補・SDP・IP アドレス・秘密情報は記録しない。
- 実車での検証のため、経路と回線の状態を自宅側で記録する（仕様 03 §2.6 の RTT はライブ再生で映像キューが空のときしか測らず、先読みバッファを使う設定ではほぼ 0 になるため、それとは別に取る）。
  - PeerConnection が `connected` になったら、選ばれた候補の種類から `peer_route` を記録する。`route` は自宅側か車側のどちらかが `relay` なら `TURN`、そうでなければ `P2P`。あわせて `local` と `remote` に候補の種類（`host` / `srflx` / `prflx` / `relay`）だけを残す。
  - `connected` の間は 30 秒ごとに `peer_stats` を記録する。`rttMs`（WebRTC の往復時間。取れなければ省く）、`sentKbps` と `receivedKbps`（直前の記録からの送受信量の平均）。PeerConnection を閉じたら止める。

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

- 次のどちらかのときだけ WebRTC 経路を使う。それ以外は従来どおり WebSocket と HTTP を使う。
  - ページ URL のフラグメントに `pair=<ペアリングトークン>` がある（トークンで認証する）
  - ページに `<meta name="tesroid-remote" content="same-origin">` がある。シグナリング Worker が配るクライアントにだけ、Worker がこの印を入れる。サブプロトコル `tesroid-signal.v1` だけで接続し、端末登録 Cookie で認証する（仕様 11 §2.6）
- シグナリング URL は、フラグメントの `signal=<URL>` があればそれ、なければページと同じオリジンの `/ws`（`https` なら `wss`）。車載ブラウザは、シグナリング Worker が配る画面（仕様 11 §2.1）を `https://<Worker>/#pair=<トークン>` で開く。
- フラグメントに `relay=1` があれば、`iceTransportPolicy: "relay"` で TURN 中継だけを使う（検証用）。このとき、相手から届いたプライベート IP（IPv4 の 10/8・172.16/12・192.168/16・169.254/16、IPv6 の fc00::/7・fe80::/10）の候補は使わない。Cloudflare TURN はプライベート IP への中継を拒否するため、その候補だけが先に届くと、Chrome はほかの候補がそろう前に ICE を失敗と判定する。
- ペアリングトークンは URL フラグメントからだけ読む。`localStorage` / `sessionStorage` には保存しない（AGENTS.md §4-3）。

### 2.8 回線断からの復帰（クライアント）

- 次のどれかで、PeerConnection を作り直して offer を送り直す（自宅ピアが在席しているとき）。
  - `connectionState` が `failed` になる
  - `connectionState` が `disconnected` のまま 5 秒続く
  - シグナリングの接続が切れて、再接続後に自宅ピアの在席が確認できる
- 作り直す前に、古い PeerConnection 上の `tesroid-media` をすべて閉じる。`ReconnectingWsClient` は、WebSocket の回線断と同じく再接続し、仕様 02 §2.2 のセッション継続と仕様 03 の追っかけ再生で視聴を続ける。WebRTC 経路のための特別な分岐は持たない。
- シグナリングの再接続は 1 秒から始めて倍にし、最大 10 秒とする。ブラウザの `online` イベントでは待たずにすぐ再接続する。
- PeerConnection を作り直すとき、`tesroid-rpc` の要求は次のように扱う。
  - まだ送っていない要求: 新しい接続で送る
  - 送信済みで応答待ちの `GET`: 新しい接続で送り直す（何度送っても結果が変わらないため）
  - 送信済みで応答待ちのそれ以外（`POST` など）: 失敗として返す（二重に処理されるおそれがあるため）

### 2.9 経路の表示（クライアント）

- DataChannel が開いたあと、および PeerConnection の状態が変わるたびに、`getStats()` で選択中の候補ペアを調べる。自分側の候補が `relay` なら `TURN`、それ以外なら `P2P` とする。
- 経路は、HUD の信号表示に小さく出す。WebSocket 経路では何も出さない。

---

### 2.10 記憶済み端末の PIN 省略

- 仕様 01 §2.1 の PIN 認証に、シグナリング Worker で登録した車載端末だけが使う経路を足す。PIN 省略には、Worker の登録 Cookie（仕様 11 §2.6）と、自宅が発行した記憶トークンの両方が要る。
- 自宅ピアは、仕様 11 §2.8 の `car-device` で受け取った端末情報を覚える。`peer left` と `device-revoked` で忘れる。その後に開いた `tesroid-media` の接続は、開いた時点の端末情報を持つ。
- **発行（サーバー）**: `pinless` が真の端末情報を持つ接続で、プライマリの PIN 認証（`PRIMARY_PIN`）に成功したら、32 バイト乱数（64 桁の 16 進）の記憶トークンを発行し、`AUTH_OK` の `deviceToken` で返す。
  - 永続ボリュームの `trusted-devices.json` に、端末 ID ごとに 1 件、トークンの SHA-256 だけを保存する。同じ端末に再発行したら置き換える。
- **認証（サーバー）**: 認証フレーム `DEVICE:` を受けたら、次をすべて満たすときだけプライマリの PIN 認証の成功と同じに扱う。
  - セットアップが完了している
  - 接続の端末情報が `pinless` 真で、`trust` が保存済みのトークンと一致する（比較は定数時間）
  - 満たさなければ `AUTH_FAILED { reason: "DEVICE_NOT_TRUSTED", remainingAttempts: null }` を返す。PIN の連続失敗回数は増やさない。
- **失効（サーバー）**: PIN の変更（仕様 01 §2.1）と保存データの完全リセット（仕様 01 §2.4）で全件を消す。`device-revoked` を受けたら、その端末の 1 件を消す。
- **クライアント**: 次は、Worker 配信の印（§2.7）があるときだけ行う。
  - `AUTH_OK` に `deviceToken` があれば、同じオリジンの `POST /pair/api/trust` へ送り、Cookie にしてもらう（仕様 11 §2.8）。トークンは `localStorage` / `sessionStorage` に保存しない（AGENTS.md §4-3）。
  - 起動時、タブ内のセッションがなく、URL フラグメントに `paused=1` がなければ、PIN 画面の前に `DEVICE:` で認証する。`AUTH_FAILED` なら、エラー表示なしで PIN 画面に戻る。
  - PIN 画面に「PIN なしで接続」ボタンを出す。押すと `paused` を外して `DEVICE:` で認証する。
  - 明示的な切断（仕様 02 §2.3）では、フラグメントに `paused=1` を付けてから再読み込みする。切断した直後に自動でつなぎ直さないため。

### 2.11 車の画面の接続経過の記録

- 本節の記録（`car_event`）と §2.2 の `peer_stats` は、環境変数 `TESROID_WEBRTC_DIAGNOSTICS` が真（`true` / `1`）のときだけ行う。既定は偽。`peer_route` は接続ごとに 1 行なので常に記録する。
- 自宅ピアは、車載ピアの着席を知ったとき（`welcome` で相手が在席、または `peer joined`）に `{"type":"signal","data":{"diagnostics":<真偽>}}` を送る。車の画面は真を受け取るまで出来事を送らず、ためるだけにする（§2.11 の上限で古いものから捨てる）。偽を受け取ったら送らない。
- 車載ブラウザの WebRTC 経路の様子は自宅から見えないため、車の画面が接続の経過を記録し、自宅へ送る。自宅はそれを `webrtc_lifecycle` の `phase: "car_event"` として記録する。
- 記録する出来事（`event`）と付ける値:
  - `page_load`: `navigation`（`navigate` / `reload` / `back_forward` / `prerender`）
  - `signal_open`、`signal_close`（`code`）、`signal_retry`（`delayMs`）
  - `peer_state`（`state`: `new` / `connecting` / `connected` / `disconnected` / `failed` / `closed`）、`peer_rebuild`（`reason`: `failed` / `disconnected` / `signal`）
  - `route`（`route`: `P2P` / `TURN`、`local` / `remote`: 候補の種類 `host` / `srflx` / `prflx` / `relay`、`relayProtocol`: `udp` / `tcp` / `tls`（車側が中継を使うときだけ））: 車の画面の経路表示（§2.9）が変わったとき。P2P と TURN の記録を、自宅側の `peer_route` と車側の両方から突き合わせるため
  - `signal_pong_late`（`sinceMs`）: シグナリングが開いているのに、最後の `pong` から 25 秒を超えたとき（開いている間 1 回だけ）。切れたことに気づけない状態の確認用で、動作は変えない
  - `car_stats`（`rttMs`、`recvKbps`、`fps`、`bufferedMs`、`state`）: 映像の接続が `connected` の間、30 秒ごと。`rttMs` は車側から見た往復時間（取れなければ省く）、`recvKbps` は直前からの受信量、`fps` は描画フレームレート、`bufferedMs` は手元の映像の保持量、`state` は再生の状態（`STANDBY` / `LIVE` / `INTERACTIVE` / `CATCHUP` / `BUFFER_HOLD`）
  - `playback_stall`（`phase`: `start` / `end`、`bufferedMs`、`state`、`end` のときは `durationMs`）: 再生中（`LIVE` / `INTERACTIVE` / `CATCHUP`）に描画が 2 秒以上止まった始まりと終わり。静止画面の判定中は数えない
  - `network`（`online`: 真偽）、`visibility`（`hidden`: 真偽）
- 各出来事に、車の時計の時刻（`at`、ISO 8601）と、ページを開いてからの連番（`seq`）を付ける。IP アドレス・ICE 候補・SDP・秘密情報は記録しない。
- 車の画面は出来事を最大 200 件ためる（あふれたら古いものから捨てる）。シグナリングが開いていて自宅ピアが在席しているときに、`{"type":"signal","data":{"carLog":[…]}}` で 1 回 50 件まで送り、送った分を消す。
- 自宅ピアは `carLog` を受け取ったら、各出来事の上の項目だけを型と値の範囲で確かめて記録し、ほかの項目は捨てる。1 分あたり 300 件を超えた分は捨てる。
- 自宅側の `peer_route` にも、自宅側の候補の通信方式（`transport`: `udp` / `tcp`）を付ける。

### 2.12 記録の保存

- コンテナを作り直すと標準出力のログは消えるため、環境変数 `TESROID_LOG_DIR` があれば、サーバーの構造化ログ（全イベント）を標準出力と同じ 1 行 JSON で `<TESROID_LOG_DIR>/tesroid-<UTC の日付>.jsonl` にも追記する。
- 日付が変わったら新しいファイルに切り替え、14 日より古いファイルを消す。書き込みに失敗しても配信は止めない（標準出力には出し続ける）。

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
  - **Given** URL フラグメントに `pair` がない
  - **When** クライアントが起動する
  - **Then** 従来の WebSocket と HTTP を使う。
- **AC-24 (Worker 配信時の Cookie 認証)**:
  - **Given** `tesroid-remote` の印があり、URL フラグメントに `pair` がないページ
  - **When** WebRTC 経路の設定を読み取る
  - **Then** 同じオリジンの `/ws` に、ペアリングトークンなし（Cookie 認証）で接続する設定になる。
- **AC-17 (同一オリジンのシグナリング)**:
  - **Given** `https://worker.example/` で開いたページの URL フラグメントに `pair` だけがある
  - **When** WebRTC 経路の設定を読み取る
  - **Then** シグナリング URL が `wss://worker.example/ws` になる。
- **AC-18 (TURN 強制)**:
  - **Given** URL フラグメントに `pair` と `relay=1` がある
  - **When** WebRTC 経路の設定を読み取る
  - **Then** `iceTransportPolicy` が `relay` になる。
- **AC-22 (作り直し時の REST 要求の扱い)**:
  - **Given** 未送信の要求、送信済みの `GET`、送信済みの `POST` がそれぞれ 1 件ある
  - **When** `tesroid-rpc` が失われる
  - **Then** 未送信の要求と `GET` は再送の対象になり、`POST` だけが失敗する。
- **AC-23 (TURN 強制時のプライベート候補の除外)**:
  - **Given** `relay=1` の状態
  - **When** 相手からプライベート IP または公開 IP の候補が届く
  - **Then** プライベート IP の候補だけを使わない。
- **AC-19 (回線断からの復帰)**:
  - **Given** WebRTC 経路で視聴中
  - **When** 自宅側のネットワークを 15 秒間切って戻す
  - **Then** クライアントが再接続し、新しい映像フレームが描画される。
- **AC-20 (TURN 強制での動作)**:
  - **Given** `relay=1` 付きで開いたクライアント
  - **When** PIN で認証して視聴する
  - **Then** TURN 中継の経路で映像が描画され、HUD に `TURN` と出る。
- **AC-21 (経路の表示)**:
  - **Given** WebRTC 経路の状態
  - **When** 選択中の候補ペアの自分側が `relay`、または `host` / `srflx` になる
  - **Then** HUD の信号表示にそれぞれ `TURN`、`P2P` と出る。WebSocket 経路では何も出ない。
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

- **AC-25 (記憶トークンの発行)**:
  - **Given** `pinless` 真の端末情報を持つ接続と、端末情報のない接続
  - **When** それぞれ正しい PIN でプライマリ認証する
  - **Then** 前者の `AUTH_OK` には 64 桁の 16 進の `deviceToken` があり、`trusted-devices.json` にはその SHA-256 だけが残る。後者の `AUTH_OK` には `deviceToken` がない。
- **AC-26 (記憶済み端末の PIN 省略)**:
  - **Given** 記憶トークンを発行済みの端末
  - **When** そのトークンを `trust` に持つ端末情報の接続で `DEVICE:` を送る
  - **Then** PIN なしでプライマリの `AUTH_OK` を受け取る。
- **AC-27 (記憶済み端末として扱わない場合)**:
  - **Given** 記憶トークンを発行済みの端末
  - **When** `pinless` 偽、誤った `trust`、端末情報なしのそれぞれの接続で `DEVICE:` を送る
  - **Then** どれも `AUTH_FAILED { reason: "DEVICE_NOT_TRUSTED", remainingAttempts: null }` になり、PIN の連続失敗回数は増えない。
- **AC-28 (記憶トークンの失効)**:
  - **Given** 記憶トークンを発行済みの 2 台の端末
  - **When** 自宅ピアが 1 台目の `device-revoked` を受け取り、続けて PIN を変更する
  - **Then** 1 台目は `device-revoked` の直後から、2 台目は PIN 変更の直後から、`DEVICE:` が `DEVICE_NOT_TRUSTED` になる。
- **AC-29 (クライアントの PIN 省略の試行)**:
  - **Given** Worker 配信の印があり、タブ内のセッションがないページ
  - **When** クライアントが起動する
  - **Then** PIN 画面の前に `DEVICE:` で認証し、`AUTH_FAILED` ならエラー表示なしで PIN 画面になる。フラグメントに `paused=1` があれば `DEVICE:` を送らずに PIN 画面になる。
- **AC-30 (記憶トークンの Cookie 化)**:
  - **Given** Worker 配信の印があるページ
  - **When** `deviceToken` 付きの `AUTH_OK` を受け取る
  - **Then** `POST /pair/api/trust` にそのトークンを送り、`localStorage` と `sessionStorage` には保存しない。
- **AC-32 (経路の記録)**:
  - **Given** 選ばれた候補の種類が、自宅側 `host`・車側 `relay` の PeerConnection と、両側 `srflx` の PeerConnection
  - **When** それぞれ `connected` になる
  - **Then** 前者は `route: "TURN"`、後者は `route: "P2P"` の `peer_route` が記録され、IP アドレスとポートは含まれない。
- **AC-33 (回線の状態の定期記録)**:
  - **Given** `connected` の PeerConnection（往復時間 42 ms、30 秒で 3,750,000 バイト送信）
  - **When** 30 秒たつ
  - **Then** `rttMs: 42`、`sentKbps: 1000` の `peer_stats` が記録され、PeerConnection を閉じたあとは記録されない。
- **AC-31 (切断直後の自動接続の抑止)**:
  - **Given** Worker 配信の印があり、認証済みのページ
  - **When** 明示的に切断する
  - **Then** URL フラグメントに `paused=1` が付いてから再読み込みされる。

- **AC-34 (車の画面の出来事の送信)**:
  - **Given** 出来事を 3 件ためた車の画面
  - **When** シグナリングが開き、自宅ピアが在席している
  - **Then** `carLog` に 3 件を入れた `signal` を送り、ためた分は空になる。自宅ピアが不在のあいだは送らずにためておく。
- **AC-35 (ページの読み込み方の記録)**:
  - **Given** 再読み込みで開いたページ
  - **When** WebRTC 経路を始める
  - **Then** 最初の出来事は `{"event":"page_load","navigation":"reload"}` になる。
- **AC-36 (自宅での車の出来事の記録)**:
  - **Given** 既知の出来事と、未知の項目（IP アドレスなど）を含む出来事、未知の `event` を含む `carLog`
  - **When** 自宅ピアが受け取る
  - **Then** 既知の出来事だけが `phase: "car_event"` で記録され、未知の項目は残らず、未知の `event` は捨てられる。
- **AC-38 (車側の状態と再生の止まりの記録)**:
  - **Given** 映像の接続が `connected` で、再生の状態が `LIVE` の車の画面
  - **When** 30 秒たつ。続けて描画が 3 秒止まってから再開する
  - **Then** `car_stats` が 1 件、`playback_stall` の `start` と、`durationMs` が 2,000 以上の `end` が記録される。
- **AC-39 (シグナリングの応答の遅れの記録)**:
  - **Given** シグナリングが開いている車の画面
  - **When** 最後の `pong` から 25 秒を超える
  - **Then** `signal_pong_late` が 1 回だけ記録され、シグナリングは閉じない。
- **AC-40 (構造化ログのファイル保存)**:
  - **Given** `TESROID_LOG_DIR` を指定したサーバー
  - **When** 日付をまたいでログを出す
  - **Then** それぞれの日付のファイルに 1 行 JSON で追記され、14 日より古いファイルは消える。
- **AC-41 (記録の有効・無効)**:
  - **Given** `TESROID_WEBRTC_DIAGNOSTICS` が偽の自宅と、真の自宅
  - **When** 車載ピアが着席し、出来事を送り、接続が 30 秒続く
  - **Then** 偽の自宅は `diagnostics: false` を送り、車の画面は出来事を送らず、`car_event` と `peer_stats` は記録されない（`peer_route` は記録される）。真の自宅は `diagnostics: true` を送り、車の画面はためた出来事を送り、両方が記録される。
- **AC-37 (車の出来事の上限)**:
  - **Given** 201 件目の出来事
  - **When** 記録する
  - **Then** いちばん古い 1 件が捨てられ、200 件のまま。

## 6. 要確認事項

- 指示書は、制御を信頼性あり、映像を再送なし（または期限付き）のチャネルに分ける構成を提案している。本仕様は、依頼者の決定（2026-12-22）により、まず全チャネルを信頼性ありにする。仕様 03 の再送前提の設計（`CATCHUP`、無欠落蓄積）を変えずに済むため。再送なし化は、実車走行（Plan 009 Phase 5）の結果を見て判断する。
