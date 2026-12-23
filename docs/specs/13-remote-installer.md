# 仕様書 13: 車から使うためのインストーラ（WebRTC 経路）

## 1. 概要と目的

仕様 11（シグナリング Worker）と仕様 12（WebRTC 経路）の構成を、パソコンでの 1 回の実行で導入できるようにする。Cloudflare へのログイン、Worker 名の決定、デプロイ、シークレット、TURN キー、自宅の Tesroid の起動、PIN、管理用スマホの登録までを自動で行う。再実行しても URL・名前・鍵は変わらず、その版で Worker と自宅の Tesroid をそろえて更新する。

## 2. 機能要件（入力・処理・出力・状態遷移）

### 2.1 前提と実行形態

- 対象は Linux x86_64 と Docker Engine / Compose v2（仕様 09 §2.1 と同じ）。Tesroid のリポジトリを取得したディレクトリで `scripts/install-remote.sh` を実行する。
- ホストに Node.js や `cf` は入れない。Cloudflare の操作は `signaling/compose.yaml` の道具コンテナで、ビルドは Node 22 のコンテナで行う。
- 対話（PIN・ドメインの入力、ログインの承認）は端末で行う。端末がない場合は、必要な値を環境変数で受け取る（§2.9）。

### 2.2 状態（再実行で変わらないもの）

- `signaling/.env`（権限 `0600`）: `TESROID_WORKER_NAME`、`TESROID_WORKER_DOMAIN`。
- `signaling/.secrets.env`（権限 `0600`）: `PAIRING_TOKEN`、`HOME_SECRET`、`TURN_KEY_ID`、`TURN_KEY_API_TOKEN`。
- リポジトリ直下の `.env`（権限 `0600`、仕様 09 §2.5）に、次のキーを追記・更新する: `SIGNAL_URL`、`SIGNAL_HOME_SECRET`、`TESROID_IMAGE`。ほかのキーは変えない。
- どの値も、ないときだけ作る。あれば使い回す。`PAIRING_TOKEN` と `HOME_SECRET` は 32 バイト乱数の base64url。
- 3 つのファイルは Git の対象外（`.gitignore`）で、値を端末やログに出さない。

### 2.3 Worker 名とドメイン

- `TESROID_WORKER_NAME` がなければ `tesroid-` と 8 文字の英小文字・数字の乱数で作る。あれば DNS ラベル（1〜63 文字の英小文字・数字・ハイフン、先頭と末尾はハイフン以外）か確かめる。
- `TESROID_WORKER_DOMAIN` は初回だけ尋ねる（空欄なら workers.dev を使う）。指定したドメインは、同じ Cloudflare アカウントで管理しているゾーンのサブドメインに限る（デプロイ時に Cloudflare が検証する）。
- ドメインを指定したときは workers.dev の URL を無効にする（`workersDev: false`）。`TESROID_WORKERS_DEV=true` なら両方を有効にする。
- 公開 URL は、ドメインがあれば `https://<ドメイン>`、なければデプロイ結果に表示される `https://<名前>.<サブドメイン>.workers.dev`。`SIGNAL_URL` はその `wss://…/ws`。

### 2.4 Cloudflare へのログイン

- `cf auth whoami --json` が未ログインなら、`cf auth login --no-browser` を実行する。表示されたコードを、利用者が別の端末（スマホなど）で承認する。コードの有効期限は 5 分。
- 導入の最後に `cf auth logout` を実行し、道具コンテナのディレクトリに残る認証情報を消す。`--keep-login` を付けたときだけ残す。

### 2.5 TURN キー

- `TURN_KEY_ID` がなければ `cf realtime turn keys create --name <Worker 名>` で作り、応答の `uid` と `secret`（鍵。古い文書では `key`）を保存する。
- あれば `cf realtime turn keys get <ID>` で存在を確かめる。見つからない（削除済み）ときは作り直す。
- 作成に失敗したら（支払い方法の登録を求められた場合を含む）、理由を表示して止まる。インストーラは課金に関わる操作をしない。

