// 構造化遷移ログ Port（docs/specs/08-observability.md#2.3、AC-06）。
// 機密（PIN・トークン・セッション ID・IP）は呼び出し側が fields に渡さないことを仕様で強制する。
export type ServerLogEvent =
  | "power_transition"
  | "streaming_transition"
  | "catchup_lifecycle"
  | "ws_auth_lifecycle"
  | "ws_close"
  | "ws_handler_error"
  | "system_reset_lifecycle"
  | "auth_lockout_startup_blocked"
  | "webrtc_lifecycle";

export type ServerLogFields = Readonly<Record<string, string | number | boolean | null>>;

export interface StructuredLogger {
  info(event: ServerLogEvent, fields: ServerLogFields): void;
}

// Spec: docs/specs/08-observability.md#2.3
export class NodeStructuredLogger implements StructuredLogger {
  info(event: ServerLogEvent, fields: ServerLogFields): void {
    process.stdout.write(`${JSON.stringify({ event, at: new Date().toISOString(), ...fields })}\n`);
  }
}

export class NoopStructuredLogger implements StructuredLogger {
  info(_event: ServerLogEvent, _fields: ServerLogFields): void {}
}
