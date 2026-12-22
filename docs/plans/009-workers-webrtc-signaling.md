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
| Phase 2 | `feat/webrtc-transport` | 自宅側 WebRTC ピア（スタック選定）と、サーバーの転送経路の抽象化（WebSocket / DataChannel を設定で切替、既定は WebSocket） | 仕様 03 の既存 AC 全 PASS、LAN 内 PC で同等動作 |
| Phase 3 | `feat/webrtc-client` | 車載クライアントの WebRTC 経路、ICE restart と再接続、`CATCHUP` との整合、経路種別の表示 | 回線断・TURN 強制での継続視聴 |
| Phase 4 | `feat/webrtc-installer` | `cf` CLI 連携のインストーラ（ログイン、Worker 名の決定と固定、デプロイ、シークレット、TURN キー、ペアリング URL 提示）と後始末手順 | クリーン環境から導入でき、再実行で URL が変わらない |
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

## 4. リスクと対処

| リスク | 対処 |
| :--- | :--- |
| `cf` CLI は 1.0 GA 直後で、ドキュメントに未記載の挙動がある | 使い捨ての spike で `cf dev`・`cf build`・`cf deploy --dry-run` を先に確かめ、確かめた挙動だけを README に書く |
| workers.dev の URL を総当たりで探される | 推奨名はランダム付き。認証は Worker 入口で完結し、認証前は部屋に触れない。失敗はレート制限。TURN は認証済みにしか発行しない |
| Realtime の利用許可の文言は「video call functionality」 | Phase 0 レポートに原文と評価を記録済み（TURN FAQ は遠隔操作用途を認めている） |
