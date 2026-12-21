import { CaretDownIcon, CaretUpIcon, XIcon } from "@phosphor-icons/react";
import {
  type KeyboardEvent,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Button } from "@/components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from "@/components/ui/input-group";
import { eventToBinding, isImeKeydown } from "@/lib/hotkeys/binding";
import { cn } from "@/lib/utils";
import {
  close,
  FIND_BAR_ATTR,
  floatingLayerOpen,
  getSnapshot,
  scopeAnswers,
  setOption,
  setQuery,
  step,
  subscribe,
} from "./find-store";
import { countLabel, type FindOptions } from "./find-text";

const TOGGLES: readonly {
  key: keyof FindOptions;
  name: string;
  glyph: string;
}[] = [
  { key: "matchCase", name: "Match case", glyph: "Aa" },
  { key: "wholeWord", name: "Match whole word", glyph: "ab" },
];

/** After an open, takes the field's focus back each time something other than
 *  the user takes it (a closing popup's focus return), until the user's next
 *  pointer press or key, the session's end, or one second. It stands down once
 *  its scope stops answering: a modal opened above it owns focus. */
function holdOpeningFocus(
  field: HTMLInputElement,
  session: object,
  scopeId: string,
) {
  let done = false;
  const stop = () => {
    done = true;
    document.removeEventListener("pointerdown", stop, true);
    document.removeEventListener("keydown", stop, true);
    field.removeEventListener("blur", onBlur);
    clearTimeout(timer);
  };
  const onBlur = () => {
    setTimeout(() => {
      if (done || getSnapshot().session !== session || !field.isConnected)
        return;
      if (!scopeAnswers(scopeId)) {
        stop();
        return;
      }
      if (document.activeElement !== field) {
        field.focus({ preventScroll: true });
        field.select();
      }
    }, 0);
  };
  const timer = setTimeout(stop, 1000);
  document.addEventListener("pointerdown", stop, true);
  document.addEventListener("keydown", stop, true);
  field.addEventListener("blur", onBlur);
  return stop;
}

/** The find bar: field, count, the two toggles, previous, next and close. */
export function FindBar({ scopeId }: { scopeId: string }) {
  const snap = useSyncExternalStore(subscribe, getSnapshot);
  const fieldRef = useRef<HTMLInputElement>(null);
  const { focusSeq, session } = snap;

  useLayoutEffect(() => {
    const field = fieldRef.current;
    if (!field || focusSeq === 0) return;
    field.focus({ preventScroll: true });
    field.select();
    return holdOpeningFocus(field, session, scopeId);
  }, [focusSeq, session, scopeId]);

  const empty = snap.query.trim() === "";
  const none = !empty && snap.count === 0;
  // One reason both disables previous / next and words the status line.
  const stepReason = (() => {
    switch (true) {
      case empty:
        return "Type to search";
      case none:
        return "No matches";
      default:
        return null;
    }
  })();

  // Fixed keys of the open bar, compared as literals (never a stored result).
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (isImeKeydown(e)) {
      // Base UI's document-level Escape would otherwise see the IME's key.
      e.stopPropagation();
      return;
    }
    if (eventToBinding(e) === "escape") {
      // At page level an open floating layer's own dismissal takes it first,
      // as in the pane; inside a dialog the bar closes first. A bar a newer
      // modal silenced leaves the key to that modal.
      if (floatingLayerOpen(e.currentTarget) || !scopeAnswers(scopeId)) return;
      // The guide closes itself on an unprevented Escape.
      e.preventDefault();
      e.stopPropagation();
      close("escape");
      return;
    }
    if (e.target !== fieldRef.current) return;
    if (eventToBinding(e) === "enter") {
      e.preventDefault();
      step(1);
    } else if (eventToBinding(e) === "shift+enter") {
      e.preventDefault();
      step(-1);
    }
  };

  return (
    <div
      {...{ [FIND_BAR_ATTR]: scopeId }}
      role="search"
      aria-label="Find in page"
      className="flex w-[22rem] max-w-full flex-wrap items-center justify-end gap-1"
      onKeyDown={onKeyDown}
    >
      <InputGroup className="h-7 min-w-[11rem] flex-1">
        <InputGroupInput
          ref={fieldRef}
          value={snap.query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Find"
          aria-label="Find"
          autoComplete="off"
          spellCheck={false}
          className="h-full pl-[7px]"
        />
        <InputGroupAddon align="inline-end" className="font-normal">
          <InputGroupText
            role="status"
            aria-live="polite"
            className={cn("tabular-nums", none && "text-warning")}
          >
            {empty
              ? null
              : (stepReason ?? countLabel(snap.current, snap.count))}
          </InputGroupText>
        </InputGroupAddon>
      </InputGroup>
      <div className="flex shrink-0 items-center gap-0.5">
        {TOGGLES.map((t) => {
          const pressed = snap.options[t.key];
          return (
            <Button
              key={t.key}
              variant="ghost"
              size="icon-xs"
              aria-pressed={pressed}
              aria-label={t.name}
              title={t.name}
              onClick={() => setOption(t.key, !pressed)}
              className={cn(
                "border text-[11px] font-semibold",
                pressed
                  ? "border-primary bg-accent text-accent-foreground"
                  : "border-transparent",
              )}
            >
              <span
                aria-hidden
                className={cn(t.key === "wholeWord" && "underline")}
              >
                {t.glyph}
              </span>
            </Button>
          );
        })}
        <DisabledReasonButton
          variant="ghost"
          size="icon-xs"
          aria-label="Previous match"
          title="Previous match"
          disabled={stepReason !== null}
          reason={stepReason}
          onClick={() => step(-1, "bar")}
        >
          <CaretUpIcon />
        </DisabledReasonButton>
        <DisabledReasonButton
          variant="ghost"
          size="icon-xs"
          aria-label="Next match"
          title="Next match"
          disabled={stepReason !== null}
          reason={stepReason}
          onClick={() => step(1, "bar")}
        >
          <CaretDownIcon />
        </DisabledReasonButton>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Close find"
          title="Close find"
          onClick={() => close("button")}
        >
          <XIcon />
        </Button>
      </div>
    </div>
  );
}
