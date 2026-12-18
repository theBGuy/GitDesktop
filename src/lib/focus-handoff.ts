import { useLayoutEffect, useState } from "react";
import { focusIsLost } from "@/lib/focus-lost";

// Every pointer press and fresh non-modifier key made while any holder tracks.
// Never reset, also when tracking stops: a reset could make a later count equal
// an earlier hand-off's recorded one, which would read as "no gesture".
let gestures = 0;
let holders = 0;

// A bare modifier selects nothing and moves no focus; the key or press it
// modifies arrives as its own event and counts then. AltGr reports its own.
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph"]);

// Only presses and fresh keydowns count: a click, keyup or pointerup can follow
// the arming action's own event after the arm, and would count it as the
// user's next move. The listeners only count, never prevent or stop.
function onPointerDown(): void {
  gestures++;
}
function onKeyDown(e: KeyboardEvent): void {
  if (!e.repeat && !MODIFIER_KEYS.has(e.key)) gestures++;
}

/** Starts counting user gestures; returns the stop. Ref-counted: one pair of
 *  window capture listeners (`pointerdown`, `keydown`) while any caller holds
 *  it. */
export function trackGestures(): () => void {
  if (holders++ === 0) {
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
  }
  // A second call of the same stop must not release another holder's count.
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    if (--holders > 0) return;
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("keydown", onKeyDown, true);
  };
}

export interface FocusHandoff<T> {
  /** Handler side, before the commit. Records what the commit owes and the
   *  gesture count now; with "restore", the inherited count: the record still
   *  armed, else the frame awaiting its turn, else the last hand-off that
   *  landed here, else now, so gestures made before a failed save still count
   *  against its restore. Replaces any record still armed. */
  arm(owed: T, from?: "restore"): void;
  /** Drops a record still armed. */
  disarm(): void;
  /** A frame is scheduled and has not landed. */
  pending(): boolean;
  /** Layout-effect side. Takes the armed record; drops it when `matches` is
   *  false; else schedules ONE animation frame that calls `land(owed, claim)`
   *  unless a newer commit replaced it. `claim` is false when the count moved
   *  since the record's and `focusIsLost()` is false. */
  commit(
    matches: (owed: T) => boolean,
    land: (owed: T, claim: boolean) => void,
  ): void;
}

type HandoffRecord<T> = { owed: T; count: number };

function createFocusHandoff<T>(): FocusHandoff<T> {
  let armed: HandoffRecord<T> | null = null;
  let scheduled: HandoffRecord<T> | null = null;
  let landed: number | null = null;
  return {
    arm(owed, from) {
      const count =
        from === "restore"
          ? (armed?.count ?? scheduled?.count ?? landed ?? gestures)
          : gestures;
      armed = { owed, count };
    },
    disarm() {
      armed = null;
    },
    pending() {
      return scheduled !== null;
    },
    commit(matches, land) {
      const record = armed;
      if (record === null) return;
      armed = null;
      if (!matches(record.owed)) return;
      // Only a commit that schedules a frame of its own replaces the pending
      // one: a commit that takes or keeps no record leaves it running.
      scheduled = record;
      // Never cancelled: after an unmount the caller's targets are null.
      requestAnimationFrame(() => {
        if (scheduled !== record) return;
        scheduled = null;
        landed = record.count;
        land(record.owed, gestures === record.count || focusIsLost());
      });
    },
  };
}

/** A focus claim one frame past the commit of a state flip, armed in the
 *  handler that flips it. The claim yields when the user pressed or keyed since
 *  the arm (for a restore, since the hand-off it restores) and focus is not
 *  lost. Its state lives outside render, so a stale
 *  closure (a restore running the write it undoes) acts on live state. Gestures
 *  are counted while the caller's effects are live. */
export function useFocusHandoff<T>(): FocusHandoff<T> {
  const [handoff] = useState(() => createFocusHandoff<T>());
  useLayoutEffect(() => trackGestures(), []);
  return handoff;
}
