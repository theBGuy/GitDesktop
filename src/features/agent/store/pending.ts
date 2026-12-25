import type { SessionSummary } from "@/features/agent/contract";
import type { ConfigurePatch } from "./types";

/** The summary fields a change shows on at once. */
type Shown = Pick<
  SessionSummary,
  "title" | "pinned" | "snoozedUntil" | "settledAt" | "unread"
>;
/** `undefined` clears a field, an absent one is untouched. */
type ShownPatch = Partial<Shown>;

/** Names one change, from the press to its answer. */
type PendingToken = object;

function shownPatch(patch: ConfigurePatch): ShownPatch {
  const shown: ShownPatch = {};
  if (patch.title !== undefined) shown.title = patch.title;
  if (patch.pinned !== undefined) shown.pinned = patch.pinned;
  if (patch.snoozedUntil !== undefined)
    shown.snoozedUntil = patch.snoozedUntil ?? undefined;
  if (patch.settledAt !== undefined)
    shown.settledAt = patch.settledAt ?? undefined;
  if (patch.seenSeq !== undefined) shown.unread = patch.seenSeq === 0;
  return shown;
}

/** The changes still on their way, laid over what the backend last reported. */
export interface PendingChanges {
  add(id: string, patch: ConfigurePatch): PendingToken;
  /** The backend took it: answers `base` with what this change still decides. */
  succeed(
    id: string,
    token: PendingToken,
    base: SessionSummary | undefined,
  ): SessionSummary | undefined;
  fail(id: string, token: PendingToken): void;
  /** The backend said something about the session. Unread is about what happened, not
   *  about what the user set, so from here on the report knows it better than a change
   *  sent before it. */
  overtake(id: string): void;
  drop(id: string): void;
  /** `base` itself when nothing is on its way, so its row keeps its object. */
  apply(base: SessionSummary): SessionSummary;
}

export function createPendingChanges(): PendingChanges {
  // Oldest first, so a later change to a field wins.
  const changes = new Map<
    string,
    { token: PendingToken; shown: ShownPatch; overtaken: boolean }[]
  >();

  function remove(id: string, token: PendingToken) {
    const left = (changes.get(id) ?? []).filter((one) => one.token !== token);
    if (left.length > 0) changes.set(id, left);
    else changes.delete(id);
  }

  return {
    add(id, patch) {
      const token = {};
      const shown = shownPatch(patch);
      if (Object.keys(shown).length > 0)
        changes.set(id, [
          ...(changes.get(id) ?? []),
          { token, shown, overtaken: false },
        ]);
      return token;
    },
    succeed(id, token, base) {
      const list = changes.get(id) ?? [];
      const index = list.findIndex((one) => one.token === token);
      if (index < 0) return base;
      const { shown, overtaken } = list[index];
      // The backend works in order, so an older change of the same field that hasn't
      // answered yet no longer decides it.
      for (const older of list.slice(0, index))
        for (const field of Object.keys(shown) as (keyof Shown)[])
          delete older.shown[field];
      remove(id, token);
      if (overtaken) delete shown.unread;
      return base && { ...base, ...shown };
    },
    fail: remove,
    overtake(id) {
      for (const one of changes.get(id) ?? []) one.overtaken = true;
    },
    drop: (id) => changes.delete(id),
    apply(base) {
      const list = changes.get(base.id);
      if (!list) return base;
      return Object.assign({ ...base }, ...list.map((one) => one.shown));
    },
  };
}
