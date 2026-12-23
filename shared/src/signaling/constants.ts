export const SIGNAL_SUBPROTOCOL = "tesroid-signal.v1";
export const HOME_AUTH_MAX_SKEW_SECONDS = 60;
export const SIGNAL_MAX_MESSAGE_BYTES = 64 * 1024;
export const SIGNAL_STALE_PEER_MS = 30_000;
export const SIGNAL_TURN_TTL_SECONDS = 4 * 60 * 60;
export const SIGNAL_AUTH_ATTEMPTS_PER_MINUTE = 20;

export const SignalCloseCode = {
  InvalidMessage: 1008,
  MessageTooBig: 1009,
  SeatOccupied: 4409,
  Replaced: 4410,
  DeviceRevoked: 4401,
} as const;
