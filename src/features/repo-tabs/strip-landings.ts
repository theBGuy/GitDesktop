// The tab strip's delayed focus moves. At most one move is pending: it waits
// out a held Enter or Space, carries an intent rather than a target, and its
// target is derived from the live DOM and tab list only when it runs.
import { focusIsLost } from "@/lib/focus-lost";
import {
  afterActivationRelease,
  focusFirstTabbable,
  stripItem,
} from "./strip-focus";
import { closeFocusTarget } from "./tab-model";

export type Landing =
  /** Focus the tab Keep just added. */
  | { kind: "kept"; id: string }
  /** Return to Keep after its add failed. */
  | { kind: "keep-return" }
  /** The item that had focus left the row. */
  | { kind: "item-left"; id: string }
  /** Land on a tab after a move, a drop or Close other tabs. */
  | { kind: "tab"; id: string }
  /** Land on a tab moved from its row menu, which may have folded it. */
  | { kind: "moved"; id: string }
  /** A tab left the list. */
  | { kind: "closed"; closing: string; before: readonly string[] }
  /** A tab closed from its row menu. */
  | { kind: "menu-closed"; closing: string; before: readonly string[] };

export interface LandingEnv {
  /** The row, null while no tab is listed. */
  nav: () => HTMLElement | null;
  /** The column the row was mounted in, kept after the row unmounts. */
  column: () => Element | null;
  /** Whether `id` is a tab in the list now, on screen or folded. */
  listed: (id: string) => boolean;
}

export interface LandingQueue {
  /** Queues `move` unless focus is somewhere it may not act from; true when it was queued. */
  enqueue: (move: Landing) => boolean;
  /** Takes the slot for a move released later: after a closing menu's focus return, or
   *  a frame after a drop's commit (a drop has no menu). A row menu's Close tab holds
   *  once its tab left the list, with focus already lost to the unmounted menu row. The
   *  returned function releases it into the queue; it does nothing once the move lost
   *  the slot. `anywhere`: the move acts from wherever focus is (a reopened menu, or
   *  one opened with focus on its own tab, whose action may remove that element:
   *  Base UI's focus return cannot be trusted there). */
  hold: (move: Landing, anywhere?: boolean) => () => void;
  /** Drops whatever holds the slot, focusing nothing. */
  drop: () => void;
  /** Starts watching focus; returns the stop, which also empties the slot. */
  start: () => () => void;
}

interface Entry {
  move: Landing;
  held: boolean;
  anywhere: boolean;
}

const never = () => false;
const onKeep = (nav: HTMLElement | null) => {
  const keep = stripItem(nav, "keep");
  return keep !== null && document.activeElement === keep;
};
const inRow = (nav: HTMLElement | null) =>
  nav !== null && nav.contains(document.activeElement);

// Where focus may be, besides lost, for a move to take it from there. A landing
// takes lost focus or moves it inside the strip's own row; only an `anywhere`
// hold moves it from outside the row.
const ORIGIN: Record<Landing["kind"], (nav: HTMLElement | null) => boolean> = {
  kept: onKeep,
  "keep-return": inRow,
  "item-left": never,
  tab: inRow,
  moved: inRow,
  "menu-closed": inRow,
  closed: never,
};

/** The close rule: the previous full order, keeping only what is on screen, and
 *  nothing while the closed tab is on screen again. */
function landAfterClose(
  nav: HTMLElement,
  closing: string,
  before: readonly string[],
): void {
  if (stripItem(nav, closing) !== null) return;
  const visible = before.filter(
    (id) => id === closing || stripItem(nav, id) !== null,
  );
  const key = closeFocusTarget({
    visible,
    closing,
    hasKeep: stripItem(nav, "keep") !== null,
    hasPlus: stripItem(nav, "plus") !== null,
  });
  stripItem(nav, key)?.focus();
}

type Derivations = {
  [K in Landing["kind"]]: (
    move: Extract<Landing, { kind: K }>,
    env: LandingEnv,
  ) => void;
};

