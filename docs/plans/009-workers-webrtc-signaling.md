# Plan 009: Workers シグナリング + WebRTC（DataChannel）への外部公開経路の移行

> 作成日: 2026-12-22 JST
> ベース断面: `main`（`001ff11` / v2.2.1）
> 対象: `signaling/`（新規）・`shared/src/signaling/`（新規）・`docs/`。Phase 2 以降で `server/`・`client/`
> 進行方針: 1 Phase = 1 ブランチ。既存の WebSocket + Tunnel 経路は残し、WebRTC 経路は実車検証を通るまで既定にしない。

---

## 1. 目的とスコープ

Cloudflare Tunnel の Public Hostname 経由で映像を流す現行構成は、Cloudflare の CDN 条項（Free / Pro / Business で動画配信に指定の有料サービスを求める条項）の対象になると、Cloudflare Tunnels FAQ が明言している。外部公開の経路を、待ち合わせだけを Worker が受け持ち、映像は WebRTC の DataChannel で自宅と車を直接（直結できなければ Cloudflare Realtime TURN 経由で）つなぐ構成へ移す。

実車プローブ（Phase 0）で確認済みの前提:

- 車載ブラウザ（Chrome 148）は `RTCPeerConnection` と再送なし DataChannel（`ordered:false` + `maxPacketLifeTime`）に対応する。
- 車のプレミアムコネクティビティ回線は Symmetric NAT で、STUN だけでは直結できない。TURN（UDP / TLS 443）経由なら P・D とも 2 Mbps × 60 秒を欠損 0% で受信できた。

## 2. Phase 構成

| Phase | ブランチ | 主な内容 | 完了ゲート |
| :--- | :--- | :--- | :--- |
| **Phase 1** | `feat/webrtc-signaling` | 仕様書 11、`shared/src/signaling/`、シグナリング Worker（Durable Object + Static Assets）、開通確認ページ | 仕様 11 の AC-01〜AC-18、`npm run check` / `npm test` / `npm run build`、`cf deploy --dry-run` |
| Phase 2 | `feat/webrtc-signaling`（Phase 1 から継続） | 仕様書 12。自宅側 WebRTC ピア（node-datachannel）、DataChannel 上の WebSocket・REST の運搬、クライアントの経路選択（URL フラグメント） | 仕様 12 の AC-01〜AC-16、既存テスト全 PASS、LAN 内 PC で同等動作（AC-12） |
| Phase 3 | `feat/webrtc-signaling`（継続） | Worker からのクライアント配信、PeerConnection の作り直しによる回線断からの復帰、TURN 強制、経路の表示 | 仕様 12 の AC-17〜AC-23、仕様 11 の AC-19、回線断・TURN 強制での継続視聴（E2E） |
| Phase 4 | `feat/webrtc-signaling` | `cf` CLI 連携のインストーラ（仕様 13: ログイン、Worker 名の決定と固定、デプロイ、シークレット、TURN キー、自宅の Tesroid、PIN、管理用スマホの QR）と後始末 | クリーン環境から導入でき、再実行で URL が変わらない |
| Phase 5 | — | 実車走行検証（トンネル・弱電界を含む）と既定経路の切替判断 | 現行 Tunnel 経路と比べて劣化がない |

## 3. Phase 1 の作業

1. 仕様書 11 と `docs/domain/signaling.md` の合意（本 Plan と同時に提示）。
2. `shared/src/signaling/`: サブプロトコル名、時刻許容差、最大メッセージ長などの定数、メッセージ型、受信メッセージの純粋検証、`home.<ts>.<mac>` の署名対象生成。
3. `signaling/`（npm ワークスペース外の独立パッケージ。Cloudflare の型と `cf` を Tesroid 本体の依存に混ぜないため）:
   - 入口の認証とレート制限（AC-02〜AC-06）
   - 待ち合わせ部屋の純粋遷移関数 `transitionRoom` と、Durable Object の副作用実行シェル（AC-07〜AC-14）
   - TURN 認証情報の発行・失効。外部 API は Port 経由とし、試験では Fake を使う（AC-15〜AC-17）
   - 開通確認ページ（Static Assets）と、2 ブラウザの E2E（AC-18）
