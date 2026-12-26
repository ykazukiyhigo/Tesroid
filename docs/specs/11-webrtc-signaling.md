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

### 2.6 端末登録（車載ブラウザでトークンを打たないため）

- 車載ブラウザで長いペアリングトークンを入力させないため、端末ごとに登録 Cookie を発行する。
- Cookie: 名前 `tesroid_device`、値 `<端末 ID>.<署名>`（署名 = `base64url(HMAC-SHA256(PAIRING_TOKEN, "device:" + 端末 ID))`）。属性は `Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=34560000`（400 日、Chrome の上限）。
- 有効な Cookie の条件は 2 つ。
  - 署名が正しいこと（Worker 入口で検証し、正しいものだけを待ち合わせ部屋に渡す）
  - 待ち合わせ部屋の端末一覧に、その端末 ID が登録されていること
  - ペアリングトークンを作り直すと、全端末の署名が無効になる。
- `GET /`（と `/index.html`）: 有効な Cookie があればクライアントを返し、Cookie の期限を延ばす。なければ `302` で `/pair/` へ転送する（URL フラグメントはブラウザが引き継ぐ）。
- `/pair/` は登録用ページ（Static Assets）で、Cookie なしで見られる。
- `POST /pair/api/start`: 未登録の端末向け。6 桁の確認コードと、推測できない要求 ID を発行する。有効期限は 5 分（`PAIRING_CODE_TTL_MS`）。同時に有効なコードは 20 件まで。
- `GET /pair/api/status?id=<要求 ID>`: 状態（`pending` / `approved` / `expired` / `unknown`）を返す。`approved` のときは、その 1 回だけ登録 Cookie を発行し、要求を消す。
- `POST /pair/api/approve`: 本文 `{"code":"<6 桁>"}`、`Authorization: Bearer <PAIRING_TOKEN>`。トークンが正しく、有効なコードなら、新しい端末 ID を登録して要求を承認済みにする。
- `POST /pair/api/register`: `Authorization: Bearer <PAIRING_TOKEN>`。トークンを持つ端末自身を登録し、Cookie を発行する。
- `/ws` で `Sec-WebSocket-Protocol` が `tesroid-signal.v1` だけのときは、登録 Cookie で車載ピアとして認証する。
- `/pair/api/*` と `/ws` の試行は、§2.2 と同じレート制限で数える。


### 2.7 管理用スマホ（端末の承認・一覧・解除）

- 端末の承認と管理は、管理用スマホから行う。車載ブラウザでの操作は、短い URL を開くことと PIN の初回入力だけにする。
- 端末には種別（`car` / `admin`）、名前（1〜32 文字）、PIN 省略の可否（`pinless`）、登録日時、最終利用日時を持たせる。§2.6 の `register` と `approve` で登録した端末は `car`、名前は空、`pinless` は真とする。
- `POST /pair/api/admin/invite`: `Authorization: Bearer <PAIRING_TOKEN>`。管理用スマホの招待コード（256 ビット乱数の base64url）を発行する。有効期限は 10 分（`ADMIN_INVITE_TTL_MS`）で、1 回だけ使える。同時に有効な招待は 5 件まで。インストーラは、これを `https://<ホスト>/pair/admin/#invite=<招待コード>` の QR コードにして表示する（Plan 009 Phase 4）。
- `/pair/admin/` は管理画面（Static Assets）。URL フラグメントの `invite` を読み、`POST /pair/api/admin/enroll`（本文 `{"invite":"…"}`）へ送る。
  - 有効な招待なら、招待を消し、`admin` 端末を登録して、管理 Cookie を発行する（`201`）。無効・使用済み・期限切れは `404`。
  - 管理 Cookie: 名前 `tesroid_admin`、値 `<端末 ID>.<署名>`（署名 = `base64url(HMAC-SHA256(PAIRING_TOKEN, "admin:" + 端末 ID))`）。属性は `Path=/pair/; HttpOnly; Secure; SameSite=Strict; Max-Age=34560000`。
  - 登録 Cookie（`tesroid_device`）とは別物で、管理 Cookie では `/` のクライアントも `/ws` も使えない。
- 管理 API（`/pair/api/admin/*`、`invite` と `enroll` を除く）は、署名が正しく、一覧に `admin` として登録された管理 Cookie を求める。なければ `401`。
  - `GET /pair/api/admin/state`: `{"pending":[{id,code,hint,expiresAt}],"devices":[{id,kind,name,createdAt,lastSeen,pinless,current}]}`。`hint` は登録要求の User-Agent に `Tesla/` があれば `Tesla`、なければ `ブラウザ`。`current` は要求元の端末なら真。応答で管理 Cookie の期限を延ばす。
  - `POST /pair/api/admin/approve`: 本文 `{"id":"<要求 ID>","name":"…","pinless":true|false}`。有効な要求なら、指定の名前と `pinless` で `car` 端末を登録し、要求を承認済みにする（`200`）。なければ `404`。
  - `POST /pair/api/admin/update`: 本文 `{"id":"<端末 ID>","name"?:"…","pinless"?:true|false}`。`car` 端末の名前と `pinless` を変える（`200`）。なければ `404`。
  - `POST /pair/api/admin/revoke`: 本文 `{"id":"<端末 ID>"}`。端末を一覧から消す（`200`）。なければ `404`。管理用スマホ自身も消せる。
