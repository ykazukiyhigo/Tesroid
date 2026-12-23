// WS 認証ハンドシェイクとロール昇降格配線（app 配線層の分割スライス）。
import {
  decodeAuthFrame,
  encodeServerControlFrame,
  toPublicSettings,
  WS_CLOSE_CODE,
} from "@tesroid/shared";
import type { PrimaryConnectMode } from "../domains/power/ports.js";
import type {
  SessionAuthOutcome,
  SessionConnectionId,
  SessionTransportPort,
} from "../domains/session/ports.js";
import type { WsHandlersDeps } from "./coordinator-ws-handlers.js";

export async function handleWsAuthMessage(
  deps: WsHandlersDeps,
  pendingTransports: Map<SessionConnectionId, SessionTransportPort>,
  authInFlight: Set<SessionConnectionId>,
  connectionId: SessionConnectionId,
  payload: Uint8Array,
): Promise<void> {
  // セッション確立済みの接続へ届く 2 枚目以降の認証フレームは無視する（仕様 01 AC-11）
  if (deps.session.getSession(connectionId) !== null) {
    return;
  }
  // 認証処理中の同一接続フレームは、登録完了前でも同一ガードで遮断する（仕様 01 AC-11）。
  if (authInFlight.has(connectionId)) {
    return;
  }

  const transport = pendingTransports.get(connectionId);
  if (transport === undefined) {
    return;
  }

  let authPayload: ReturnType<typeof decodeAuthFrame>;
  try {
    authPayload = decodeAuthFrame(payload);
  } catch {
    return;
  }

  authInFlight.add(connectionId);
  try {
    const powerState = deps.power.getStatus().state;
    const pipelineRunning =
      powerState === "ACTIVE" || powerState === "BUFFER_HOLD" || powerState === "STARTING";

    let outcome: SessionAuthOutcome;
    switch (authPayload.kind) {
      case "PRIMARY_PIN":
        outcome = await deps.session.authenticatePrimaryPin(transport, authPayload.pin);
        break;
      case "SECONDARY_PIN":
        outcome = await deps.session.authenticateSecondaryPin(transport, authPayload.pin);
        break;
      case "TOKEN":
        outcome = await deps.session.authenticateToken(
          transport,
          authPayload.token,
          pipelineRunning,
        );
        break;
      case "DEVICE":
        outcome = await deps.session.authenticatePrimaryDevice(transport);
    }

    if (!outcome.ok) {
      // Spec: docs/specs/08-observability.md#2.3 — 生 PIN・トークンは fields に含めない（kind と reason のみ）。
      deps.logger.info("ws_auth_lifecycle", {
        kind: authPayload.kind,
        ok: false,
        reason: outcome.reason ?? null,
        closeCode: outcome.closeCode ?? null,
      });
      if (outcome.closeCode !== WS_CLOSE_CODE.SESSION_CONFLICT) {
        transport.sendBinary(
          encodeServerControlFrame({
            type: "AUTH_FAILED",
            reason: outcome.reason,
            remainingAttempts: outcome.remainingAttempts ?? null,
          }),
        );
      }
      return;
    }

    pendingTransports.delete(connectionId);

    if (outcome.requiresDualEncoderReset) {
      const newEpoch = await deps.resetDualEncoderPipeline();
      deps.streaming.handleStreamReset(newEpoch);
      deps.reemitCachedAudioConfig();
      if (outcome.demotedActingPrimaryId !== undefined) {
        const demoted = deps.session.getSession(outcome.demotedActingPrimaryId);
        demoted?.transport.sendBinary(
          encodeServerControlFrame({
            type: "SESSION_ROLE_CHANGED",
            role: "SECONDARY_STREAMING",
            streamEpoch: newEpoch,
          }),
        );
      }
    }

    const isPrimaryAuthorityRole =
      outcome.session.role === "PRIMARY" || outcome.session.role === "ACTING_PRIMARY";
    // 裁定 3: preserveBufferHold / PrimaryConnectMode 判定は transport 配線と密着するため app に残留。
    const preserveBufferHold =
      (authPayload.kind === "TOKEN" || outcome.sessionContinued === true) &&
      isPrimaryAuthorityRole &&
      !outcome.requiresDualEncoderReset &&
      outcome.displacedSessionId === undefined;
    const connectMode: PrimaryConnectMode = preserveBufferHold ? "RECONNECT" : "NEW_SESSION";
    deps.logger.info("ws_auth_lifecycle", {
      kind: authPayload.kind,
      ok: true,
      role: outcome.session.role,
      connectMode,
    });

    if (isPrimaryAuthorityRole) {
      await deps.power.onPrimaryConnected(connectMode);
    }

    const activeEpoch = deps.getCurrentEpoch();
    const currentPowerState = deps.power.getStatus().state;
    outcome.session.transport.sendBinary(
      encodeServerControlFrame({
        type: "AUTH_OK",
        role: outcome.session.role,
        streamEpoch: activeEpoch,
        token: outcome.session.token,
        settings: toPublicSettings(deps.settings.getCurrent()),
        powerState: currentPowerState,
        ...(outcome.deviceToken === undefined ? {} : { deviceToken: outcome.deviceToken }),
      }),
    );

    // 既に開いているページの URL/タイトルを認証直後に同期し、YouTube 検索ボタンやお気に入り追加へ即時反映する。
    const currentPage = deps.browser.getCurrentPageInfo();
    if (currentPage.url !== null) {
      outcome.session.transport.sendBinary(
        encodeServerControlFrame({
          type: "PAGE_INFO",
          url: currentPage.url,
          title: currentPage.title ?? "",
        }),
      );
    }

    if (outcome.session.role !== "SECONDARY_STANDBY") {
      const lastAckPtsUs = preserveBufferHold
        ? deps.session.getPrimaryConfirmedPtsUs(activeEpoch)
        : null;
      deps.streaming.handleSessionActivated(outcome.session.id, activeEpoch, lastAckPtsUs);
      if (isPrimaryAuthorityRole) {
        deps.reemitCachedAudioConfig();
      }
    }
  } finally {
    authInFlight.delete(connectionId);
  }
}
