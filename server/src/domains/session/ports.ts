import type {
  PrimaryPlaybackMode,
  PrimarySyncMetadata,
  SessionRole,
  WsCloseCode,
} from "@tesroid/shared";
import type { PowerSessionPort } from "../power/ports.js";

export type SessionConnectionId = string;

// Spec: docs/specs/12-webrtc-transport.md#2.10 — the registered car behind a WebRTC connection.
export interface RemoteDevice {
  readonly id: string;
  readonly pinless: boolean;
  readonly trust: string | null;
}

export interface SessionTransportPort {
  readonly id: SessionConnectionId;
  readonly remoteDevice?: RemoteDevice | null;
  sendBinary(data: Uint8Array): void;
  getBufferedAmount(): number;
  close(code: WsCloseCode, reason?: string): void;
}

export interface ClientSessionRecord {
  readonly id: SessionConnectionId;
  readonly token: string;
  readonly role: SessionRole;
  readonly transport: SessionTransportPort;
  readonly connectedAtMs: number;
}

export type SessionAuthOutcome =
  | {
      readonly ok: true;
      readonly session: ClientSessionRecord;
      readonly displacedSessionId?: SessionConnectionId;
      readonly demotedActingPrimaryId?: SessionConnectionId;
      readonly requiresDualEncoderReset: boolean;
      // 仕様 02 §2.2 の一時切断中のセッション継続引き継ぎが成立したことを表す（配信側の resume supply 判定にのみ用いる）。
      readonly sessionContinued?: boolean;
      // Spec: docs/specs/12-webrtc-transport.md#2.10
      readonly deviceToken?: string;
    }
  | {
      readonly ok: false;
      readonly closeCode: WsCloseCode;
      readonly reason: string;
      // PIN 試行回数に紐づく失敗のみ数値、トークン失効などロックアウト対象外は null（仕様 02 §2.1）。
      readonly remainingAttempts?: number | null;
    };

export interface PrimaryDisconnectOutcome {
  readonly promotedSessionId: SessionConnectionId | null;
  readonly graceTimerArmed: boolean;
  readonly allPrimariesAbsent: boolean;
}

export interface SessionServicePort extends PowerSessionPort {
  authenticatePrimaryPin(transport: SessionTransportPort, pin: string): Promise<SessionAuthOutcome>;
  authenticatePrimaryDevice(transport: SessionTransportPort): Promise<SessionAuthOutcome>;
  authenticateSecondaryPin(
    transport: SessionTransportPort,
    pin: string,
  ): Promise<SessionAuthOutcome>;
  authenticateToken(
    transport: SessionTransportPort,
    token: string,
    pipelineRunning: boolean,
  ): Promise<SessionAuthOutcome>;
  handleDisconnect(sessionId: SessionConnectionId, closeCode: number): PrimaryDisconnectOutcome;
  getSession(sessionId: SessionConnectionId): ClientSessionRecord | null;
  getPrimaryAuthority(): ClientSessionRecord | null;
  getStreamingSecondaries(): readonly ClientSessionRecord[];
  getAllSessions(): readonly ClientSessionRecord[];
  recordPrimaryFeedback(
    sessionId: SessionConnectionId,
    streamEpoch: number,
    renderedPtsUs: number,
    targetBufferMs: number,
    mode: PrimaryPlaybackMode,
  ): void;
  getPrimaryConfirmedPtsUs(activeStreamEpoch: number): bigint | null;
  getPrimarySyncMetadata(): PrimarySyncMetadata;
  closeAllWithPolicyViolation(reason: string): void;
  revokeAllSessionsForReauth(reason: string): readonly SessionConnectionId[];
  dispose(): void;
}
