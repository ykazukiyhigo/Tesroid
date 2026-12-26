# Tesroid

**Tesla-Optimized Self-Hosted Cloud Browser Streaming System**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

自宅サーバー（Linux / NAS / Windows Docker Desktop）上の Docker で動かした Google Chrome の画面と音声を、**テスラ車載ブラウザだけでそのまま視聴・タッチ操作できるセルフホスト型リモートブラウザ** です。

車に乗ったら純正ブラウザのブックマークを開くだけ。スマホを取り出したりテザリングを繋いだりする必要はなく、テスラのプレミアムコネクティビティ回線だけで、いつもの YouTube や動画サービスを車内ディスプレイで楽しめます。

<p align="center">
  <img src="docs/assets/hero-playback.jpg" alt="テスラ車載ブラウザでの動画再生と上部常設 HUD（LIVE 表示）" width="760" />
</p>

---

## 何ができるアプリなのか（Tesroid の魅力）

Tesroid は「車内で気楽に・クリーンに・安定して動画を観たい」というニーズに振り切って設計されています。

1. **セルフホスト費用以外は完全無料**
   - オープンソース（MIT ライセンス）として公開されており、アプリの利用料・月額サブスク・広告などは一切ありません。
   - 自宅の Linux PC・NAS・Windows PC（＋必要に応じて年数ドル程度の独自ドメイン等）の維持費だけでずっと使い続けられます。
2. **動画視聴に特化 ＆ 電波悪化に強いバッファリング対応**
   - テスラ車載ブラウザの「走行開始（D/Rレンジ）で動画が止まる」制約を回避し、同乗者が走行中も動画や Web コンテンツの視聴を継続できます（※1）。
   - トンネルや郊外など通信状況が悪化しやすいドライブ中でも再生が途切れにくいよう、**クライアント側最大 30 秒の先読みバッファリング＋サーバー側最大 10 秒の一時保持（合計最大 40 秒）＆ 自動追っかけ再生** に対応。10 秒を超える通信断ではサーバー側が自動で生成を一時停止して待機し、リアルタイムへ戻したいときは画面上の **`LIVE`** ボタンひとつで即座に最新位置へ同期できます。
   - 前席・後席モニターの同時視聴や、片手で押しやすいお気に入り切り替え・YouTube 専用検索バーなど、車内操作に最適化した専用 HUD を備えています。

   <img src="docs/assets/hud-buffer-gauge.png" alt="通信悪化時の 2 層バッファ表示（Local 5.3s / Server 5.1s）" width="460" />
   <br /><sub>▲ 通信遅延時の 2 層バッファ表示（水色: 端末側 Local バッファ / 橙色: サーバー側 Server バッファ）</sub>
3. **使うときの特別なアプリ起動や面倒な操作はゼロ**
   - スマートフォンで専用アプリを起動したり、画面ミラーリング／キャストを繋ぎ直したりする手間は一切不要です。
   - 車両の純正ブラウザから自分のサーバー URL を開いて PIN を入力すれば、数秒で前回の続きから視聴できます。
   - ブラウザを閉じて車から離れれば、サーバーは自動で省電力スリープ（CPU/GPU 負荷 0%）に入るため、サーバー側の管理操作もいりません。
4. **スマホの通信量を使わない（プレミアムコネクティビティのみで完結）**
   - スマホのテザリングや Wi-Fi 共有を使わず、車両の純正ブラウザと自宅サーバーが直接通信します。
   - スマートフォンのデータ通信量（ギガ）やバッテリーを消費せず、テスラの **プレミアムコネクティビティ（プレコネ）の通信のみ** で完結します。
5. **著作権や公衆送信権を侵害しない完全にクリーンな仕組み**
   - 動画の再配信や他者へコンテンツを公開する仕組みではなく、海賊版の配信も行いません。**自宅にある自分専用のブラウザ画面を、自分の車のディスプレイに映して操作する 1 対 1 のプライベートなリモート接続** であり、権利を侵害しないクリーンなソリューションです。
6. **YouTube 等のログイン情報をクラウドに出さない透明性**
   - 第三者のクラウドサーバーに Google / YouTube などのアカウント情報、Cookie、視聴履歴を預ける必要は一切ありません。
   - ログイン状態やブラウザ設定はすべて自分の手元のサーバー内（Docker ボリューム）だけで完結し、ソースコードもすべて公開されているため挙動が完全に透明です。接続時の PIN 認証や 10 回連続失敗時の自動緊急停止など、公開時のセキュリティ対策も備えています。

