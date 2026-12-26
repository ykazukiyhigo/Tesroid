# WebRTC 経路での公開ガイド（Cloudflare Workers + Realtime TURN）

> [!NOTE]
> この経路はフォーク `ykazukiyhigo/Tesroid` のブランチ `feat/webrtc-signaling` で試験的に提供しているものです。上流の Tesroid にはまだ含まれていません。既存の Cloudflare Tunnel 方式（[QUICKSTART](QUICKSTART.md) / [NETWORK](NETWORK.md)）はそのまま使えます。この経路は、それと並ぶもう一つの公開方法です。

仕様は [仕様 11（シグナリング Worker）](specs/11-webrtc-signaling.md)・[仕様 12（WebRTC 経路）](specs/12-webrtc-transport.md)・[仕様 13（インストーラ）](specs/13-remote-installer.md) にあります。

## 1. この方法の位置づけ

| | Cloudflare Tunnel 方式 | WebRTC 経路（この文書） |
| :--- | :--- | :--- |
| 映像の通り道 | 公開ホスト名・Tunnel（CDN）を通る | WebRTC DataChannel。Cloudflare Realtime TURN が中継する（条件がそろえば直結） |
| Cloudflare が受け持つもの | 映像を含むすべての通信 | 接続の待ち合わせ（Workers）、端末登録、TURN 用の鍵の発行 |
| 自宅のポート開放 | 不要 | 不要（自宅は外向きにつなぐだけ） |
| 車で開く URL | 公開ホスト名 | 公開ホスト名（Workers）。長いトークンは不要 |

- Tunnel の公開ホスト名で動画を流すと、Cloudflare の CDN 規約（動画配信の扱い）に当たるおそれがあります。この経路では、映像は CDN を通らず、メディア中継専用のサービス（Realtime TURN）を通ります。CDN の条項の対象ではない、というのがこの構成の考え方です（Cloudflare が個別に許可したものではありません）。
- テスラのプレミアムコネクティビティは Symmetric NAT のため、P2P（直結）はほぼ成立しません。**本線は TURN 中継**です。自宅 Wi-Fi やテザリング・モバイル Wi-Fi のときは、直結になることがあります。画面上のバッジで経路（P2P / TURN）を確認できます。
- 映像は車と自宅のあいだで暗号化（DTLS）されており、中継しても中身は見えません。

## 2. 前提条件

