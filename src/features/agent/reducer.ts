// Folds live events into an open session: the twin of `LoadedSession::apply` in
// src-tauri/src/live/log.rs. Rows are memoized on object identity, so whatever an event
// doesn't touch keeps the object it had.
import {
  type DeltaField,
  EDIT_MESSAGE,
  type Item,
  type Meter,
  type PageEvent,
  type Question,
  type Reply,
  type SessionPatch,
  type SessionRecord,
  type Snapshot,
  type Turn,
} from "./contract";

/** The last upsert of an id wins, and an event about a turn or an item that isn't here
 *  changes nothing. */
export function applyEvent(state: Snapshot, event: PageEvent): Snapshot {
  const next = fold(state, event);
  return event.seq === undefined ? next : { ...next, seq: event.seq };
}

function fold(state: Snapshot, event: PageEvent): Snapshot {
  switch (event.kind) {
    case "sessionCreated":
      return { ...state, record: event.record };
    case "sessionPatched":
      return { ...state, record: patched(state.record, event.patch) };
    case "phaseChanged":
      return { ...state, phase: event.phase, phaseDetail: event.detail };
    case "connectionChanged": {
      const { capabilities, heldElsewhere } = event;
      return { ...state, capabilities, heldElsewhere };
    }
    case "nextTurnChanged":
      return { ...state, nextTurn: event.nextTurn };
    case "turnStarted":
      return { ...state, turns: upserted(state.turns, event.turn) };
    case "turnPatched": {
      const { nativeId, before, outlivedOthers } = event;
      if ((nativeId ?? before ?? outlivedOthers) === undefined) return state;
      return withTurn(state, event.turnId, (turn) => ({
        ...turn,
        nativeId: nativeId ?? turn.nativeId,
        before: before ?? turn.before,
        outlivedOthers: outlivedOthers ?? turn.outlivedOthers,
      }));
    }
    case "itemUpserted":
      return withTurn(state, event.turnId, (turn) => ({
        ...turn,
        items: upserted(turn.items, event.item),
      }));
    case "itemDelta":
      return withTurn(state, event.turnId, (turn) => {
        const item = turn.items.find((one) => one.id === event.itemId);
        const next = item && appended(item, event.field, event.text);
        return next ? { ...turn, items: upserted(turn.items, next) } : turn;
      });
    case "turnEnded": {
      const { outcome, error, usage, costUsd, endedAt } = event;
      const { withheld, takenBack } = event;
      const isIt = state.takingBack === event.turnId;
      const next = isIt ? { ...state, takingBack: undefined } : state;
      return withTurn(next, event.turnId, (turn) => ({
        ...turn,
        outcome,
        error,
        usage,
        costUsd,
        endedAt,
        withheld,
        takenBack,
      }));
    }
    case "checkpointed":
      if (isUnknown(event.checkpoint)) return state;
      return withTurn(state, event.turnId, (turn) => ({
        ...turn,
        checkpoint: event.checkpoint,
      }));
    case "requestOpened":
      if (isUnknown(event.request)) return state;
      return { ...state, requests: upserted(state.requests, event.request) };
    case "requestClosed": {
      const { requestId, by, reply } = event;
      const closed = state.requests.find((one) => one.id === requestId);
      const requests = state.requests.filter((one) => one !== closed);
      const next = { ...state, requests };
      if (closed?.type !== "question" || !closed.flagged) return next;
      const turn = state.turns.find((one) => one.id === closed.turnId);
      // Any other close leaves it: the engine keeps the user's choice then.
      if (by !== "user" || !reply || !turn || turn.outcome) return next;
      const isBack = takesBack(closed, reply);
      return { ...next, takingBack: isBack ? turn.id : undefined };
    }
    case "queueChanged":
      return { ...state, queue: event.queue, paused: event.paused };
    case "meterChanged":
      return { ...state, meter: merged(state.meter, event) };
    case "rewound": {
      // The Rust fold reads an absent id as null.
      const toTurnId = event.toTurnId ?? null;
      const kept =
        toTurnId === null
          ? 0
          : state.turns.findIndex((turn) => turn.id === toTurnId) + 1;
      if (toTurnId !== null && kept === 0) return state;
      return {
        ...state,
        turns: state.turns.map((turn, index) =>
          index < kept || turn.hidden ? turn : { ...turn, hidden: true },
        ),
      };
    }
    default:
      return state;
  }
}

/** Edit alone, and only where it was offered: the driver refuses anything else. KEEP IN SYNC with
 *  the engine's `takes_back`. */
function takesBack({ questions }: Question, reply: Reply): boolean {
  if (reply.type !== "answer" || reply.answers.length !== 1) return false;
  const [{ questionId, labels, text }] = reply.answers;
  return (
    labels.length === 1 &&
    labels[0] === EDIT_MESSAGE &&
    !text?.trim() &&
    questions.some(
      ({ id, options }) =>
        id === questionId &&
        options.some(({ label }) => label === EDIT_MESSAGE),
    )
  );
}

/** What a newer build wrote and this one can't read. */
const isUnknown = ({ type }: { type: string }) => type === "unknown";

function upserted<T extends { id: string }>(list: T[], next: T): T[] {
  const index = list.findIndex((one) => one.id === next.id);
  return index < 0 ? [...list, next] : list.with(index, next);
}

function withTurn(
  state: Snapshot,
  turnId: string,
  change: (turn: Turn) => Turn,
): Snapshot {
  const turn = state.turns.find((one) => one.id === turnId);
  const next = turn && change(turn);
  if (!next || next === turn) return state;
  return { ...state, turns: upserted(state.turns, next) };
}

/** The record's optional fields. */
type Clearable = {
  [K in keyof SessionRecord]-?: undefined extends SessionRecord[K] ? K : never;
}[keyof SessionRecord];

const CLEARABLE: Record<Clearable, true> = {
  researchStyle: true,
  groupId: true,
  removingSince: true,
  removingBy: true,
  renamingTo: true,
  settledAt: true,
  snoozedUntil: true,
  goal: true,
  importedFrom: true,
};

/** `null` clears an optional field and leaves any other as it is, as in the Rust fold. */
function patched(record: SessionRecord, patch: SessionPatch): SessionRecord {
  const next: Record<string, unknown> = { ...record };
  for (const [field, value] of Object.entries(patch)) {
    if (value === null) {
      if (Object.hasOwn(CLEARABLE, field)) delete next[field];
    } else if (value !== undefined) next[field] = value;
  }
  return next as unknown as SessionRecord;
}

/** Null for a field the item doesn't have. */
function appended(item: Item, field: DeltaField, text: string): Item | null {
  switch (item.type) {
    case "text":
    case "reasoning":
      return field === "text" ? { ...item, text: item.text + text } : null;
    case "tool": {
      if (field !== "output") return null;
      const output = item.output ?? { text: "", droppedBytes: 0 };
      return { ...item, output: { ...output, text: output.text + text } };
    }
    default:
      return null;
  }
}

function merged(meter: Meter | undefined, next: Meter): Meter {
  return {
    context: next.context ?? meter?.context,
    limits: next.limits ?? meter?.limits,
    costUsd: next.costUsd ?? meter?.costUsd,
  };
}
