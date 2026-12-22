import {
  type PeerRole,
  SignalCloseCode,
  type SignalServerMessage,
} from "../../shared/src/signaling/index.ts";

export type Seat = { kind: "empty" } | { kind: "occupied"; lastSeenMs: number };

export type RoomState = Readonly<Record<PeerRole, Seat>>;

export type RoomEvent =
  | { kind: "join"; role: PeerRole; nowMs: number; staleAfterMs: number }
  | { kind: "leave"; role: PeerRole; nowMs: number };

export type RoomEffect =
  | { kind: "reject-newcomer"; code: typeof SignalCloseCode.SeatOccupied }
  | { kind: "evict-seated"; role: PeerRole; code: typeof SignalCloseCode.Replaced }
  | { kind: "seat-newcomer"; role: PeerRole }
  | { kind: "send-newcomer"; message: SignalServerMessage }
  | { kind: "send-seated"; role: PeerRole; message: SignalServerMessage };

export const EMPTY_ROOM: RoomState = { home: { kind: "empty" }, car: { kind: "empty" } };

export function otherRole(role: PeerRole): PeerRole {
  return role === "home" ? "car" : "home";
}

export function transitionRoom(
  state: RoomState,
  event: RoomEvent,
): { nextState: RoomState; effects: RoomEffect[] } {
  switch (event.kind) {
    case "join": {
      const seat = state[event.role];
      const other = otherRole(event.role);
      if (seat.kind === "occupied" && event.nowMs - seat.lastSeenMs < event.staleAfterMs) {
        return {
          nextState: state,
          effects: [{ kind: "reject-newcomer", code: SignalCloseCode.SeatOccupied }],
        };
      }
      const effects: RoomEffect[] = [];
      if (seat.kind === "occupied") {
        effects.push({ kind: "evict-seated", role: event.role, code: SignalCloseCode.Replaced });
      }
      const otherPresent = state[other].kind === "occupied";
      effects.push(
        { kind: "seat-newcomer", role: event.role },
        {
          kind: "send-newcomer",
          message: { type: "welcome", role: event.role, peer: otherPresent ? "present" : "absent" },
        },
      );
      if (otherPresent) {
        effects.push({
          kind: "send-seated",
          role: other,
          message: { type: "peer", state: "joined" },
        });
      }
      return {
        nextState: { ...state, [event.role]: { kind: "occupied", lastSeenMs: event.nowMs } },
        effects,
      };
    }
    case "leave": {
      if (state[event.role].kind === "empty") return { nextState: state, effects: [] };
      const other = otherRole(event.role);
      const effects: RoomEffect[] =
        state[other].kind === "occupied"
          ? [{ kind: "send-seated", role: other, message: { type: "peer", state: "left" } }]
          : [];
      return { nextState: { ...state, [event.role]: { kind: "empty" } }, effects };
    }
    default:
      return assertNever(event);
  }
}

function assertNever(value: never): never {
  throw new Error(`unexpected room event: ${JSON.stringify(value)}`);
}