### 2.6 Worker のデプロイ

- リポジトリ直下でクライアントをビルドし（`npm ci` と `npm run build`）、`signaling` で `npm run deploy -- --secrets-file .secrets.env` を実行する。シークレットはファイルで渡し、コマンドライン引数に載せない。
- ドメインなしのときは、デプロイ結果から workers.dev の URL を読み取る。読み取れない（アカウントに workers.dev のサブドメインがない）ときは、ダッシュボードで Workers を一度開いてサブドメインを作るよう案内して止まる。

### 2.7 自宅の Tesroid

- 同じチェックアウトから Tesroid のイメージを `tesroid-remote:<コミット>` としてビルドする（`INSTALL_CHROME=false`。Chrome は初回起動時に取得する。仕様 09 §2.2）。Worker のクライアントと自宅のサーバーの版がそろう。
- 直下の `.env` がなければ、`scripts/install.sh` の生成処理（`TESROID_INSTALL_SKIP_START=1`）で作る。そのあと §2.2 のキーを追記・更新し、`docker compose up -d` で起動する。
- `/api/health` が応答するまで待つ（最大 5 分。初回は Chrome の取得がある）。

### 2.8 PIN と管理用スマホ

- `GET /api/status` の `isSetupCompleted` が偽なら、PIN（4〜8 桁の数字）を 2 回尋ね、一致したら `POST /api/setup` へ送る。表示しない入力で受け取り、コマンドライン引数に載せない。
- 管理用スマホの招待（仕様 11 §2.7）を発行し、`https://<ホスト>/pair/admin/#invite=<招待コード>` を端末に QR コードと URL で表示する。初回の導入と、`--invite` を付けたときだけ行う。導入済みかどうかは `signaling/.env` の `TESROID_ADMIN_INVITED=1` で判断する。
- 最後に、車で開く URL（`https://<ホスト>/`）と、車での手順を表示する。

### 2.9 非対話の実行

- 端末がないときは、`TESROID_WORKER_DOMAIN`（空可）と `TESROID_SETUP_PIN` を環境変数で受け取る。ログインのコードは標準出力に表示する。PIN が要るのに与えられていなければ、PIN の設定を飛ばして案内を表示する。

### 2.10 後始末（`--uninstall`）

- 確認のため Worker 名の入力を求め（端末がないときは環境変数 `TESROID_CONFIRM_WORKER`）、一致したときだけ次を行う。
  1. `cf workers delete <Worker 名>`（Worker と Durable Object を消す）
  2. `cf realtime turn keys delete <TURN_KEY_ID>`
  3. `docker compose down`（`--purge` のときは永続ボリュームも消す）
  4. `signaling/.secrets.env` を消し、直下の `.env` から §2.2 のキーを取り除く
- ドメインの DNS レコードは Worker の削除と一緒に Cloudflare が消す。

## 3. 非機能要件・制約条件

- シークレット（ペアリングトークン、自宅の共有シークレット、TURN キー、PIN、招待コード）は、コマンドライン引数・ログ・Git に出さない（AGENTS.md の秘匿規則、仕様 09 §2.3 と同じ考え方）。表示してよいのは、利用者が使う招待 URL と QR コードだけ。
- 2 回目以降の実行で、Worker 名・ドメイン・ペアリングトークン・自宅の共有シークレット・TURN キーは変わらない。登録済みの端末と管理用スマホはそのまま使える。
- 課金に関わる操作（カード登録、有料プランの有効化）はしない。

## 4. 判明しているエッジケースとエラー時の振る舞い

