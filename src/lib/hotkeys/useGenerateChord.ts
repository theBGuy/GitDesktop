import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import {
  consumeRequiresDispatch,
  eventToBinding,
  firesInEditable,
  formatBinding,
  hasModifier,
  isEditableTarget,
  isTypeaheadKey,
  isTypeaheadTarget,
  preventedByControl,
} from "./binding";
import { useEffectiveBindings, useOwnsChord } from "./hotkeys";
import { fromOtherModal } from "./open-modal";

/** What a surface does when the generate chord fires there. */
export interface GenerateAction {
  /** Mirrors the visible Generate button's enabled state — including "not
   *  already generating", since a repeat must never abort a running stream. */
  enabled: boolean;
  run: () => void;
}

/**
 * The `generate-commit-message` chord, reused by whichever AI-generate surface
 * is on screen. Mount the returned `onKeyDown` on the dialog's DialogContent —
 * NOT the `<form>`: the X close button renders as a form SIBLING inside the
 * Popup, so a form-level handler misses a chord pressed with focus on X.
 *
 * The binding comes from the user's effective bindings (never a literal chord),
 * so a Settings → Keyboard rebind drives every surface at once; null = the user
 * cleared it, and the chord stays fully inert.
 *
 * Swallowing follows the generator, not its enabled state: while this surface
 * HAS a generator the chord is swallowed whatever `enabled` says, so a
 * disabled Generate can't let the chord reach the global listener. Bare Space
 * is the listener's carve-out ({@link consumeRequiresDispatch}): a disabled
 * Generate leaves it to the focused button, checkbox or scroller, and only
 * stops its propagation so no handler behind the dialog takes it either. A
 * shell whose sections come and go passes `enabled` as a function, read at
 * keydown, so that answer follows the section showing now. Any key a control
 * below already prevented (a chip's arrows or Space, an option's Enter, a
 * formatting chord, a Base UI checkbox's Space held with any modifier, a
 * disabled Base UI tab or menu item) is that control's,
 * neither run nor stopped, as it is for the global listener; only the chord a
 * code editor yields through `chord` passes ({@link preventedByControl}). A
 * held button never prevents a chord.
 *
 * Two kinds of rebind are declined rather than swallowed, mirroring the guards
 * the global listener applies to the same keystroke. In a text field: a binding
 * carrying no real modifier (a bare or shift-only key), or one of the native
 * editing combos `firesInEditable` excludes (mod+z, mod+c, …). In a menu,
 * menubar, or select trigger: a binding carrying no real modifier whose key is
 * a character, which is all those surfaces consume. Nothing generates behind a
 * dialog in either case, because the global listener declines exactly the same
 * keystrokes — what this hook lets past is what that listener will not act on
 * either.
 *
 * `run` undefined means the surface has no generator at all — Hide-AI
 * removed it, or a shared dialog's host passes none — and the chord falls
 * through untouched instead; nothing behind the dialog answers it, since under
 * an open modal the listener reaches only that modal's own registrations.
 *
 * The chord is this hook's only while `generate-commit-message` is its first
 * holder ({@link useOwnsChord}); a binding an earlier action also holds falls
 * through untouched, neither run nor swallowed, to the listener's owner.
 *
 * Auto-repeat is dropped without swallowing, matching that global listener —
 * holding the chord must not re-fire before the generating flag lands.
 */
export function useGenerateChord({
  enabled,
  run,
}: {
  enabled: boolean | (() => boolean);
  run?: () => void;
}): {
  onKeyDown: (e: React.KeyboardEvent) => void;
  /** " (Ctrl+G)" — append to a Generate button's `title`; "" when unbound. */
  hint: string;
  binding: string | null;
  /** The binding while this hook owns it and has a `run`, else null. Non-null
   *  promises no visible generator (a hidden or idle one still passes `run`),
   *  so a control yielding it (CodeEditor's `yieldChord`) also gates on the
   *  surface's own `enabled`. */
  chord: string | null;
  /** Whether `onKeyDown` will prevent this keydown from a text field once it
   *  reaches DialogContent unprevented, enabled or not: a fresh press of
   *  `chord` that fires in a text field, from this dialog rather than a nested
   *  modal (call it from a handler inside the same DialogContent). A field
   *  handler blocking an implicit submit leaves such a key to the chord. */
  takesFromField: (e: React.KeyboardEvent) => boolean;
} {
  const binding = useEffectiveBindings().get("generate-commit-message") ?? null;
  const ownsChord = useOwnsChord();
  const chord =
    binding !== null &&
    run !== undefined &&
    ownsChord("generate-commit-message", binding)
      ? binding
      : null;
  return {
    onKeyDown: (e) => {
      if (fromOtherModal(e.target, e.currentTarget)) return;
      if (binding === null || run === undefined || e.repeat) return;
      if (eventToBinding(e) !== binding) return;
      if (!ownsChord("generate-commit-message", binding)) return;
      if (preventedByControl(e, binding)) return;
      if (isEditableTarget(e.target) && !firesInEditable(binding)) return;
      if (
        !hasModifier(binding) &&
        isTypeaheadKey(binding) &&
        isTypeaheadTarget(e.target)
      )
        return;
      const live = typeof enabled === "function" ? enabled() : enabled;
      if (live || !consumeRequiresDispatch(binding)) e.preventDefault();
      else e.stopPropagation();
      if (live) run();
    },
    hint: bindingHint(binding),
    binding,
    chord,
    takesFromField: (e) =>
      !fromOtherModal(e.target, e.currentTarget) &&
      !e.repeat &&
      chord !== null &&
      firesInEditable(chord) &&
      eventToBinding(e) === chord,
  };
}

