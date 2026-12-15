import type { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { type RefObject, useEffect, useRef, useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  eventToBinding,
  formatBinding,
  isImeKeydown,
} from "@/lib/hotkeys/binding";
import {
  dispatchShortcut,
  useAvailableActions,
  useEffectiveBindings,
} from "@/lib/hotkeys/hotkeys";
import { ACTIONS, type ActionId } from "@/lib/hotkeys/registry";
import { matchesActionText, queryTokens } from "@/lib/hotkeys/search";
import { useSeedOnOpen } from "@/lib/use-seed-on-open";
import { cn } from "@/lib/utils";
import { PALETTE_DIALOG_CLASS } from "./palette-dialog";
import { clampHighlight, stepHighlight } from "./palette-highlight";

/**
 * Swallows the repeats of the key still held when the palette closed (the
 * Enter that picked, the Escape that dismissed), which would otherwise land
 * on the opener focus returned to: a newline in a description, a second
 * Escape that closes the opener's own surface. Ends at that key's keyup, the
 * next fresh keydown or a window blur, so a missed keyup can't leave it armed.
 */
function swallowHeldKey(key: string) {
  const onKeyDown = (e: KeyboardEvent) => {
    if (!e.repeat) {
      stop();
    } else if (e.key === key) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  const onKeyUp = (e: KeyboardEvent) => {
    if (e.key === key) stop();
  };
  function stop() {
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("keyup", onKeyUp, true);
    window.removeEventListener("blur", stop);
  }
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("keyup", onKeyUp, true);
  window.addEventListener("blur", stop);
}

/** An element the palette can hand focus back to: both kinds carry
 *  `focus({ preventScroll })`, and a focusable SVG (a chart surface with a
 *  tab stop) is as much an opener as an HTML control. */
export type PaletteOpener = HTMLElement | SVGElement;

/**
 * What has focus right now, as the palette's opener: null when that is
 * <body> or nothing. Read before the palette's input takes focus.
 */
export function readPaletteOpener(): PaletteOpener | null {
  const el = document.activeElement;
  return (el instanceof HTMLElement || el instanceof SVGElement) &&
    el !== document.body
    ? el
    : null;
}

/**
 * Searchable list of every action that's runnable *right now* — actions
 * whose owning surface isn't mounted (or whose button would be disabled)
 * don't appear, so the palette can never do what the UI wouldn't allow.
 */
export function CommandPalette({
  open,
  onOpenChange,
  openerRef,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** What had focus when the palette was asked to open, read through
   *  `readPaletteOpener` before its input took focus. A pick, and any close
   *  but an outside press, return focus there while it can take it. */
  openerRef: RefObject<PaletteOpener | null>;
}) {
  const available = useAvailableActions();
  const bindings = useEffectiveBindings();
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  // True after a successful return to the opener or an outside press, so
  // Base UI leaves focus alone. By the time Base UI records its return target,
  // autoFocus has moved focus to the input. With no opener recorded for this
  // palette, Base UI can fall back to an earlier connected target.
  const [focusSettled, setFocusSettled] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  // The key pressed inside the palette and not yet released there.
  const heldKeyRef = useRef<string | null>(null);

  // Fresh search every time the palette opens.
  useSeedOnOpen(open, () => {
    setQuery("");
    setHighlight(0);
    setFocusSettled(false);
    heldKeyRef.current = null;
  });

  function returnToOpener(): boolean {
    const opener = openerRef.current;
    if (!opener?.isConnected) return false;
    opener.focus({ preventScroll: true });
    return document.activeElement === opener;
  }

  // Every close but an outside press: hand focus back to the opener and keep
  // the key that closed the palette, while it stays held, away from it.
  function closeToOpener() {
    const held = heldKeyRef.current;
    heldKeyRef.current = null;
    if (held !== null) swallowHeldKey(held);
    setFocusSettled(returnToOpener());
  }

  function onDialogOpenChange(
    next: boolean,
    details: DialogPrimitive.Root.ChangeEventDetails,
  ) {
    if (!next) {
      // An outside press leaves focus where the press put it.
      if (details.reason === "outside-press") setFocusSettled(true);
      else closeToOpener();
    }
    onOpenChange(next);
  }

  const tokens = queryTokens(query);
  const items = ACTIONS.filter((a) => {
    if (a.id === "command-palette" || !available.has(a.id)) return false;
    return matchesActionText(tokens, a.label, a.category);
  });
  // The marker, Enter and the scroll read this ONE clamped cursor; the arrows
  // step from the same clamp inside stepHighlight. The list can shrink under
  // the open palette, and a raw index would leave Enter on an unmarked row.
  const active = clampHighlight(highlight, items.length);
  const highlighted = items[active];

  // Keep the highlighted row in view while arrowing through.
  // biome-ignore lint/correctness/useExhaustiveDependencies: scrolls to whichever row carries the highlight
  useEffect(() => {
    listRef.current
      ?.querySelector('[data-highlighted="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [active]);

  function run(id: ActionId) {
    // When the opener can take focus, it gets it back before the action runs,
    // so the action starts from the focus its bound shortcut would see, and
    // whatever it opens takes focus after the return rather than fighting it.
    closeToOpener();
    onOpenChange(false);
    // The modal rule is read when the timeout fires, so a prompt that opened
    // after the pick refuses it.
    setTimeout(() => dispatchShortcut(id), 0);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    // Only an exact Enter picks. A modified Enter is a chord the listener
    // answers (under the palette's own modal, only the palette's
    // registrations); an AltGraph Enter is character input nothing acts on.
    const pick = eventToBinding(e) === "enter";
    // A key the input method owns is left to it: its Enter confirms a
    // candidate rather than picking a row, and its arrows move the candidate
    // list rather than the highlight. It stops here too, or the dialog's
    // document-level Escape dismissal would close the palette on it.
    if (isImeKeydown(e)) {
      e.stopPropagation();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHighlight(stepHighlight(highlight, items.length, 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlight(stepHighlight(highlight, items.length, -1));
    } else if (pick) {
      // A held Enter neither picks again nor does anything native.
      e.preventDefault();
      if (highlighted && !e.repeat) run(highlighted.id);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onDialogOpenChange}>
      <DialogContent
        className={PALETTE_DIALOG_CLASS}
        showCloseButton={false}
        finalFocus={focusSettled ? false : undefined}
        onKeyDownCapture={(e) => {
          if (!e.repeat) heldKeyRef.current = e.key;
        }}
        onKeyUpCapture={(e) => {
          if (e.key === heldKeyRef.current) heldKeyRef.current = null;
        }}
      >
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <div className="shrink-0 border-b p-2">
          <Input
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setHighlight(0);
            }}
            onKeyDown={onKeyDown}
            placeholder="Type a command…"
            aria-label="Search commands"
          />
        </div>
        {items.length === 0 ? (
          <p className="px-3 py-6 text-center text-xs text-muted-foreground break-all">
            No matching commands here.
          </p>
        ) : (
          <ul ref={listRef} className="max-h-80 min-h-0 overflow-y-auto py-1">
            {items.map((action, index) => {
              const binding = bindings.get(action.id);
              return (
                <li key={action.id}>
                  <button
                    type="button"
                    data-highlighted={index === active || undefined}
                    className={cn(
                      "flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs",
                      index === active
                        ? "bg-accent text-accent-foreground"
                        : "hover:bg-muted/60",
                    )}
                    onMouseMove={() => setHighlight(index)}
                    onClick={() => run(action.id)}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {action.label}
                    </span>
                    <span className="shrink-0 text-[11px] text-muted-foreground">
                      {action.category}
                    </span>
                    {binding && (
                      <kbd className="shrink-0 rounded-none border bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                        {formatBinding(binding)}
                      </kbd>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}
