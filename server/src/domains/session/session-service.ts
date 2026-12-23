import {
  encodeServerControlFrame,
  isCurrentStreamEpoch,
  PROTOCOL_TIMING,
  type PrimaryPlaybackMode,
  type PrimarySyncMetadata,
  type SessionRole,
  STREAM_EPOCH_INITIAL,
  WS_CLOSE_CODE,
} from "@tesroid/shared";
import type { Clock } from "../../infra/index.js";
import type { AuthServicePort } from "../auth/ports.js";
import type { SettingsRepository } from "../settings/ports.js";
import type {
  ClientSessionRecord,
  PrimaryDisconnectOutcome,
  SessionAuthOutcome,
  SessionConnectionId,
  SessionServicePort,
  SessionTransportPort,
} from "./ports.js";
import type { SessionAuthKernel } from "./session-auth-kernel.js";
import {
  authenticatePrimaryDevice,
  authenticatePrimaryPin,
  authenticateSecondaryPin,
  authenticateToken,
} from "./session-authenticate.js";
import type { SessionRegistry } from "./session-registry.js";
export interface SessionServiceCallbacks {
  readonly getStreamEpoch?: () => number;
  readonly onActingPrimaryPromoted?: (session: ClientSessionRecord) => void;
  readonly onReloadGraceExpiredWithoutSecondary?: () => void;
}

export interface SessionServiceDeps {
  readonly clock: Clock;
  readonly auth: AuthServicePort;
  readonly settings: SettingsRepository;
  readonly registry: SessionRegistry;
  readonly callbacks?: SessionServiceCallbacks;
}

export class SessionService implements SessionServicePort {
  private readonly deps: SessionServiceDeps;
  private activePrimaryToken: string | null = null;
  private pendingGracePrimaryToken: string | null = null;
  private readonly tokenLastRole = new Map<string, SessionRole>();
  private readonly kernel: SessionAuthKernel;

  // Spec: docs/specs/02-session-multidisplay.md#2.1
  constructor(deps: SessionServiceDeps) {
    this.deps = deps;
    this.kernel = {
      deps,
      activePrimaryToken: () => this.activePrimaryToken,
      setActivePrimaryToken: (value) => {
        this.activePrimaryToken = value;
      },
      pendingGracePrimaryToken: () => this.pendingGracePrimaryToken,
      setPendingGracePrimaryToken: (value) => {
        this.pendingGracePrimaryToken = value;
      },
      setTokenLastRole: (token, role) => {
        this.tokenLastRole.set(token, role);
      },
      lastRole: (token) => this.tokenLastRole.get(token),
      revokeAndForgetToken: (token) => this.revokeAndForgetToken(token),
    };
  }

  authenticatePrimaryPin(
    transport: SessionTransportPort,
    pin: string,
  ): Promise<SessionAuthOutcome> {
    return authenticatePrimaryPin(this.kernel, transport, pin);
  }

  // Spec: docs/specs/12-webrtc-transport.md#2.10
  authenticatePrimaryDevice(transport: SessionTransportPort): Promise<SessionAuthOutcome> {
    return authenticatePrimaryDevice(this.kernel, transport);
  }

  authenticateSecondaryPin(
    transport: SessionTransportPort,
    pin: string,
  ): Promise<SessionAuthOutcome> {
    return authenticateSecondaryPin(this.kernel, transport, pin);
  }

