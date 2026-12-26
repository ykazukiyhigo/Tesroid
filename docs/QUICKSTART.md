# かんたん導入ガイド（Docker Compose ＋ Cloudflare Tunnel）

**ビルド不要・ルーターのポート開放不要**で、Tesroid を Linux サーバーまたは Windows PC（Docker Desktop for Windows）に起動し、テスラ車載ブラウザから HTTPS で接続できる状態までセットアップする手順です。

> [!TIP]
> - **UGREEN NAS / QNAP（Container Station）/ Portainer 等の NAS Docker GUI** で Compose YAML を貼り付けて構築したい場合は、[docs/DEPLOYMENT.md の NAS GUI 手順](DEPLOYMENT.md#3-nas-環境ugreen--qnap--truenas-scale-等でのデプロイ) をご覧ください。
> - 自前のリバースプロキシ（Caddy / Nginx）、無料 DDNS（DuckDNS 等）、またはソースからのローカルビルドを使いたい場合は、[docs/DEPLOYMENT.md](DEPLOYMENT.md) / [docs/NETWORK.md](NETWORK.md) をご覧ください。

---

> [!NOTE]
> 映像を Cloudflare Tunnel（CDN）に通さない **WebRTC 経路**（Cloudflare Workers + Realtime TURN）で公開したい場合は、[docs/WEBRTC.md](WEBRTC.md) を参照してください（フォークで試験提供・Linux + Docker 向けインストーラ付き）。このガイドの Tunnel 方式とは別の方法です。

## 0. 事前に用意するもの

1. **サーバー PC（Linux または Windows PC、`x86_64` 専用）**
   - Linux (`Ubuntu / Debian` 等) または Windows 10 / 11（**Docker Desktop for Windows** / WSL2 バックエンド有効・別途 WSL2 ディストリビューション導入不要）。ARM 機（Raspberry Pi 等）は非対応。
   - メモリ 2 GB 以上推奨、Docker Engine 24.0+ / Docker Compose v2.0+ をあらかじめ導入してください（**`git` のインストールは不要** です）。
2. **Cloudflare アカウント（無料）と独自ドメイン（固定 URL で日常運用する場合）**
   - DuckDNS などの無料 DDNS は Cloudflare Tunnel で使えないため、固定 URL で運用する場合は独自ドメインを 1 つ用意します（Cloudflare 上で年 \$4〜\$5 前後から購入できます）。
   - **まず完全無料で試したい場合（ドメイン購入なし・アカウント登録不要）**: Step 2〜5 をスキップし、`TUNNEL_TOKEN` を空欄のまま Step 6 で起動したあと、[Cloudflare Quick Tunnels（`*.trycloudflare.com`）](NETWORK.md#補足ドメイン購入前の動作確認や完全無料運用quick-tunnels-trycloudflarecom) で一時的な HTTPS URL を発行して動作確認することもできます（起動ごとに URL が変わるため、常用には独自ドメイン推奨）。

---

## Step 1: Docker / GPU 環境を確認する

- **Windows（Docker Desktop for Windows / PowerShell）の場合**:
  - Docker Desktop が **WSL2 バックエンド（Linux コンテナモード）** で起動していることを PowerShell で確認します（Settings ➔ General ➔ `Use the WSL 2 based engine` が有効であること）：
    ```powershell
    docker info --format "{{.OSType}} / {{.KernelVersion}}"
    # "linux / ...-microsoft-standard-WSL2" のように表示されれば OK
    ```
  - **NVIDIA GPU を使う場合**（NVENC 対応 GPU + 最新 NVIDIA 公式ドライバが必要。Windows Docker Desktop では NVIDIA Container Toolkit の手動導入や別途 WSL2 ディストリビューション導入は不要です）:
    ```powershell
    nvidia-smi -L
    docker run --rm --gpus all ubuntu:24.04 nvidia-smi
    ```
    2 つ目のコマンドでコンテナ内から GPU 情報が表示されれば `nvidia` プロファイルを利用できます。
- **Linux の場合**:
  - **Intel / AMD GPU を使う場合**: `/dev/dri` が認識されていること、および実行ユーザーに権限があることを確認します：
    ```bash
    ls -la /dev/dri
    sudo usermod -aG render,video,docker "$USER"
    # ※ 反映には一度ログアウトして再ログインが必要です
    ```
  - **NVIDIA GPU を使う場合**: NVIDIA 公式ドライバ（`nouveau` は不可）と **NVIDIA Container Toolkit** を導入し、Docker ランタイムを登録したうえで疎通確認を行います：
    ```bash
    sudo nvidia-ctk runtime configure --runtime=docker
    sudo systemctl restart docker
    nvidia-smi -L
    docker run --rm --gpus all ubuntu:24.04 nvidia-smi
    ```

---

## Step 2: Cloudflare 無料アカウントを作成する

1. [Cloudflare ダッシュボード](https://dash.cloudflare.com/) にアクセスし、無料アカウントを作成してサインインします。
2. 画面が英語の場合は、右上の言語メニューから **日本語** に切り替えられます。

---

## Step 3: 独自ドメインを購入する（Cloudflare Registrar）

他社で購入済みのドメインも利用できますが、**Cloudflare 上で直接購入するとドメインとトンネルの連携が自動で行われるため最も簡単** です。

1. Cloudflare ダッシュボードの左メニューから **ドメイン登録（Domain Registration）** ➔ **ドメインを登録（Register Domains）** を開きます。
2. 検索欄に希望するドメイン名（任意の英数字）を入力して検索します。末尾（`.com` や `.stream` など）ごとに **初年度価格** と **更新価格** が表示されます。

   > [!IMPORTANT]
   > **価格選びの注意点（必ず「更新価格」も確認してください）**:
   > - 初年度だけ安く、2 年目以降の更新費用が高くなるドメインがあります（例: `.fun`、`.online`、`.site` などでは更新価格が \$25〜\$30 以上になる場合があります）。
   > - コストを抑えたい場合は更新価格の安いものを選ぶのがおすすめです（価格は時期により変動します）:
   >   - **最安クラス目安**: `.bid` / `.date` / `.download` / `.loan` / `.men` / `.party` / `.stream` / `.trade` / `.win`（初年度 約 \$4 前後 / 更新 約 \$5 前後）
   >   - **`.top`**: 約 \$5 前後（※ 文字列によっては登録できない場合があります）

3. 購入したいドメインを **カートに追加** し、チェックアウトへ進みます。
4. 連絡先の入力画面が表示された場合は、案内に従って入力します（アカウントに未登録の場合のみ）:
   - **名（First Name）・姓（Last Name）**: ローマ字で入力（例: `Taro` / `Yamada`）
   - **電話番号**: 国番号 **`+81`**（日本）を選択して入力
   - **国・都道府県・市区町村・住所・郵便番号**: 案内に従って入力して保存（※ 登録情報は非公開設定で保護されます）
5. 支払いを確定すると登録が完了し、ドメインのステータスが **「アクティブ」** になります。

---

## Step 4: トンネルを作成して `TUNNEL_TOKEN` を取得する

1. [Cloudflare Zero Trust ダッシュボード](https://one.dash.cloudflare.com/) を開きます。
   - ※ 初めて開く場合は任意のチーム名（英数字）を入力し、プラン選択画面で **Free プラン（\$0）** を選んで初期設定を完了してください（\$0 でも支払い方法の確認を求められる場合があります）。
2. 左メニューの **Networks** ➔ **Tunnels** ➔ **Create a tunnel** をクリックします。
3. 任意のトンネル名（例: `tesroid`）を入力して作成します。
   - ※ 種別選択の画面が出た場合は **Cloudflared** を選択してください。
4. 作成直後に **「コネクタのインストール（Install connector）」** 画面が表示されます。画面内のコマンド（例: `cloudflared service install eyJh...`）の中から、**`eyJh...` で始まる長い文字列だけ** をコピーして控えます。これが **`TUNNEL_TOKEN`** です。

   > [!CAUTION]
   > - コマンド全体ではなく、**`eyJh...` 以降のトークン文字列のみ** をコピーしてください。
   > - **`TUNNEL_TOKEN` は外部に公開しないでください。** GitHub やスクリーンショットに含めないようご注意ください。
   > - コピーし忘れた場合は、後から **Networks** ➔ **Tunnels** で対象トンネルを開き、設定画面（コネクタのインストール手順）からいつでも再表示できます。

---

## Step 5: 公開 URL を設定する

トンネル作成画面に続いて、Tesroid にアクセスするための URL を設定します（後からトンネル詳細画面でも変更できます）。

1. **Public Hostname**（または **Published application routes**）の追加画面を開きます。
2. 以下のように入力して保存します:
   - **Subdomain**: `car`、`screen`、`cabin` など任意の文字（例: `https://<任意のサブドメイン>.example.stream`）。サービス名（`tesroid` など）をそのまま使うと、証明書の公開ログから見つけやすくなるため、自分で決めた名前を推奨します。購入したドメインそのもの（例: `https://example.stream`）で公開したい場合は **空欄** のままにします。
   - **Domain**: Step 3 で購入したドメイン（例: `example.stream`）を選択
   - **Service Type**: **`HTTP`**
   - **URL**: **`localhost:8080`**（または `http://localhost:8080`）
     > [!NOTE]
     > HTTP を指定するため、追加の TLS 検証設定（`No TLS Verify` 等）は不要です。
3. 保存すると「ルートが正常に追加されました」と表示され、公開用のアドレス設定が完了します。
4. （念のため）Cloudflare ダッシュボード側の **Network** 設定で **WebSockets** がオン（デフォルトでオン）になっていることを確認します。

> [!NOTE]
> この時点ではまだ Tesroid を起動していないため、トンネル一覧のステータスは **「非アクティブ（Inactive）」** と表示されますが正常です。次の Step 6 でコンテナを起動すると **「正常（HEALTHY）」** に変わります。

---

## Step 6: Docker Compose で Tesroid を起動する

Tesroid は単一の [`docker-compose.yml`](../docker-compose.yml) で全環境（Linux / Windows / NVIDIA / CPU）に対応しています。

> [!TIP]
> **`git` をインストールしていない環境の場合**: GitHub リポジトリ画面の右上 **「Code」➔「Download ZIP」** でアーカイブをダウンロードして任意のフォルダに展開するか、[`docker-compose.yml`](../docker-compose.yml) と該当 OS のスクリプト（[`scripts/install.ps1`](../scripts/install.ps1) または [`scripts/install.sh`](../scripts/install.sh)）を同じフォルダに保存して実行すれば `git` なしで導入できます。

### 方法 A: ワンショット導入スクリプトを使う場合（推奨）

展開したフォルダ（または `git clone` したリポジトリ直下）で OS に合わせたスクリプトを実行すると、GPU を自動判定して `.env` の `COMPOSE_PROFILES`（`vaapi` / `nvidia` / `cpu`）を設定し、コンテナを起動します。

- **Windows（Docker Desktop / PowerShell）**:
  ```powershell
  # 展開した Tesroid フォルダ（docker-compose.yml がある場所）へ移動して実行
  powershell -ExecutionPolicy Bypass -File scripts\install.ps1
  ```
- **Linux（Ubuntu / Debian 等）**:
  ```bash
  # 展開した Tesroid フォルダ（docker-compose.yml がある場所）へ移動して実行
  bash scripts/install.sh
  ```

### 方法 B: 手動で `.env` を作成して起動する場合

1. 展開した Tesroid フォルダへ移動します（[`docker-compose.yml`](../docker-compose.yml) だけ保存した空フォルダでも動作します）。
2. 同じフォルダに `.env` を作成し、環境に合わせて **`COMPOSE_PROFILES`** と Step 4 でコピーした **`TUNNEL_TOKEN`** を設定します（Quick Tunnel で試す場合は `TUNNEL_TOKEN=` のまま空欄）：
   - **`vaapi`**: Linux（Intel / AMD GPU）
   - **`nvidia`**: Linux（NVIDIA Container Toolkit 導入済み）/ Windows（Docker Desktop + NVIDIA GPU）
   - **`cpu`**: Windows（非 NVIDIA）/ GPU なし VPS

   - **PowerShell（Windows）の例**（BOM なし UTF-8 で `.env` を作成）:
     ```powershell
     $envText = @"
     COMPOSE_PROFILES=cpu
     TESROID_PORT=9001
     ENCODER_MODE=auto
     TUNNEL_TOKEN=eyJh...ここにコピーしたトークンを貼り付け
     "@ -replace "`r`n", "`n"
     [System.IO.File]::WriteAllText((Join-Path (Get-Location) ".env"), ($envText.TrimEnd() + "`n"), (New-Object System.Text.UTF8Encoding($false)))
     ```
   - **Bash（Linux）の例**:
     ```bash
     cat <<'EOF' > .env
     COMPOSE_PROFILES=vaapi
     TESROID_PORT=9001
     ENCODER_MODE=auto
     TUNNEL_TOKEN=eyJh...ここにコピーしたトークンを貼り付け
     EOF
     chmod 600 .env
     ```
   > [!TIP]
   > `LIBVA_DRIVER_NAME` と `VAAPI_DEVICE` は未指定のままでコンテナ起動時に自動判定されます（Intel Broadwell 以降: `iHD`、旧世代 Intel: `i965`、AMD Radeon: `radeonsi`）。

3. コンテナを起動します（初回起動時のみ Google Chrome を自動取得するため、数十秒〜1〜2 分かかります）：
   ```bash
   docker compose up -d
   docker compose logs -f
   ```
4. ヘルスチェックを確認します（Windows PowerShell では `curl.exe` を使用してください）：
   ```bash
   curl -s http://127.0.0.1:9001/api/health
   ```
   `/api/health` が `{"ok":true,...}` を返したら起動完了です（`encoder.backend` で `vaapi` / `nvenc` / `software` のどれが動作中か確認できます）。

---

## Step 7: 初回 PIN 設定とテスラ車載ブラウザでの接続

1. Cloudflare Zero Trust の **Tunnels** 一覧で、トンネルのステータスが **「正常（HEALTHY）」** になったことを確認します。
2. Step 5 で設定した URL（例: `https://example.stream` または `https://<任意のサブドメイン>.example.stream`）をブラウザで開きます。
3. 初回セットアップ画面（オンボードガイド Step 1 → 初期設定 Step 2）が表示されるので、**半角数字 4〜8 桁の PIN コード（0〜9 の数字のみ）**、タイムゾーン、サーバー負荷プリセット、およびクライアント負荷プロファイル（MCU3 向け標準 / MCU2 向け軽量）を設定します。
4. テスラ車載ブラウザで同じ URL を開き、PIN を入力して接続します。接続方法として **メインとして接続**（操作権を取得）／ **セカンダリとして接続**（2 台目）／ **後席待機モードで接続** から選べます。車載ディスプレイ単体での利用では「メインとして接続」で問題ありません。

---

## 更新方法（新しいバージョンが出たとき）

以下を実行すると、V2 系同士の更新ではログイン状態や PIN 設定を保持したまま最新イメージに更新できます：

> [!NOTE]
> **V0.8.0（V0.X 系）から V2 へ更新した場合**:
> 保存データ構造の刷新に伴い、更新後の初回アクセス時に「旧バージョン (V0.X) の保存データを検出しました」画面が自動表示されます。旧 PIN で初期化を承認するとコンテナが自動再起動し、オンボードガイドから安全に再設定できます（詳細は [docs/DEPLOYMENT.md](DEPLOYMENT.md)）。

```bash
docker compose pull
docker compose up -d --remove-orphans
```

> [!TIP]
> 旧バージョン（複数の `docker-compose.*.yml` ファイルに分かれていた構成）から移行する場合は、既存 `.env` への `COMPOSE_PROFILES` 追記などが必要です。手順は [docs/DEPLOYMENT.md](DEPLOYMENT.md#旧-compose-ファイル構成からの移行既存-v2-ユーザー向け) を参照してください。

---

## 関連ドキュメント

- **ローカルビルド・NAS 運用・PIN ロックアウト解除・VAAPI 診断**: [docs/DEPLOYMENT.md](DEPLOYMENT.md)
- **その他の公開方法（Caddy / Nginx / DuckDNS / VPS）**: [docs/NETWORK.md](NETWORK.md)
- [docs/WEBRTC.md](WEBRTC.md): WebRTC 経路での公開ガイド（Cloudflare Workers + Realtime TURN。フォークで試験提供）