4. 開発・試験は Docker で行う（ホストに Node や `cf` を入れない）。手順は `signaling/README.md` に残す。
5. 依頼者のアカウントへの初回デプロイと、PC 2 台（または 2 ブラウザ）での開通確認。

## 4. Phase 2 の決定と作業

依頼者の決定（2026-12-22）:

- 自宅側の WebRTC 実装は node-datachannel（libdatachannel）。同一ホストのループバックで、2 Mbps 送信時の CPU 使用率は 2.6%（werift は 4.9%）、上限スループットは 1,378 Mbps（werift は 174 Mbps）。Pion は別プロセスとプロセス間通信が要るため候補から外した。
- 映像を含む全チャネルを、まず信頼性あり・順序保証にする（仕様 03 の再送前提の設計をそのまま使う）。再送なし化は Phase 5 の実車走行の結果で判断する。

作業:

1. 仕様書 12（`docs/specs/12-webrtc-transport.md`）。
2. `shared/src/signaling/`: DataChannel のフレーミング（16 KiB 断片、クローズ通知）、RPC の要求・応答、車と自宅の間の SDP / ICE 候補の型。
3. `server/src/interfaces/webrtc/`: 自宅ピア（シグナリング Worker への接続、PeerConnection、TURN）、`tesroid-media:<n>` を `SessionTransportPort` として coordinator に渡すアダプタ、`tesroid-rpc` を Fastify の `inject` に渡すハンドラ。配信ドメインは変更しない。
4. `client/src/transport/webrtc/`: `RtcSession`、DataChannel 上の `WebSocketLike` と `FetchLike`。`main.ts` で URL フラグメントに `signal` と `pair` があるときだけ使う。
5. `e2e/webrtc/`: フォーク版 Tesroid を別ポートで起動し、PC ブラウザから WebRTC 経路だけで初期設定・ログイン・視聴・タップができることを確かめる（AC-12）。

## 5. Phase 3 の決定と作業

- 車載ブラウザ向けのクライアントは、シグナリング Worker の Static Assets から配る（`/`）。ブックマークは `https://<Worker>/#pair=<トークン>` の 1 つで、シグナリングは同じオリジンの `/ws`。開通確認ページは `/signal-check/` に移した。Worker とサーバーの版はそろえて配る（Phase 4 のインストーラで扱う）。
- 回線断からの復帰は、ICE restart ではなく PeerConnection の作り直しで行う。自宅側（libdatachannel）は、新しい offer で古い接続を閉じる。クライアントは、WebSocket の回線断と同じく `ReconnectingWsClient` の再接続とセッション継続に乗せる。WebRTC 専用の分岐は持たない。
- シグナリングだけが切れても、健全な PeerConnection は閉じない。
- 作り直しの間の REST 要求は、未送信のものと `GET` は送り直し、送信済みの `POST` などは失敗にする（二重処理を避ける）。
- `relay=1`（TURN 強制）では、相手のプライベート IP の候補を使わない。Cloudflare TURN はプライベート IP への中継を拒否し、Chrome はその候補だけで ICE を早々に失敗と判定するため（E2E で再現して確認）。

## 6. リスクと対処

| リスク | 対処 |
| :--- | :--- |
| `cf` CLI は 1.0 GA 直後で、ドキュメントに未記載の挙動がある | 使い捨ての spike で `cf dev`・`cf build`・`cf deploy --dry-run` を先に確かめ、確かめた挙動だけを README に書く |
| `inject` の接続元が既定で `127.0.0.1` になり、ループバック限定の省略（メトリクス・テレメトリ）が車からトークンなしで通る | 接続元を `192.0.2.1` に固定し、転送するヘッダーを絞る（仕様 12 AC-13） |
| workers.dev の URL を総当たりで探される | 推奨名はランダム付き。認証は Worker 入口で完結し、認証前は部屋に触れない。失敗はレート制限。TURN は認証済みにしか発行しない |
| Realtime の利用許可の文言は「video call functionality」 | Phase 0 レポートに原文と評価を記録済み（TURN FAQ は遠隔操作用途を認めている） |