- **自宅側**: Linux x86_64、Docker Engine と Docker Compose v2、`git`、`curl`。ホストに Node.js や Cloudflare の CLI を入れる必要はありません（すべてコンテナの中で動きます）。
  - **Windows は現時点で未対応**です（[仕様 13 §6](specs/13-remote-installer.md#6-要確認事項)）。
- **Cloudflare アカウント**（無料プランで可）。
- **車両側**: 車載ブラウザの WebCodecs は公的 CA の証明書による HTTPS でしか動きません。Workers の公開 URL（独自ドメイン、または workers.dev）は Cloudflare の証明書で HTTPS になるので、追加の作業はいりません。
- **管理用スマホ**（iPhone の Safari で確認）。車の登録の承認と、端末の管理に使います。

## 3. ドメインの扱い

インストーラは、車で開く URL のドメインを最初に尋ねます。

- **Cloudflare で管理しているゾーンのサブドメインを指定する（推奨）**: 例 `tv.example.com`。車で打ち込む URL が短くなります。デプロイ時に Cloudflare がそのホスト名を Worker に割り当て、DNS レコードを作ります。指定したホスト名にすでに別の DNS レコード（Tunnel の CNAME など）があると、割り当てに失敗します。
  - ドメインを指定したときは、workers.dev の URL は**無効**になります。workers.dev の URL も併用したい場合は、`signaling/.env` に `TESROID_WORKERS_DEV=true` を書くか、実行前に環境変数で渡してください。その場合も、車で開く URL と自宅が使う接続先は、指定したドメインのほうです。
- **空欄にする**: workers.dev の URL（`https://<Worker 名>.<アカウントのサブドメイン>.workers.dev`）を使います。アカウントに workers.dev のサブドメインがまだない場合、インストーラは理由を表示して止まります。ダッシュボードで「Workers & Pages」を一度開いてサブドメインを作ってから、もう一度実行してください。URL が長くなるので、車での入力が手間になります。

一度決めたドメインは `signaling/.env` の `TESROID_WORKER_DOMAIN` に保存されます。変えたいときは、そのファイルを直してから再実行します。

## 4. インストーラで導入する

```bash
git clone -b feat/webrtc-signaling https://github.com/ykazukiyhigo/Tesroid.git
cd Tesroid
scripts/install-remote.sh
```

インストーラ（[`scripts/install-remote.sh`](../scripts/install-remote.sh)）は次の順に進みます。

1. **準備**: シグナリング用の道具コンテナを作ります。
2. **車に配る画面のビルド**: Node 22 のコンテナでクライアントをビルドします。
3. **Cloudflare**
   - ドメインを尋ねます（初回だけ。§3）。
   - Cloudflare へのログイン: 表示された URL をスマホなどで開き、コードを入れて承認します（**5 分以内**）。
   - TURN キーを作ります（`cf realtime turn keys create`）。アカウントで初めて Realtime を使う場合、Cloudflare が利用開始の同意や支払い方法の登録を求めることがあります。そのときインストーラは理由を表示して止まります。ダッシュボードで内容を確かめてから、もう一度実行してください。**インストーラは課金に関わる操作をしません。**
   - シグナリング Worker をデプロイします（シークレットはファイルで渡し、コマンドラインに載せません）。
4. **自宅の Tesroid**: 同じチェックアウトから Tesroid のイメージをビルドして起動します。Worker の画面と自宅のサーバーの版がそろいます。Chrome は初回起動時に取得するので、初回は数分かかります。直下の `.env` がなければ、[`scripts/install.sh`](../scripts/install.sh) の生成処理で作ります（ホスト側ポートなどを尋ねます）。
5. **PIN**: 4〜8 桁の数字を 2 回入力します（表示されません）。
6. **管理用スマホ**: 端末に QR コードと URL が表示されます。iPhone のカメラで読み取り、Safari で開くと、そのスマホが管理用として登録されます（**10 分有効・1 回だけ**）。
   - 共有メニューの「ホーム画面に追加」で置いておくと、すぐ開けます。
7. 最後に、Cloudflare からログアウトします。

### オプション

| オプション | 内容 |
| :--- | :--- |
| （なし） | 導入。もう一度実行すると、同じ URL・同じ鍵のまま更新する |
| `--invite` | 管理用スマホの QR コードを出し直す（スマホを替えた・期限が切れたとき） |
| `--keep-login` | 終わったあとも Cloudflare のログインを残す |
| `--uninstall` | 後始末（§10）。`--purge` を付けると永続データも消す |
| `-h`, `--help` | 使い方を表示する |

### 端末がないときに使う環境変数

| 環境変数 | 内容 |
| :--- | :--- |
| `TESROID_WORKER_DOMAIN` | 初回のドメイン（空欄なら workers.dev） |
| `TESROID_SETUP_PIN` | PIN（4〜8 桁の数字）。未設定で端末もないときは、PIN の設定を飛ばす（車で最初に開いたときのセットアップ画面で決める） |
| `TESROID_CONFIRM_WORKER` | `--uninstall` の確認に使う Worker 名 |
| `TESROID_WORKERS_DEV` | `true` で workers.dev の URL も有効にする（§3） |

### 作られるファイル

いずれも権限 `0600` で、Git の対象外です。中身（トークン・鍵）を他人に渡さないでください。

| ファイル | 中身 |
| :--- | :--- |
| `signaling/.env` | Worker 名、ドメイン、公開 URL |
| `signaling/.secrets.env` | ペアリングトークン、自宅の共有シークレット、TURN キー |
| `.env`（直下） | 既存の設定に加えて `SIGNAL_URL`・`SIGNAL_HOME_SECRET`・`TESROID_IMAGE` |

## 5. 車での初回接続と端末の管理

**車での手順**（運転中は操作しないでください）

1. 車内ブラウザで `https://tv.example.com/`（自分のドメイン）を開く。
2. 画面に大きな 6 桁のコードが出る（5 分有効）。
3. 管理用スマホの管理画面（`https://tv.example.com/pair/admin/`）に、同じコードの登録待ちが出る。**数字が同じか確かめてから**「承認する」を押す（数字の入力はいりません）。
4. 車の画面が自動で Tesroid に切り替わる。初回だけ PIN を入れる。
5. 次からは URL を開くだけで入れる。

**管理画面でできること**（`/pair/admin/`）

- 登録済みの端末の一覧（登録日・最終利用日）
- 名前の変更
- 「PIN なしで入れる」の ON / OFF（端末ごと）
- 「解除する」: その車をすぐ切断し、登録を消す。もう一度使うには、承認からやり直す。

画面左上の停止ボタンで止めたあと、PIN 画面の「PIN なしで接続」で再開できます。

## 6. 安全の考え方

- **URL を知られても使えない**: 入れるのは管理用スマホで承認した端末だけです。
- **PIN を残している理由**: 修理や点検で車を預けると、他人が車内ブラウザに触れます。預ける前に、管理画面で「PIN なしで入れる」を OFF にしてください（PIN が必要に戻ります）。すぐ止めたいときは「解除」してください。
- **PIN 省略には鍵が 2 つ要る**: Cloudflare 側の登録 Cookie と、自宅の Tesroid が発行する記憶トークン。どちらも JavaScript から読めない Cookie（HttpOnly）です。自宅に保存するのは記憶トークンのハッシュだけです。
- **PIN を変えると**、記憶済みの車はすべて無効になり、次は PIN が必要です。

## 7. 費用の目安

- Cloudflare Realtime の TURN は、**月 1,000 GB まで無料（SFU と共通の枠）、超過分は $0.05/GB** です（2026 年 12 月時点の [Cloudflare の公式ドキュメント](https://developers.cloudflare.com/realtime/sfu/pricing/)。課金対象は Cloudflare から TURN の利用側への送信量。料金は変わることがあるので、最新の公式情報を確認してください）。
- 映像は約 1 Mbps（約 0.45 GB／時）なので、無料枠は月 2,000 時間以上に相当します（実測、2026 年 12 月、1 台）。
- Workers と Durable Objects の利用量は、ダッシュボードで確認してください（無料枠に収まるかは未確認です）。

## 8. 運用上の注意

- **降りるときは画面左上の停止ボタンで止めてください。** 押さないと、車が眠るまで配信が続きます。実測では、降車後およそ 10〜12 分・70〜90 MB でした。充電中は車が眠らないので止まらず、約 0.5 GB／時かかります（2026 年 12 月、プレミアムコネクティビティ、1 台・数回の実測）。
- 画面を隠しても音は続きます（WebRTC の通信が止まらないため）。
- 実車での参考値（2026 年 12 月、プレミアムコネクティビティ、走行 2 回・計約 47 分）: 走行中の切断 0 回、TURN 経由の往復時間の中央値 71 ms（最大 144 ms）、約 1 Mbps・30 fps。駐車前後の一瞬の切断からは約 2 秒で自動復帰しました。

## 9. 既知の問題

- **配信が待機（BUFFER_HOLD）のまま戻らないことがある**: 追いつき処理（CATCHUP）のあと待機に入り、回線が生きていても解けないことがあります。**上流の v2.1.1 + Tunnel 方式でも同じ現象を確認しており、WebRTC 経路に固有のものではありません。** 原因は調査中です。戻らないときは、画面の再読み込みで戻ります。
- **ネットワークを切り替えたときに、自動で再接続しないことがある**: 回線の切り替え（例: プレミアム回線 ↔ モバイル Wi-Fi）でシグナリングが切れたあと、車の画面がつなぎ直さないことがありました。経路（P2P ↔ TURN）だけが変わる場合は自動で戻ることも確認しています。原因は切り分け中です。戻らないときは、画面の再読み込みで戻ります。

## 10. 更新と後始末

- **更新**: リポジトリを更新（`git pull`）してから、`scripts/install-remote.sh` をもう一度実行します。Worker 名・URL・ペアリングトークン・自宅の共有シークレット・TURN キーは変わりません。登録済みの端末と管理用スマホもそのまま使えます。
- **後始末**:

  ```bash
  scripts/install-remote.sh --uninstall           # Worker・Durable Object・TURN キーを削除し、自宅の Tesroid を止める
  scripts/install-remote.sh --uninstall --purge   # 永続データ（PIN・ブラウザのプロファイル）も消す
  ```

  確認のため Worker 名の入力を求めます。ドメインの DNS レコードは、Worker の削除と一緒に Cloudflare が消します。

## 11. 診断用の設定

切り分けのための記録です。どちらも既定はオフです（直下の `.env` で設定）。

| 環境変数 | 既定 | 内容 |
| :--- | :--- | :--- |
| `TESROID_WEBRTC_DIAGNOSTICS` | `false` | 車の画面の接続経過（読み込み方、シグナリングの開閉、経路、30 秒ごとの回線と再生の状態、再生の止まり）と、自宅側の 30 秒ごとの回線の状態を記録する。オフのときは、車は記録を送らない。IP アドレスや ICE 候補は記録しない（[仕様 12 §2.11](specs/12-webrtc-transport.md#211-車の画面の接続経過の記録)） |
| `TESROID_LOG_DIR` | 空 | 構造化ログを `<ディレクトリ>/tesroid-<日付>.jsonl` にも保存する（14 日分。例: `/data/logs/structured`）。コンテナを作り直しても記録が残る（[仕様 12 §2.12](specs/12-webrtc-transport.md#212-記録の保存)） |

開通の確認用ページ `https://tv.example.com/signal-check/` もあります。

## 関連

- [シグナリング Worker の README](../signaling/README.md)（開発・試験・手動デプロイの手順）
- [仕様 11](specs/11-webrtc-signaling.md) / [仕様 12](specs/12-webrtc-transport.md) / [仕様 13](specs/13-remote-installer.md)
- [Plan 009](plans/009-workers-webrtc-signaling.md)