> [!NOTE]
> ※1 走行中の画面注視・操作はドライバー以外の同乗者のみが行ってください（詳細は末尾の「[安全運転に関する警告](#ライセンス--免責事項)」を参照）。

---

## どういう人に向いているのか

### こんな方におすすめです

- **上記の「Tesroid の魅力」に共感できる方**
  - 「怪しい外部サービスやサブスクには頼りたくない」「ログイン情報をクラウドに渡したくない」「法的にクリーンな形で、無料かつストレスなく車内で動画を観たい」という考え方に共感いただける方。
- **スマホのテザリングや毎回の接続操作から解放されたい方**
  - 乗車するたびにスマホを操作して画面を飛ばすのではなく、車載ディスプレイ単体・プレミアムコネクティビティ回線だけでサッと完結させたい方。
- **ある程度のネットワーク / サーバー知識があり、自分で試してみたい方**
  - 自宅の Linux マシン、ミニ PC、NAS、または Windows PC（Docker Desktop）などで Docker を動かしたり、Cloudflare Tunnel やリバースプロキシを使って自宅環境を HTTPS 公開したりする作業を試せる方（初心者向けの [かんたん導入ガイド](docs/QUICKSTART.md) も用意しています）。

### MCU2（Intel Atom 搭載車）でのデバッグ・最適化仲間を募集中

- 現状の Tesroid は **MCU3（AMD Ryzen 搭載車）** を中心に調整されており、Ryzen 環境では 30/60fps で快適に動作します。
- 一方で **MCU2（Intel Atom 搭載車）** では車載ブラウザ側の処理性能が厳しく、現状どうしても動作が重くなってしまう場面があります（軽量 2 秒バッファ設定などの対策は用意していますが、実車でのチューニングがまだ十分ではありません）。
- **「MCU2 の実車でデバッグログを取ったり、さらなる軽量化・最適化を一緒に手伝ってもいいよ！」という稀有なオーナー様・開発者の方** のご参加を心よりお待ちしています。Issue での動作報告や Pull Request での改善提案をぜひお寄せください。

---

## 車載ブラウザでの操作方法 & ログイン手順

車載ブラウザからサーバーの URL を開くと、フルスクリーン PIN 認証画面が表示されます。半角数字 4〜8 桁の PIN を入力して接続すると、そのまま自宅 Chrome の画面を利用できます。

テスラ車載ディスプレイ（15/17インチ）での快適な操作のために、画面上部に **常設 HUD（ヘッドアップディスプレイ）** を搭載しています。

```text
[ Top HUD ] ── [停止] [15ms / 60FPS] [LIVE] [60FPS] [2.0M] ── [YT検索] [キーボード] [戻る] [ホーム] [お気に入り] [設定]
  │
  ├── (YouTube 検索ボタンをタップで展開 ※YouTube 閲覧中のみ表示)
  │    [ YouTube 検索ドロワー ] ── [ 検索語 / URL 入力欄 ] [検索] [閉じる]
  │
  ├── (キーボードボタンをタップで展開)
  │    [ キーボードバー ] ── [ 入力欄 (テスラキーボード起動) ] [送信] [Enter] [BS] [Tab] [閉じる]
  │
  └── (お気に入りボタンをタップで展開)
       [ お気に入りドロワー ] ── [＋ 現在のページを追加] [編集 / 管理] [閉じる]
                              ── [YouTube (ホーム)] [Netflix] [ABEMA] ...
```

![YouTube 閲覧時の上部常設 HUD と専用検索アイコン表示](docs/assets/youtube-browse.jpg)
*▲ 固定幅の上部常設 HUD（YouTube 閲覧時は右側に専用検索ボタンを表示）*

### 1. 基本操作 (タッチ & ナビゲーション)
- **タップ / スワイプ**: 画面内の動画サムネイルやボタンを直接タップ。上下にスワイプすると慣性スクロールします。
- **戻る / ホーム**: ブラウザ履歴を戻る、またはお気に入りで「ホーム」に設定したサイトへ瞬時にジャンプします（初期設定は YouTube）。
- **YouTube 専用検索ボタン**: YouTube 閲覧中のみ HUD 右側先頭に虫眼鏡アイコンが表示され、タップすると検索ドロワーが展開して車載キーボードから検索語や URL を直接送信できます。他サイト閲覧時は自動的に非表示になります。
- **LIVE ボタン**: ネットワーク一時途絶時の追っかけ再生バッファをスキップし、最新の低遅延ライブ配信へ強制同期します。
- **画質・レート切替**: `24 / 30 / 60 FPS`（軽量プロファイル時は `24 / 30 FPS`）、`0.25M 〜 2.0M` ビットレートをワンタップで切り替え可能です。
- **先行バッファ深度 / 音質調整・完全リセット（設定ボタン）**: 走行環境に合わせて先行バッファ（オフ〜最大 30 秒）や音声ビットレート（128k〜320k）を調整でき、設定の「一般・配信」タブ最下部から保存データを完全リセットしてオンボードガイドからやり直すことも可能です。

![設定モーダル「一般・配信」タブ（タッチ専用ピッカー・即時反映・VAAPI 状態表示）](docs/assets/settings-console.jpg)
*▲ 設定・管理コンソール「一般・配信」タブ（すべての項目がタッチ専用ピッカー・即時反映に対応）*

### 2. お気に入り機能・ホーム設定の使い方
上部 HUD の **お気に入りボタン（星アイコン）** から、映像配信サービスやよく使うサイトへ 1〜2 タップで切り替えられます。

- **サイト切り替え**: お気に入りドロワーを開き、登録済みのサイトボタンを押すと即座に移動し、ドロワーは自動で閉じます。
- **閲覧中のページをお気に入りに追加**: ドロワー上部の **「＋ 現在のページを追加」** をタップすると、現在開いているページのタイトルと URL がそのまま登録されます。
- **お気に入りの編集・並び替え・ホーム変更**:
  - ドロワーの **「編集 / 管理」**（または HUD 右端の設定ボタン ➔ **「ブラウザ」タブ**）から管理画面を開きます。
  - サイトの追加・編集・削除・上下の並び替え、**「ホームに設定」** の切り替え、**「初期プリセットに戻す」** が行えます。
  - 設定内容はサーバー側（`/data/settings.json`）に保存されるため、スマホや PC から事前登録したお気に入りをそのまま車内で利用でき、コンテナ起動時の初期ページも「ホーム」に設定したサイトと連動します。
- **グローバル／サイト別 User-Agent（UA）設定**:
  - 設定の **「ブラウザ」タブ** から、全サイト共通のグローバル UA（標準・Windows・Android・任意に追加できるカスタムプリセット最大 20 件）と、お気に入りサイト別の個別 UA を表示名から選択できます（既定プリセットの TVer には標準で Windows UA が割り当てられています）。
  - 変更は Chrome を再起動せず CDP 経由で即時反映され、別サイトへ遷移した際も対象サイトの UA へ自動で切り替わります。

![お気に入りドロワーのワンタップ切り替えグリッド](docs/assets/favorites-drawer.jpg)
*▲ お気に入りドロワー（1〜2 タップで動画サイトへ切り替え・現在ページ登録が可能）*

### 3. Google / YouTube へのサインイン手順（文字入力方法）
テスラ車載ブラウザでは、映像キャンバスを直接タップしても車載キーボードが起動しない仕様となっています。サインインや検索は以下の手順で行ってください：

1. 画面上の **「Sign in (ログイン)」** ボタンをタップして Google ログイン画面を開きます。
2. 上部 HUD の **キーボードボタン** をタップして、キーボード入力バーを展開します。
3. 入力バーのテキスト欄をタップすると、**テスラ車載のソフトウェアキーボードが起動** します。
4. メールアドレスを入力し、**「送信」**（または **「Enter」**）を押すと、画面内の入力欄へ即座に入力されます。
5. **「次へ (Next)」** を押してパスワード入力画面へ進みます。
   > [!NOTE]
   > **パスキー（Passkey）が有効なアカウントの場合**:
   > 通常の Chrome では操作不能なパスキー選択ダイアログが出現しますが、Tesroid はこれを自動抑止します。画面内に **「別の方法を試す」** または **「パスワードを入力」** が表示されますので、パスワードを入力してサインインを完了してください。
6. パスワードも同様にキーボードバーから入力して **「Enter」** を押せばサインイン完了です。ログイン状態は永続化ボリュームに保存され、次回以降は自動ログインされます。

---

## 動作要件

- **アーキテクチャ**: `x86_64` (`amd64`) 専用（ARM64 / Raspberry Pi 等は非対応）
- **OS**: Linux (`Ubuntu / Debian / TrueNAS SCALE` 等)、Windows 10 / 11（Docker Desktop for Windows / WSL2 バックエンド）
- **メモリ / ソフトウェア**: 2 GB 以上推奨 / Docker Engine 24.0+ & Docker Compose v2.0+
- **ネットワーク**: テスラ車載ブラウザ接続には **公的 CA による HTTPS (SSL/TLS)** が必須（[docs/NETWORK.md](docs/NETWORK.md)）
- **車両環境**: MCU3（AMD Ryzen 搭載車）推奨。MCU2（Intel Atom 搭載車）は実験的サポート（デバッグ・最適化協力者を募集中）

### GPU / エンコーダ対応状況

Tesroid は単一の [`docker-compose.yml`](docker-compose.yml) で 3 つのプロファイル（`vaapi` / `nvidia` / `cpu`）を提供し、環境に応じて最適なエンコーダ（`ENCODER_MODE=auto`）を選択します。

| GPU / 環境 | プロファイル | 方式 / ドライバ | 状況 | 備考 |
| :--- | :--- | :--- | :---: | :--- |
| **Intel iGPU (Broadwell 以降)** | `vaapi` | `iHD` (VAAPI) | 動作確認済み | UHD 630 / 600（Celeron J4125）/ UHD 24EUs（Intel N100 / N150）等で 1280x720@30/60fps 安定動作 |
| **旧世代 Intel iGPU (Haswell 以前)** | `vaapi` | `i965` (VAAPI) | 動作確認済み | Core i5-4590 (HD Graphics 4600 / Proxmox Ubuntu VM) で確認。`vainfo` で自動選択 |
| **AMD Radeon (Linux)** | `vaapi` | `radeonsi` (VAAPI) | 動作確認済み | RX 9070 XT 等 (Ubuntu 24.04 Mesa 25.2.x) で検証済 |
| **NVIDIA GPU (Linux / Windows WSL2)** | `nvidia` | `h264_nvenc` (NVENC) | 実装済み（v2.x 検証中） | v0.x で RTX 4060 Laptop 動作確認済。v2.x では一部環境（eGPU 等）で黒画面報告あり。不可時は `libx264` へ自動降格（`cpu` へ切替可） |
| **Windows (非 NVIDIA) / VPS / GPU なし** | `cpu` | `libx264` (Software) | 動作確認済み | Windows 11 Docker Desktop（Ryzen 7 5800X + RX 9070 XT / RTX 4060 Laptop 等）で 30fps 実用動作。VPS は 2〜4 vCPU 推奨 |

#### コミュニティ動作確認済み環境（実機報告）

フォーラムや Issue で動作報告をいただいた代表的な環境です（いずれも `x86_64`）：

| 環境・機種 | CPU / GPU | OS / Docker 環境 | エンコーダ | 備考 |
| :--- | :--- | :--- | :--- | :--- |
| **UGREEN NASync DXP2800** | Intel N100 / UHD Graphics 24EUs (RAM 8GB) | Debian 12 / UGREEN Docker | VAAPI (`iHD`) | 1280x720@30fps リアルタイム動作（MCU3 で快適） |
| **QNAP TS-453D** | Intel Celeron J4125 / UHD Graphics 600 (RAM 16GB) | QTS / Container Station | VAAPI (`iHD`) | Model Y (Juniper) 前席・後席モニター動作確認 |
| **省電力ミニ PC** | Intel N150 (RAM 16GB) | Debian（Home Assistant 兼用） | VAAPI (`iHD`) | 導入・動画再生動作確認 |
| **自作 / 仮想化ホスト** | Core i5-4590 / HD Graphics 4600 (Haswell) | Proxmox + Ubuntu VM | VAAPI (`i965`) | GPU パススルーで H.264 HW エンコード確認 |
| **Windows 11 PC / ノート** | Ryzen 7 5800X / Ryzen 7 7735HS / DeskMini B760 等 | Windows 11 Docker Desktop (WSL2) | `libx264` (`cpu`) | ソフトウェアエンコードで 30fps 実用動作 |

#### NVIDIA GPU を使用する場合の事前準備

`nvidia` プロファイル（`h264_nvenc`）を利用するには、起動前にホスト環境側で以下が準備されている必要があります（非対応・未設定時は `ENCODER_MODE=auto` で `libx264` へ自動フォールバックします）：

- **Windows 10 / 11（Docker Desktop for Windows）**:
  - NVENC 対応の NVIDIA GPU ＋ 最新の **Windows 用 NVIDIA 公式ドライバ**（Game Ready / Studio）
  - Docker Desktop の **Settings ➔ General ➔ `Use the WSL 2 based engine`** が有効（Linux コンテナモード）。※ Windows Docker Desktop では **NVIDIA Container Toolkit の手動導入や別途 WSL2 Linux ディストリビューションの導入は不要** です。
- **Linux（Ubuntu / Debian 等）**:
  - NVENC 対応の NVIDIA GPU ＋ **Linux 用 NVIDIA 公式ドライバ**（`nouveau` は不可）
  - **NVIDIA Container Toolkit** を導入し、Docker に `nvidia` ランタイムを登録：
    ```bash
    sudo nvidia-ctk runtime configure --runtime=docker
    sudo systemctl restart docker
    ```
- **事前確認コマンド（Windows PowerShell / Linux 共通）**:
  ```bash
  nvidia-smi -L
  docker run --rm --gpus all ubuntu:24.04 nvidia-smi
  ```
  具体的な準備手順は [docs/QUICKSTART.md](docs/QUICKSTART.md#step-1-docker-gpu-環境を確認する)、コンテナ内の NVENC 診断および黒画面時の切り分けは [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#3-vaapi-エンコーダバックエンドの動作診断) を参照してください。

> [!NOTE]
> Windows PC はスリープや Windows Update で接続が途切れやすいため、24 時間常時稼働には Linux / NAS を推奨します。

---

## クイックスタート (Docker Compose)

公開済みイメージ（`ghcr.io/ranasgenoa/tesroid:latest`）と **Cloudflare Tunnel（`TUNNEL_TOKEN`）** を使うことで、**ビルド不要・ポート開放不要・SSL 証明書の手動取得なし** で最短構築できます（初回起動時にコンテナが Google Chrome を自動取得します）。

> [!TIP]
> Cloudflare の登録〜独自ドメイン取得（または完全無料で試せる Quick Tunnel）〜起動までを一通り行う場合は、**[かんたん導入ガイド (docs/QUICKSTART.md)](docs/QUICKSTART.md)** をご覧ください。`git` をインストールしていない環境でも `curl` で必要ファイルだけ取得して始められます。

- **方法 A: 自動判定スクリプト（おすすめ・GPU を意識せず 1 コマンド導入）**
  [`docker-compose.yml`](docker-compose.yml) を配置したフォルダで以下を実行すると、GPU を自動判定して `.env`（`COMPOSE_PROFILES` / `ENCODER_MODE=auto`）を生成・起動します（`git` 不要の取得コマンドを含む詳細手順は [docs/QUICKSTART.md](docs/QUICKSTART.md#step-6-docker-compose-で-tesroid-を起動する)）：
  - **Windows (PowerShell)**: `powershell -ExecutionPolicy Bypass -File scripts\install.ps1`（[`scripts/install.ps1`](scripts/install.ps1)）
  - **Linux (Ubuntu / Debian 等)**: `bash scripts/install.sh`（[`scripts/install.sh`](scripts/install.sh)）
- **方法 B: 手動で `.env` を書いて起動する場合**
  [`docker-compose.yml`](docker-compose.yml) を取得し、`.env` に `COMPOSE_PROFILES`（`vaapi` / `nvidia` / `cpu`）と `TUNNEL_TOKEN` を設定して `docker compose up -d` を実行します。
- **NAS の Docker GUI（UGREEN NAS / QNAP Container Station / Portainer 等）の場合**
  GUI に Compose YAML を貼り付けて運用する場合は、環境変数に `COMPOSE_PROFILES=vaapi` を指定するか、[docs/DEPLOYMENT.md の NAS GUI 向け手順](docs/DEPLOYMENT.md#3-nas-環境ugreen--qnap--truenas-scale-等でのデプロイ) の最小 YAML 例をご利用ください。

### 高度なセットアップ（ローカルビルド・自前リバースプロキシ・NAS 運用向け）

ソースコードからのローカルイメージビルド、NAS 環境（UGREEN / QNAP / TrueNAS SCALE）での構築、ローカルメディア再生（`ALLOW_FILE_URL`）、Caddy / Nginx / DuckDNS / VPS を用いた公開構成については、以下の詳細ガイドを参照してください：
- **デプロイ・NAS GUI / TrueNAS・ローカルメディア・トラブルシューティング**: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)
- **外部公開・リバースプロキシ（Caddy / Nginx / DDNS 分離構成 / Quick Tunnel）**: [docs/NETWORK.md](docs/NETWORK.md)

> [!IMPORTANT]
> 本リポジトリの `Dockerfile` からビルドした Google Chrome 同梱イメージは、Google Chrome の利用規約に基づきパブリックレジストリへ再配布しないでください。配布済みの `ghcr.io/ranasgenoa/tesroid:latest` は Chrome 非同梱のベースイメージであり、ユーザー環境での初回起動時に公式パッケージを取得します。

### 主要な環境変数 (`.env`)

| 変数名 | デフォルト値 | 説明 |
| :--- | :--- | :--- |
| `COMPOSE_PROFILES` | `cpu` | 使用する GPU プロファイル（`vaapi`: Linux Intel/AMD / `nvidia`: Linux・Windows WSL2 NVIDIA / `cpu`: デバイス指定なし） |
| `TESROID_PORT` | `9001` | ホスト側に公開する HTTP / WebSocket ポート |
| `ENCODER_MODE` | `auto` | エンコーダ動作モード（`auto`: NVENC → VAAPI 優先・不可時 `libx264` 自動フォールバック / `nvenc` / `vaapi` / `software`） |
| `VAAPI_DEVICE` | *(自動検出)* | 使用する VAAPI レンダーノード（未指定時は `/dev/dri/renderD*` を走査し Intel/AMD を優先選択） |
| `LIBVA_DRIVER_NAME` | *(自動判定)* | VAAPI ドライバ名（空欄または `auto` で自動判定。手動指定: `iHD` / `i965` / `radeonsi`） |
| `TUNNEL_TOKEN` | *(空)* | Cloudflare Tunnel コネクタ用トークン（設定時は内蔵 `cloudflared` を自動起動） |
| `ALLOW_FILE_URL` | `false` | コンテナにマウントしたローカルメディア / HTML プレイヤー向けに `file://` URL を許可するか（`true` / `1` で有効化） |
| `SIGNAL_URL` / `SIGNAL_HOME_SECRET` | *(空)* | WebRTC 経路のシグナリング接続先と自宅の共有シークレット（[docs/WEBRTC.md](docs/WEBRTC.md) のインストーラが設定。空なら WebRTC 経路は無効） |
| `TESROID_WEBRTC_DIAGNOSTICS` | `false` | WebRTC 経路の診断記録（車の画面の接続経過・30 秒ごとの回線の状態） |
| `TESROID_LOG_DIR` | *(空)* | 構造化ログを日ごとのファイルにも保存するディレクトリ（14 日分） |

---

## 外部公開 & テスラ車載ブラウザ接続

テスラ車載ブラウザ（Chromium）のセキュリティ仕様により、`WebCodecs API` は **セキュアコンテキスト（HTTPS）** でのみ有効化されます（非暗号化 HTTP や自己署名証明書では動作しません）。

環境に応じた推奨構築手順と設定テンプレートは **[docs/NETWORK.md](docs/NETWORK.md)** を参照してください：

- **Cloudflare Tunnels (推奨・ポート開放不要)**: CGNAT 回線や自宅ルーターのポート開放なしで安全に HTTPS/WSS 公開
- **Cloudflare Workers + WebRTC（フォークで試験提供）**: 映像を Tunnel（CDN）に通さず、WebRTC と Cloudflare Realtime TURN で届ける方法。車は短い URL を開いて 6 桁コードを管理用スマホで承認するだけ。Linux + Docker 向けインストーラ付き → **[docs/WEBRTC.md](docs/WEBRTC.md)**
- **Caddy / Nginx リバースプロキシ**: 独自ドメイン + Let's Encrypt 自動証明書取得と低遅延設定（`proxy_buffering off`）
- **クラウド VM / VPS**: ファイアウォール（UFW）とリバースプロキシの組み合わせ

### PC ブラウザでのローカル検証
LAN 内の別 PC から HTTPS 構成前に動作テストを行う場合は、付属のローカルプロキシを使用することで `http://localhost:9001`（セキュアコンテキスト扱い）として検証できます：

```bash
TARGET_HOST=<DOCKER_HOST_IP> npm run proxy
```

---

## アーキテクチャ & 技術的な特徴

```text
[ Tesla In-Car Browser (Client) ]
        │  HTTPS / WSS (Port 443 via Reverse Proxy / Cloudflare Tunnel)
        │  - WebCodecs VideoDecoder -> <canvas> zero-copy rendering
        │  - Web Audio API (Opus low-latency playback & A/V sync)
        ▼
[ Docker Host (Linux / VPS / NAS / Windows Docker Desktop) ]
  └── [ Container: tesroid (Ubuntu 24.04 / Single Container) ]
        ├── GPU Passthrough : /dev/dri (Intel / AMD VAAPI) or NVIDIA NVENC
        ├── Virtual Display : Xvfb (:99) + Openbox (undecorated window)
        ├── Virtual Audio   : PulseAudio (unix:/tmp/pulse-socket, virtual_sink)
        ├── Cloud Browser   : Google Chrome Stable (CDP Page Script Injection)
        ├── Media Encoder   : FFmpeg (x11grab -> h264_nvenc / h264_vaapi / libx264 + libopus)
        └── Streaming Server: Node.js Fastify (Multiplexed WS + CDP Touch Bridge)
```

<details>
<summary>技術的な実装詳細（WebCodecs / VAAPI / CDP タッチ / 省電力制御など）</summary>

1. **Dレンジ走行中のブラックアウト完全回避 (Canvas2D + WebCodecs)**
   - テスラ車載 OS は走行開始（D/Rレンジ投入）時にブラウザ内のすべての `<video>` 要素を強制停止します。
   - Tesroid は `<video>` タグを一切使用せず、単一 WebSocket から受信した H.264 ストリームを **WebCodecs API (`VideoDecoder`)** でデコードし、**HTML5 `<canvas>`** に直接描画します（サーバー側での AVCC 事前パッキングによりクライアント側のメモリ負荷と GC を最小化）。
2. **FFmpeg VAAPI ハードウェアエンコード ＆ `libx264` 自動フォールバック**
   - **映像デコード・描画**: コンテナ内の Google Chrome は `--disable-gpu` により描画・デコードともソフトウェアへ固定します（Xvfb 仮想画面での安定性のため、GPU プロセスの連続クラッシュ cascade を回避）。ハードウェア アクセラレーションは FFmpeg による出力ストリームのエンコード側に適用されます。
   - **映像・音声エンコード**: FFmpeg が X11 仮想画面を直接キャプチャし、`h264_vaapi`（ゼロ遅延）+ `libopus`（20ms 低遅延フレーム）でリアルタイム配信。ハードウェアエンコード（VAAPI / NVENC）が利用できない環境では `ENCODER_MODE=auto` により自動的に `libx264`（既定 `-preset veryfast -tune zerolatency`）へフォールバック。
3. **CDP ネイティブ静電容量タッチ & 慣性スクロール**
   - Chrome DevTools Protocol (`Input.dispatchTouchEvent`) により Blink エンジンへ直接マルチタッチイベントを注入し、滑らかな慣性スクロールと正確なタップ操作を実現。
4. **車載ソフトウェアキーボード対応 & WebAuthn 抑止**
   - `<canvas>` タッチで OS キーボードが開かないテスラ車載ブラウザ向けに、HUD の DOM `<input>` から CDP (`Input.insertText`) で文字を注入します。
   - パスキー設定済み Google アカウントのログイン時に操作不能になる Chrome ネイティブダイアログも自動抑止し、パスワード入力へ安全にフォールバックさせます。
5. **省電力オートスリープ & 即時レジューム (`SIGSTOP` / `SIGCONT`)**
   - クライアント切断後、一定時間経過で Chrome プロセスツリーを `SIGSTOP` で自動凍結し、CPU/GPU 使用率を 0% に下げる。再接続時に `SIGCONT` でミリ秒単位で復帰します。
6. **フルスクリーン PIN 認証 & 自動ロックアウト**
   - 外部公開時のブルートフォース攻撃を防ぐため、**10回連続で PIN を誤入力した時点でサーバープロセスを即座に緊急停止（`exit 1`）** します。
7. **ブラウザプロファイルの永続化 (`/data/chrome-profile`)**
   - `/data/chrome-profile` は Docker ボリュームとして永続化されるため、コンテナ再起動後もログイン状態や Cookie が保持されます（初期化手順・V0.X からのアップグレード案内は [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) を参照）。

詳細仕様は [docs/OPTIMIZATION_KNOWLEDGE.md](docs/OPTIMIZATION_KNOWLEDGE.md) を参照してください。

</details>

> [!NOTE]
> **V0.8.0（V0.X 系）から V2 へアップグレードする場合**:
> V2 では設定ファイル（`settings.json`）とブラウザプロファイル（`chrome-profile`）の構造が刷新されています。旧データを保持したまま V2 へ更新すると起動時に自動で初期化確認画面が表示され、旧 PIN で承認すると非互換データを安全に削除してコンテナを再起動し、初回オンボードガイドから再設定できます（詳細は [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)）。

---

## 開発・テストコマンド

```bash
# 依存パッケージのインストール（npm workspaces 一括）
npm install

# リント・フォーマット・厳格型チェック (Biome + tsc)
npm run check

# 単体テスト・結合テスト・ガードレールテストの実行 (Vitest)
npm test

# フロントエンド & バックエンドのビルド確認
npm run build

# ローカルコンテナのビルド & 起動（プロファイルは環境に合わせて vaapi / nvidia / cpu を選択）
docker build --build-arg INSTALL_CHROME=true -t ghcr.io/ranasgenoa/tesroid:latest .
COMPOSE_PROFILES=vaapi docker compose up -d --remove-orphans
```

---

## ドキュメント一覧

- **[docs/QUICKSTART.md](docs/QUICKSTART.md)**: かんたん導入ガイド（Cloudflare 登録〜ドメイン購入〜Docker Compose ＋ `TUNNEL_TOKEN` 起動）
- **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**: 高度なデプロイメント・運用・保守ガイド（ローカルビルド / NAS / ロックアウト解除 / VAAPI 診断）
- **[docs/NETWORK.md](docs/NETWORK.md)**: 外部公開 & ネットワーク設定詳細ガイド（Cloudflare Tunnel 技術仕様 / Caddy / Nginx / VPS）
- **[docs/WEBRTC.md](docs/WEBRTC.md)**: WebRTC 経路での公開ガイド（Cloudflare Workers + Realtime TURN、インストーラ、端末登録、費用、既知の問題。フォークで試験提供）
- **[CONTRIBUTING.md](CONTRIBUTING.md)**: コントリビューション・ブランチ運用 & バージョニングガイド
- **[docs/OPTIMIZATION_KNOWLEDGE.md](docs/OPTIMIZATION_KNOWLEDGE.md)**: 描画最適化・ヒステリシス制御・CDP ネイティブタッチ技術仕様書
- **[AGENTS.md](AGENTS.md)**: 開発者・コントリビューター・AI エージェント向け設計ガイド
- **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)**: サードパーティライセンス表記および再配布に関する注意事項

---

## ライセンス & 免責事項

本プロジェクトのソースコードは **[MIT License](LICENSE)** の下で公開されています。サードパーティ製ライブラリおよびビルド時に取得される外部パッケージのライセンスについては [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) をご確認ください。

- **商標に関する免責事項**: "Tesla" は Tesla, Inc. の登録商標です。"Google Chrome" および "YouTube" は Google LLC の商標です。本プロジェクトは独立したオープンソースプロジェクトであり、Tesla, Inc. および Google LLC とは一切関係ありません（非公式・非提携）。
- **安全運転に関する警告**: 走行中のドライバーによる画面注視やタッチ操作は大変危険であり、各国の道路交通法により禁止されています。走行中の操作・視聴は必ず同乗者のみが行い、ドライバーは常に安全運転に専念してください。本ソフトウェアの使用により生じたいかなる損害・事故についても開発者は一切の責任を負いません。