  authenticateToken(
    transport: SessionTransportPort,
    token: string,
    pipelineRunning: boolean,
  ): Promise<SessionAuthOutcome> {
    return authenticateToken(this.kernel, transport, token, pipelineRunning);
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.3
  handleDisconnect(sessionId: SessionConnectionId, closeCode: number): PrimaryDisconnectOutcome {
    const removed = this.deps.registry.remove(sessionId);
    if (removed === null) {
      return {
        promotedSessionId: null,
        graceTimerArmed: false,
        allPrimariesAbsent: false,
      };
    }

    if (removed.role === "PRIMARY") {
      if (closeCode === WS_CLOSE_CODE.NORMAL) {
        this.revokeAndForgetToken(removed.token);
        if (this.activePrimaryToken === removed.token) {
          this.activePrimaryToken = null;
        }
        this.deps.registry.cancelReloadGrace();
        if (this.pendingGracePrimaryToken === removed.token) {
          this.pendingGracePrimaryToken = null;
        }
        const promoted = this.promoteFirstStreamingSecondary();
        if (promoted !== null) {
          return {
            promotedSessionId: promoted.id,
            graceTimerArmed: false,
            allPrimariesAbsent: false,
          };
        }
        return {
          promotedSessionId: null,
          graceTimerArmed: false,
          allPrimariesAbsent: true,
        };
      }

      if (closeCode === WS_CLOSE_CODE.GOING_AWAY) {
        if (this.deps.registry.getStreamingSecondaries().length > 0) {
          this.pendingGracePrimaryToken = removed.token;
          this.deps.registry.armReloadGrace(PROTOCOL_TIMING.reloadPromotionGraceMs);
          return {
            promotedSessionId: null,
            graceTimerArmed: true,
            allPrimariesAbsent: false,
          };
        }
        return {
          promotedSessionId: null,
          graceTimerArmed: false,
          allPrimariesAbsent: true,
        };
      }

      // Transient disconnect: retain token and keep streaming secondaries alive until power grace expires.
      return {
        promotedSessionId: null,
        graceTimerArmed: false,
        allPrimariesAbsent: true,
      };
    }

    if (removed.role === "ACTING_PRIMARY") {
      if (closeCode === WS_CLOSE_CODE.NORMAL) {
        this.revokeAndForgetToken(removed.token);
      }
      // Never chain-promote another secondary when ACTING_PRIMARY disconnects.
      return {
        promotedSessionId: null,
        graceTimerArmed: false,
        allPrimariesAbsent: !this.hasActivePrimaryOrActing(),
      };
    }

    if (closeCode === WS_CLOSE_CODE.NORMAL) {
      this.revokeAndForgetToken(removed.token);
    }
    return {
      promotedSessionId: null,
      graceTimerArmed: false,
      allPrimariesAbsent: false,
    };
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.3
  handleReloadGraceExpired(): PrimaryDisconnectOutcome {
    const expiredToken = this.pendingGracePrimaryToken;
    this.pendingGracePrimaryToken = null;
    if (expiredToken !== null) {
      this.revokeAndForgetToken(expiredToken);
      if (this.activePrimaryToken === expiredToken) {
        this.activePrimaryToken = null;
      }
    }

    if (this.hasActivePrimaryOrActing()) {
      return {
        promotedSessionId: null,
        graceTimerArmed: false,
        allPrimariesAbsent: false,
      };
    }

    const promoted = this.promoteFirstStreamingSecondary();
    if (promoted !== null) {
      return {
        promotedSessionId: promoted.id,
        graceTimerArmed: false,
        allPrimariesAbsent: false,
      };
    }

    this.deps.callbacks?.onReloadGraceExpiredWithoutSecondary?.();
    return {
      promotedSessionId: null,
      graceTimerArmed: false,
      allPrimariesAbsent: true,
    };
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.1
  getSession(sessionId: SessionConnectionId): ClientSessionRecord | null {
    return this.deps.registry.get(sessionId);
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.1
  getPrimaryAuthority(): ClientSessionRecord | null {
    return this.deps.registry.getPrimaryAuthority();
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.1
  getStreamingSecondaries(): readonly ClientSessionRecord[] {
    return this.deps.registry.getStreamingSecondaries();
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.1
  getAllSessions(): readonly ClientSessionRecord[] {
    return this.deps.registry.getAll();
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.4
  recordPrimaryFeedback(
    sessionId: SessionConnectionId,
    streamEpoch: number,
    renderedPtsUs: number,
    targetBufferMs: number,
    mode: PrimaryPlaybackMode,
  ): void {
    const authority = this.deps.registry.getPrimaryAuthority();
    if (authority === null || authority.id !== sessionId) {
      return;
    }
    if (
      !isCurrentStreamEpoch(streamEpoch, this.getStreamEpoch()) ||
      !Number.isFinite(renderedPtsUs)
    ) {
      return;
    }
    this.deps.registry.recordPrimaryFeedback(streamEpoch, renderedPtsUs, targetBufferMs, mode);
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  clearPrimaryFeedback(): void {
    this.deps.registry.clearPrimaryFeedback();
  }

  // Spec: docs/specs/03-streaming-transport.md#2.4
  getPrimaryConfirmedPtsUs(activeStreamEpoch: number): bigint | null {
    return this.deps.registry.getPrimaryConfirmedPtsUs(activeStreamEpoch);
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.4
  getPrimarySyncMetadata(): PrimarySyncMetadata {
    return this.deps.registry.getPrimarySyncMetadata(this.getStreamEpoch());
  }

  // Spec: docs/specs/01-auth-security.md#2.2
  closeAllWithPolicyViolation(reason: string): void {
    this.deps.registry.cancelReloadGrace();
    const sessions = this.deps.registry.getAll();
    for (const session of sessions) {
      this.deps.registry.remove(session.id);
      session.transport.close(WS_CLOSE_CODE.POLICY_VIOLATION, reason);
    }
  }

  // Spec: docs/specs/01-auth-security.md#2.1 (AC-19)
  revokeAllSessionsForReauth(reason: string): readonly SessionConnectionId[] {
    this.deps.registry.cancelReloadGrace();
    this.activePrimaryToken = null;
    this.pendingGracePrimaryToken = null;
    this.tokenLastRole.clear();
    this.deps.registry.clearPrimaryFeedback();
    const sessions = this.deps.registry.getAll();
    const revokedIds: SessionConnectionId[] = [];
    for (const session of sessions) {
      this.deps.registry.remove(session.id);
      revokedIds.push(session.id);
      session.transport.close(WS_CLOSE_CODE.NORMAL, reason);
    }
    return revokedIds;
  }

  // Spec: docs/specs/10-power-lifecycle.md#2.3
  hasActivePrimaryOrActing(): boolean {
    return this.deps.registry.getPrimaryAuthority() !== null;
  }

  // Spec: docs/specs/02-session-multidisplay.md#5 (AC-09)
  clearSessionContinuationToken(): void {
    this.activePrimaryToken = null;
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.3
  demoteAllStreamingToStandby(streamEpoch: number): void {
    const streaming = this.deps.registry.getStreamingSecondaries();
    if (streaming.length === 0) {
      return;
    }
    const frame = encodeServerControlFrame({
      type: "PRIMARY_SESSION_STATUS",
      active: false,
      streamEpoch,
    });
    for (const session of streaming) {
      this.deps.registry.updateRole(session.id, "SECONDARY_STANDBY");
      this.tokenLastRole.set(session.token, "SECONDARY_STANDBY");
      session.transport.sendBinary(frame);
    }
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.2
  promoteStandbyToStreaming(streamEpoch: number): void {
    const standby = this.deps.registry.getStandbySecondaries();
    if (standby.length === 0) {
      return;
    }
    const frame = encodeServerControlFrame({
      type: "PRIMARY_SESSION_STATUS",
      active: true,
      streamEpoch,
    });
    for (const session of standby) {
      this.deps.registry.updateRole(session.id, "SECONDARY_STREAMING");
      this.tokenLastRole.set(session.token, "SECONDARY_STREAMING");
      session.transport.sendBinary(frame);
    }
  }

  // Spec: docs/specs/02-session-multidisplay.md#2.3
  dispose(): void {
    this.deps.registry.dispose();
  }

  private getStreamEpoch(): number {
    return this.deps.callbacks?.getStreamEpoch?.() ?? STREAM_EPOCH_INITIAL;
  }

  private revokeAndForgetToken(token: string): void {
    this.deps.auth.revokeToken(token);
    this.tokenLastRole.delete(token);
  }

  private promoteFirstStreamingSecondary(): ClientSessionRecord | null {
    const first = this.deps.registry.getStreamingSecondaries()[0];
    if (first === undefined) {
      return null;
    }
    const promoted = this.deps.registry.updateRole(first.id, "ACTING_PRIMARY");
    if (promoted === null) {
      return null;
    }
    this.tokenLastRole.set(promoted.token, "ACTING_PRIMARY");
    promoted.transport.sendBinary(
      encodeServerControlFrame({
        type: "SESSION_ROLE_CHANGED",
        role: "ACTING_PRIMARY",
        streamEpoch: this.getStreamEpoch(),
      }),
    );
    this.deps.callbacks?.onActingPrimaryPromoted?.(promoted);
    return promoted;
  }
}