/** The chord's title suffix on its own, for a Generate button whose chord is
 *  owned by an ancestor (see {@link GenerateActionContext}). */
export function useGenerateChordHint(): string {
  return bindingHint(
    useEffectiveBindings().get("generate-commit-message") ?? null,
  );
}

function bindingHint(binding: string | null): string {
  return binding === null ? "" : ` (${formatBinding(binding)})`;
}

/** A published action plus the shell key (section id) that owns it. */
interface PublishedGenerateAction extends GenerateAction {
  key: string;
}

/** Where a nested surface hands its generate action to the ancestor that owns
 *  the chord. */
interface GenerateActionSink {
  /** The shell key the subtree currently being rendered belongs to. */
  activeKey: string;
  publish: (action: PublishedGenerateAction) => void;
  /** Identity-paired with `publish`, so a retraction can only clear its own. */
  retract: (action: PublishedGenerateAction) => void;
}

export const GenerateActionContext = createContext<GenerateActionSink | null>(
  null,
);

/**
 * Shell side of {@link GenerateActionContext}, for a container that owns the
 * chord but not the generator — a settings dialog whose sections come and go.
 * Provide `sink` on the context and hand the chord `canRun` as its `enabled`
 * and `runPublished` as its `run`; the swallow follows {@link useGenerateChord}'s
 * contract, so the chord can never leak out of the shell, and a section without
 * a generator makes it a no-op that leaves a bare Space to the focused control.
 *
 * `activeKey` is what makes the published action safe to run. Under an
 * `AnimatePresence mode="wait"` crossfade the OUTGOING section stays mounted —
 * and published — for the whole fade, and its successor mounts only once that
 * finishes: the successor can never clobber, but the section the user just left
 * would otherwise answer the chord, starting a stream into a form that is
 * unmounting and whose Cancel affordance is already gone. So a published action
 * runs only while its key is still the shell's active one.
 */
export function useGenerateActionSink(activeKey: string): {
  sink: GenerateActionSink;
  /** Whether the active section's published action would run now: the
   *  chord's `enabled`, so a section without a generator leaves bare Space
   *  to the focused control. */
  canRun: () => boolean;
  runPublished: () => void;
} {
  // A ref, not state: the value is only ever read at keydown time, and a
  // re-render per publish would fight the section crossfade.
  const current = useRef<PublishedGenerateAction | null>(null);
  const fns = useMemo(
    () => ({
      publish: (action: PublishedGenerateAction) => {
        current.current = action;
      },
      retract: (action: PublishedGenerateAction) => {
        if (current.current === action) current.current = null;
      },
    }),
    [],
  );
  const sink = useMemo<GenerateActionSink>(
    () => ({ activeKey, ...fns }),
    [activeKey, fns],
  );
  const canRun = () => {
    const action = current.current;
    return action?.key === activeKey && action.enabled;
  };
  return {
    sink,
    canRun,
    runPublished: () => {
      if (canRun()) current.current?.run();
    },
  };
}

/** Section side of {@link GenerateActionContext}: publishes this surface's
 *  generate action while it's mounted, and returns the chord hint for its
 *  Generate button. No provider ⇒ inert, so a section still renders standalone. */
export function usePublishGenerateAction(
  enabled: boolean,
  run: () => void,
): { hint: string } {
  const sink = useContext(GenerateActionContext);
  const hint = useGenerateChordHint();
  // The key this section mounted under. Two host constraints keep it honest:
  // the shell's crossfade retains the EXITING subtree's element — provider
  // included — so an outgoing section keeps reading the sink it rendered with,
  // never its successor's; and that subtree is keyed by section, so it remounts
  // per section rather than carrying a stale snapshot across a switch.
  const keyRef = useRef(sink?.activeKey ?? null);
  // No dep array: `run` is a fresh closure on most renders and republishing is
  // a single ref write, so re-running every render is cheaper than comparing.
  // A LAYOUT effect, so a chord landing before the passive flush reads this
  // commit's `enabled` and `run`, never the previous commit's.
  useLayoutEffect(() => {
    const key = keyRef.current;
    if (!sink || key === null) return;
    const action: PublishedGenerateAction = { key, enabled, run };
    sink.publish(action);
    return () => sink.retract(action);
  });
  return { hint };
}