| エッジケース | 期待振る舞い |
| :--- | :--- |
| ログインのコードの期限切れ | `cf` が失敗を返したら、もう一度実行するよう案内して止まる |
| ドメインのゾーンが同じアカウントにない | デプロイの失敗を表示し、`signaling/.env` のドメインを直して再実行するよう案内する |
| workers.dev のサブドメインがない | §2.6 のとおり案内して止まる |
| アカウントで Realtime（TURN）を初めて使う | Cloudflare が利用開始の同意や支払い方法の登録を求めて作成を拒んだ場合は、§2.5 のとおり理由を表示して止まる。利用者がダッシュボードで確認したあと、再実行すれば続きから進む |
| TURN キーがダッシュボードで消された | §2.5 のとおり作り直す（`TURN_KEY_ID` は変わるが、URL と端末登録は変わらない） |
| ポートが使用中 | `docker compose up` の失敗を表示し、直下の `.env` の `TESROID_PORT` を変えて再実行するよう案内する |
| 既存の Tunnel 構成（`TUNNEL_TOKEN`）がある | そのまま残す（WebRTC 経路と併用できる）。映像を Tunnel に流したくない場合は空にするよう案内する |

## 5. 受け入れ条件（テスト観点）

- **AC-01 (状態は初回だけ作る)**:
  - **Given** 空の状態ファイル
  - **When** 状態の準備を 2 回行う
  - **Then** 1 回目で Worker 名・ペアリングトークン・自宅の共有シークレットが作られ、2 回目は同じ値のまま。ファイルの権限は `0600`。
- **AC-02 (Worker 名の生成と検証)**:
  - **Given** Worker 名がない状態と、不正な Worker 名
  - **When** 状態を準備する
  - **Then** 前者は `tesroid-` と 8 文字の英小文字・数字になり、後者はエラーで止まる。
- **AC-03 (直下の .env の更新)**:
  - **Given** ほかのキーとコメントを含む `.env`
  - **When** `SIGNAL_URL`・`SIGNAL_HOME_SECRET`・`TESROID_IMAGE` を書き込む
  - **Then** その 3 つだけが追加または置き換えられ、ほかの行と順序は変わらない。
- **AC-04 (公開 URL の決定)**:
  - **Given** ドメインあり、またはドメインなしで workers.dev の URL を含むデプロイ結果
  - **When** 公開 URL を決める
  - **Then** それぞれ `https://<ドメイン>`、デプロイ結果の workers.dev の URL になり、`SIGNAL_URL` はその `wss://…/ws`。workers.dev の URL がなければ案内つきのエラーになる。
- **AC-05 (TURN キー作成の応答の読み取り)**:
  - **Given** `cf realtime turn keys create` の JSON 応答（`result` で包まれたものと包まれていないもの）
  - **When** 読み取る
  - **Then** `uid` と鍵（`secret`、古い形式では `key`）が取り出せる。どちらかが欠けていればエラーになる。
- **AC-06 (workers.dev の切り替え)**:
  - **Given** ドメインあり／なし、`TESROID_WORKERS_DEV=true`
  - **When** Worker の設定を作る
  - **Then** ドメインありでは `workersDev` が偽、ドメインなしと `TESROID_WORKERS_DEV=true` では真になる。
- **AC-07 (クリーン環境からの導入と再実行)**:
  - **Given** 新しく取得したリポジトリと、Cloudflare アカウント
  - **When** `scripts/install-remote.sh` を実行し、続けてもう一度実行する
  - **Then** 1 回目で Worker・TURN キー・自宅の Tesroid が用意され、表示された招待で管理用スマホが登録でき、車役のブラウザで承認から映像まで通る。2 回目は同じ URL のまま更新され、登録済みの端末はそのまま使える。
- **AC-08 (後始末)**:
  - **Given** AC-07 で導入した環境
  - **When** `scripts/install-remote.sh --uninstall` を実行し、Worker 名を入力する
  - **Then** Worker と TURN キーが Cloudflare から消え、自宅の Tesroid が止まり、§2.2 のシークレットが残らない。

## 6. 要確認事項

- Windows（`scripts/install.ps1`）版は対象外とする。WebRTC 経路の自宅側は Linux + Docker で動かす前提（依頼者の決定、2026-12-24）。上流への提案で求められた場合に改めて検討する。