- 管理画面は、登録待ちの要求を確認コードつきで並べ、「承認」で承認する。管理者は車の画面と数字が同じか確かめてから押す（同時にほかの要求があっても取り違えないため）。
- 管理画面はホーム画面に追加して使う。iOS の「ホーム画面に追加」で独立アプリとして開くと Safari と Cookie が分かれるため、`apple-mobile-web-app-capable` や `display: standalone` は宣言しない。
- `enroll` と管理 API の `POST` は、§2.2 と同じレート制限で数える（数秒ごとに読む `state` は数えない）。

### 2.8 端末情報の自宅への通知

- 登録 Cookie で着席した車載ピアについて、部屋は自宅ピアへ `{"type":"car-device","device":{"id":<端末 ID>,"pinless":<真偽>,"trust":<記憶トークン>|null}}` を送る。トークンで着席した車載ピアなら `device` は `null`。
  - 送る時: 車載ピアの着席時に自宅ピアが在席しているとき（`peer joined` の直後）、自宅ピアの着席時に車載ピアが在席しているとき（`welcome` の直後）、在席中の車載ピアの `pinless` を変えたとき。
- 記憶トークンは自宅が発行し（仕様 12 §2.10）、Worker は中身を検証しない。
  - `POST /pair/api/trust`: 本文 `{"token":"<64 桁の 16 進>"}`。有効な登録 Cookie を持つ端末だけが使える（なければ `401`）。Cookie `tesroid_trust=<トークン>; Path=/ws; HttpOnly; Secure; SameSite=Strict; Max-Age=34560000` を発行する（`204`）。
  - Worker は `/ws` の Cookie 認証時に `tesroid_trust` を読み、形式が正しければ `trust` として部屋へ渡す。
- 端末を解除したとき、その端末が車載席に座っていれば close コード `4401` で閉じ、自宅ピアへ `{"type":"device-revoked","id":<端末 ID>}` を送る。

---

## 3. 非機能要件・制約条件

- Worker は映像・音声・操作データを中継しない（CDN 条項の対象となる配信経路を作らない）。
- 想定負荷: 1 Worker = 1 家庭。Workers Free プランの範囲で運用できること（WebSocket Hibernation API を使い、待機中の課金時間を発生させない）。
- シークレット（`PAIRING_TOKEN`, `HOME_SECRET`, `TURN_KEY_ID`, `TURN_KEY_API_TOKEN`）はログ・応答・静的ページに出さない（AGENTS.md §4-9）。
- デプロイは Cloudflare CLI `cf`（`cloudflare.config.ts`）で行う。
- 独自ドメインで配りたい場合は、`.env` の `TESROID_WORKER_DOMAIN`（例: `<任意のサブドメイン>.example.com`。サブドメインは自由に決める）を `cloudflare.config.ts` の `domains` に入れ、`cf deploy` で Custom Domain と DNS レコードを作る。workers.dev の URL も残す（`workersDev: true`）。Worker を通るのはシグナリングと画面のファイルだけで、映像は通らない。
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
  - **Given** 登録 Cookie を持つ端末
  - **When** `GET /` を要求する
  - **Then** `200` で Tesroid クライアントの `index.html`（`#app` と `tesroid-remote` の印を含む）が返り、本文にシークレットの値を含まない。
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

- **AC-20 (未登録端末の転送)**:
  - **Given** 登録 Cookie のない端末
  - **When** `GET /` を要求する
  - **Then** `302` で `/pair/` へ転送される。
- **AC-21 (確認コードの発行)**:
  - **Given** 登録 Cookie のない端末
  - **When** `POST /pair/api/start` を要求する
  - **Then** 6 桁の数字のコードと要求 ID が返り、`status` は `pending` になる。
- **AC-22 (承認にはトークンが必要)**:
  - **Given** 発行済みのコード
  - **When** トークンなし、または誤ったトークンで `POST /pair/api/approve` を要求する
  - **Then** `401` が返り、`status` は `pending` のまま。
- **AC-23 (承認後の Cookie 発行は 1 回だけ)**:
  - **Given** 正しいトークンで承認したコード
  - **When** その要求 ID で `GET /pair/api/status` を 2 回要求する
  - **Then** 1 回目は `approved` と `HttpOnly; Secure; SameSite=Strict` の登録 Cookie、2 回目は `unknown` が返る。
