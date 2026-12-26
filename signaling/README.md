# Tesroid シグナリング Worker

車載ブラウザと自宅の Tesroid を WebRTC で直接（直結できなければ Cloudflare Realtime TURN 経由で）つなぐための、待ち合わせ専用の Cloudflare Worker。映像は通さない。同じ Worker が、車載ブラウザ向けに Tesroid クライアント（`/`）と開通確認ページ（`/signal-check/`）を配る。要件は [仕様書 11](../docs/specs/11-webrtc-signaling.md)、用語と境界は [docs/domain/signaling.md](../docs/domain/signaling.md)、全体計画は [Plan 009](../docs/plans/009-workers-webrtc-signaling.md)。

## 構成

| パス | 内容 |
| :--- | :--- |
| `src/index.ts` | 入口。`/ws` の認証とレート制限を行い、認証済みだけを待ち合わせ部屋へ渡す |
| `src/room.ts` | 待ち合わせ部屋（Durable Object、SQLite、WebSocket Hibernation API） |
| `src/room-state.ts` | 部屋の席の純粋遷移関数 `transitionRoom` |
| `src/turn.ts` | Cloudflare Realtime TURN の認証情報の発行・失効 |
| `signal-check/index.html` | 開通確認ページ（Static Assets の `/signal-check/`） |
| `scripts/assemble-assets.mjs` | クライアントのビルド成果物（`../client/dist`）と開通確認ページを `.assets/` にまとめる |
| `../shared/src/signaling/` | メッセージ型・定数・検証（自宅側・車側と共有する唯一の正典） |

## 前提

ホストに Node や `cf` を入れない。すべて `compose.yaml` のコンテナで実行する（`signaling/` で実行）。

```bash
export UID GID=$(id -g)
docker compose run --rm tool npm ci
```

## 試験

```bash
docker compose run --rm tool npm run typecheck
docker compose run --rm tool npm test          # 仕様 11 AC-02〜AC-17（workerd 上）
```

AC-01・AC-18・AC-19 は、静的ページの配信と 2 つのブラウザが必要なので、`cf dev` に対して E2E で確かめる。先にリポジトリのルートでクライアントをビルドしておく（`npm run build`）。

```bash
umask 077
cat > .dev.vars <<VARS
PAIRING_TOKEN=$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=')
HOME_SECRET=$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=')
TURN_KEY_ID=local-dev-unset
TURN_KEY_API_TOKEN=local-dev-unset
TURN_API_BASE=http://127.0.0.1:9/turn
VARS
docker compose up -d dev                       # http://127.0.0.1:8797（SIGNAL_DEV_PORT で変更可）。起動時に .assets/ をまとめる
# Playwright（ホストネットワーク）で e2e/signaling.e2e.mjs を実行する。
# SIGNAL_BASE_URL、E2E_PAIRING_TOKEN、E2E_HOME_SECRET を環境変数で渡す。
docker compose down
```

ローカルでは TURN を使わない（`TURN_API_BASE` を使われていないポートに向け、外部へ通信しない）。

## インストーラ（推奨）

ログインからデプロイ、自宅の Tesroid の起動、PIN、管理用スマホの登録までを 1 回で行う（仕様 13）。リポジトリの直下で実行する。

```sh
scripts/install-remote.sh               # 導入。もう一度実行すると同じ URL のまま更新する
scripts/install-remote.sh --invite      # 管理用スマホの QR コードを出し直す
scripts/install-remote.sh --keep-login  # 終わったあとも Cloudflare のログインを残す
```

1. 車で開く URL のドメインを聞かれる。Cloudflare で管理しているゾーンのサブドメイン（`<任意のサブドメイン>.example.com` の形。サブドメインは自由に決める）を入れる。空欄なら workers.dev を使う。
2. Cloudflare のログイン用 URL とコードが出るので、スマホなどで 5 分以内に承認する。
3. TURN キーを作り、Worker をデプロイし、同じ版の Tesroid をビルドして起動する。初回は Chrome の取得で数分かかる。
4. PIN を 2 回入力する。
5. 端末に QR コードが出るので、iPhone のカメラで読み取って Safari で開く（管理用スマホの登録。10 分有効・1 回だけ）。

アカウントで初めて Realtime（TURN）を使う場合、Cloudflare が利用開始の同意や支払い方法の登録を求めることがある。そのときはインストーラが理由を表示して止まるので、ダッシュボードで確認してから再実行する。インストーラは課金に関わる操作をしない。

状態は `signaling/.env`（Worker 名・ドメイン）、`signaling/.secrets.env`（ペアリングトークン・自宅の共有シークレット・TURN キー）、直下の `.env`（`SIGNAL_URL`・`SIGNAL_HOME_SECRET`・`TESROID_IMAGE`）に残る。どれも権限 `0600` で、Git の対象外。

### 後始末

```sh
scripts/install-remote.sh --uninstall           # Worker・Durable Object・TURN キーを削除し、Tesroid を止める
scripts/install-remote.sh --uninstall --purge   # 永続データ（PIN・ブラウザのプロファイル）も消す
```

確認のため Worker 名の入力を求める。カスタムドメインの DNS レコードは Worker と一緒に消える。

## デプロイ

1. Worker 名を決める。URL は `https://<Worker 名>.<アカウントのサブドメイン>.workers.dev` になり、改名すると新しい Worker として作り直しになる。推奨は `tesroid-<英小文字と数字のランダム 6 文字>`。`.env` に置く。

   ```bash
   echo "TESROID_WORKER_NAME=tesroid-$(head -c 64 /dev/urandom | tr -dc 'a-z0-9' | head -c 6)" >> .env
   set -a; . ./.env; set +a
   ```

2. ログインする。表示されるリンクを、別の端末のブラウザで開いて承認する。

   ```bash
   docker compose run --rm tool npx cf auth login --no-browser
   ```

3. シークレットを用意する（権限 600、git 管理外）。`TURN_KEY_*` は、ダッシュボードの Realtime → TURN Server で作ったキー（API Token は `k1` で始まる）。

   ```bash
   umask 077
   cat > .secrets.env <<VARS
   PAIRING_TOKEN=$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=')
   HOME_SECRET=$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=')
   TURN_KEY_ID=<Turn Token ID>
   TURN_KEY_API_TOKEN=<API Token>
   VARS
   ```

4. リポジトリのルートでクライアントをビルドしてから、デプロイする。`npm run deploy` は `.assets/` をまとめてから `cf deploy` を呼ぶ。

   ```bash
   docker compose run --rm tool npm run deploy -- --secrets-file .secrets.env
   ```

5. 終わったらログアウトする（コンテナにはキーリングがなく、認証情報が平文で `.home/` に残るため）。

   ```bash
   docker compose run --rm tool npx cf auth logout
   ```

## 使い方

- 自宅の Tesroid に `SIGNAL_URL=wss://<Worker 名>.<サブドメイン>.workers.dev/ws` と `SIGNAL_HOME_SECRET=<HOME_SECRET>` を渡す（仕様 12 §2.1）。
- 車載ブラウザでは `https://<Worker 名>.<サブドメイン>.workers.dev/#pair=<PAIRING_TOKEN>` をブックマークする。`&relay=1` を付けると TURN 中継だけを使う（検証用）。