const LAND: Derivations = {
  kept: (move, env) => stripItem(env.nav(), move.id)?.focus(),
  "keep-return": (_move, env) => stripItem(env.nav(), "keep")?.focus(),
  "item-left": (move, env) => {
    const nav = env.nav();
    if (nav === null) return;
    // A tab folded since it left hands focus to "N more"; a row control that
    // left, or a fold with no "N more", to the roving stop.
    const target =
      stripItem(nav, move.id) ??
      (env.listed(move.id) ? stripItem(nav, "more") : null) ??
      nav.querySelector<HTMLElement>('[data-strip-item][tabindex="0"]');
    target?.focus();
  },
  // A folded tab has no item, so this lands nowhere.
  tab: (move, env) => stripItem(env.nav(), move.id)?.focus(),
  // A move can fold the tab: its focus then goes to "N more", which lists it.
  moved: (move, env) => {
    const nav = env.nav();
    if (nav === null) return;
    const target =
      stripItem(nav, move.id) ??
      (env.listed(move.id) ? stripItem(nav, "more") : null);
    target?.focus();
  },
  "menu-closed": (move, env) => {
    const nav = env.nav();
    if (nav === null || !nav.isConnected) return;
    landAfterClose(nav, move.closing, move.before);
  },
  // With the row gone (the last tab closed): the repository picker, kept only
  // if it took the focus, else the first control of the column.
  closed: (move, env) => {
    const nav = env.nav();
    if (nav?.isConnected) {
      landAfterClose(nav, move.closing, move.before);
      return;
    }
    const picker = document.querySelector<HTMLElement>(
      "[data-repo-picker-trigger]",
    );
    if (picker?.isConnected) {
      picker.focus();
      if (document.activeElement === picker) return;
    }
    const host = env.column();
    if (host?.isConnected) focusFirstTabbable(host);
  },
};

function land(move: Landing, env: LandingEnv): void {
  const derive = LAND[move.kind] as (m: Landing, e: LandingEnv) => void;
  derive(move, env);
}

export function createLandingQueue(env: LandingEnv): LandingQueue {
  // A move runs only while it is still the slot's entry: every cancel clears or
  // replaces the slot, so no entry carries a cancelled flag of its own.
  let slot: Entry | null = null;

  // Asked when a move is offered and again when it runs: a focused element that
  // was not rendered at the offer can be shown again with no focus event.
  const mayAct = (entry: Entry) =>
    entry.anywhere || focusIsLost() || ORIGIN[entry.move.kind](env.nav());

  const settle = (entry: Entry) => {
    if (slot !== entry) return;
    slot = null;
    if (!mayAct(entry)) return;
    land(entry.move, env);
  };
  // The one wait on a held Enter or Space, for queued and released moves alike.
  const wait = (entry: Entry) => afterActivationRelease(() => settle(entry));

  return {
    enqueue: (move) => {
      const entry: Entry = { move, held: false, anywhere: false };
      if (!mayAct(entry)) return false;
      slot = entry;
      wait(entry);
      return true;
    },
    hold: (move, anywhere = false) => {
      // No origin check here: focus sits inside the closing menu by design.
      const entry: Entry = { move, held: true, anywhere };
      slot = entry;
      return () => {
        if (slot !== entry) return;
        if (!mayAct(entry)) {
          slot = null;
          return;
        }
        entry.held = false;
        wait(entry);
      };
    },
    drop: () => {
      slot = null;
    },
    start: () => {
      // A held move ignores focus moves: a closing menu returns focus in a
      // microtask before the frame that releases it. The queue's own focus()
      // runs after the slot is cleared, so it never drops anything.
      const onFocusIn = () => {
        if (slot !== null && !slot.held) slot = null;
      };
      document.addEventListener("focusin", onFocusIn, true);
      return () => {
        document.removeEventListener("focusin", onFocusIn, true);
        slot = null;
      };
    },
  };
}