- **AC-24 (確認コードの期限切れ)**:
  - **Given** 有効期限を過ぎたコード
  - **When** 正しいトークンで承認を試み、`status` を要求する
  - **Then** 承認は `404` になり、`status` は `expired` になる。
- **AC-25 (登録済み端末の利用)**:
  - **Given** 登録 Cookie を持つ端末
  - **When** `GET /` と、サブプロトコル `tesroid-signal.v1` だけの `/ws` を要求する
  - **Then** `/` は Cookie の期限を延ばし（`Max-Age=34560000` で再発行）、`/ws` は車載ピアとして `welcome` を受け取る。
- **AC-26 (不正な Cookie の拒否)**:
  - **Given** 署名が誤った Cookie、または一覧にない端末 ID の Cookie
  - **When** `GET /` と `/ws` を要求する
  - **Then** `/` は `/pair/` へ転送され、`/ws` は `401` になる。
- **AC-27 (トークンによる自己登録)**:
  - **Given** 正しいトークン
  - **When** `POST /pair/api/register` を要求する
  - **Then** 登録 Cookie が発行され、その Cookie で `GET /` が転送されずに返る。
- **AC-28 (確認コードでの端末登録の通し)**:
  - **Given** 未登録の車役ブラウザと、トークンを持つ承認役ブラウザ
  - **When** 車役で `/` を開いて表示されたコードを、承認役で入力して承認する
  - **Then** 車役が自動で `/` に戻り、Tesroid クライアントが表示される。

- **AC-29 (管理用スマホの招待にはトークンが必要)**:
  - **Given** Worker
  - **When** トークンなし、または誤ったトークンで `POST /pair/api/admin/invite` を要求する
  - **Then** `401` が返る。正しいトークンなら `201` で招待コードが返る。
- **AC-30 (招待による管理用スマホの登録は 1 回だけ)**:
  - **Given** 発行済みの招待コード
  - **When** その招待で `POST /pair/api/admin/enroll` を 2 回要求する
  - **Then** 1 回目は `201` と `Path=/pair/` の管理 Cookie、2 回目は `404` が返る。
- **AC-31 (管理 API には管理 Cookie が必要)**:
  - **Given** 管理 Cookie のない端末と、登録 Cookie だけを持つ端末
  - **When** `GET /pair/api/admin/state` を要求する
  - **Then** どちらも `401` が返る。管理 Cookie を持つ端末なら `200` が返る。
- **AC-32 (管理画面での登録待ちの承認)**:
  - **Given** 管理 Cookie を持つ端末と、Tesla の User-Agent で発行された確認コード
  - **When** `state` を要求し、その要求 ID を名前と `pinless: false` を付けて `approve` する
  - **Then** `state` の `pending` に同じコードと `hint: "Tesla"` が並び、承認後は `status` が `approved` になり、`devices` に指定した名前と `pinless: false` の `car` 端末が並ぶ。
- **AC-33 (端末の解除)**:
  - **Given** 車載席に着席中の登録済み端末と、在席中の自宅ピア
  - **When** 管理 API でその端末を `revoke` する
  - **Then** 車載ピアが `4401` で閉じられ、自宅ピアが `device-revoked` を受け取り、その Cookie での `GET /` は `/pair/` へ転送される。
- **AC-34 (端末情報の自宅への通知)**:
  - **Given** 記憶トークン Cookie を持つ登録済み端末
  - **When** 自宅ピアの在席中に車載ピアとして着席し、続けて管理 API で `pinless` を偽にする
  - **Then** 自宅ピアが、その端末 ID・`pinless: true`・記憶トークンを含む `car-device` を受け取り、続けて `pinless: false` の `car-device` を受け取る。自宅ピアがあとから着席した場合も `car-device` を受け取る。
- **AC-35 (記憶トークン Cookie の発行)**:
  - **Given** 登録 Cookie を持つ端末と持たない端末
  - **When** `POST /pair/api/trust` を要求する
  - **Then** 持つ端末には `Path=/ws` の `tesroid_trust` Cookie が発行され（`204`）、持たない端末は `401` になる。
- **AC-36 (管理用スマホでの端末登録の通し)**:
  - **Given** 未登録の車役ブラウザと、招待 URL を開いて登録した管理役ブラウザ
  - **When** 車役で `/` を開き、管理役の一覧に出た同じコードの要求を「承認」する
  - **Then** 車役が自動で `/` に戻り、Tesroid クライアントが表示される。

## 6. 要確認事項

- 指示書は自宅ピアの認証を「HMAC チャレンジ」としている。本仕様は、Worker 入口で状態を持たずに検証できる時刻付き HMAC（§2.2）とする。チャレンジ往復のために、認証前の接続を部屋に入れずに済むようにするため。
- ペアリングトークンの再発行手順とインストーラでの生成は Plan 009 Phase 4 で定める。
- §2.6 の `approve`（トークンでの承認）と `register` は、管理用スマホのない検証環境とインストーラのために残す。
