import {
  type ChangeEvent,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { toggleVariants } from "@/components/ui/toggle";
import {
  chordOwners,
  hasChordModifier,
  isImeKeydown,
  isMac,
} from "@/lib/hotkeys/binding";
import {
  useAvailableActions,
  useEffectiveBindings,
} from "@/lib/hotkeys/hotkeys";
import { IMAGE_DIFF_VIEWS } from "@/lib/settings/api";
import {
  type ImageDiffView,
  useSetImageDiffView,
  useStepImageDiffView,
} from "@/lib/settings/image-diff-view";
import { cn } from "@/lib/utils";
import {
  chromeWidth,
  frameWidth,
  type ImageSize,
  swipePositionFromPointer,
} from "./image-view-geometry";

/** The views that lay both images in one frame. */
export type OverlaidView = Exclude<ImageDiffView, "side-by-side">;
type SliderView = Exclude<OverlaidView, "difference">;

export const IMAGE_DIFF_VIEW_LABELS: Record<ImageDiffView, string> = {
  "side-by-side": "Side by side",
  swipe: "Swipe",
  "onion-skin": "Onion skin",
  difference: "Difference",
};

const SLIDER_NAMES: Record<SliderView, string> = {
  swipe: "Swipe position",
  "onion-skin": "New image opacity",
};

/** Whether a view draws the slider. */
export function hasSlider(view: ImageDiffView): view is SliderView {
  return view in SLIDER_NAMES;
}

/** The slider's position as spoken: an end only at that end, so the key that
 *  covers the last fraction has a new value to say. */
function positionText(position: number): string {
  const spoken =
    position > 0 && position < 100
      ? Math.min(99, Math.max(1, Math.round(position)))
      : position;
  return `${spoken}%`;
}

/** Checkerboard so transparency reads as transparency. */
export const CHECKERBOARD: CSSProperties = {
  backgroundImage:
    "conic-gradient(rgba(128,128,128,0.2) 25%, transparent 0 50%, rgba(128,128,128,0.2) 0 75%, transparent 0)",
  backgroundSize: "16px 16px",
};

/** The frame's inline property holding the slider's position, 0 to 1. */
const POSITION = "--image-view-position";

/** Difference flattens both layers on this one color, so what looks the same
 *  cancels to black, while a change in transparency or an area only one image
 *  reaches shows. The boxes' contrast keeps every opaque color off this one. */
const DIFFERENCE_BACKING: CSSProperties = { backgroundColor: "#ff00ff" };

// Difference's layers cover its frame, whose black shows only at a rounding
// edge. Forced colors would repaint all of it.
const FRAME_CLASS: Record<OverlaidView, string> = {
  swipe: "cursor-ew-resize touch-pan-y bg-background",
  "onion-skin": "bg-background",
  difference: "isolate bg-black forced-color-adjust-none",
};

/** Each side's full-frame layer. Onion skin's New layer carries the frame's own
 *  background, so at full opacity nothing of Old shows through or past it. */
const LAYER: Record<
  OverlaidView,
  Record<"old" | "new", { className?: string; style?: CSSProperties }> & {
    /** On each image's box alone, never on what the layer paints itself. */
    box?: string;
  }
> = {
  swipe: {
    old: {
      className:
        "[clip-path:inset(0_calc(100%-var(--image-view-position)*100%)_0_0)]",
    },
    new: {
      className:
        "[clip-path:inset(0_0_0_calc(var(--image-view-position)*100%))]",
    },
  },
  "onion-skin": {
    old: {},
    new: {
      className: "bg-background [opacity:var(--image-view-position)]",
      style: CHECKERBOARD,
    },
  },
  difference: {
    old: { style: DIFFERENCE_BACKING },
    new: { className: "mix-blend-difference", style: DIFFERENCE_BACKING },
    box: "contrast-75",
  },
};

/** How an overlaid view styles one side's layer and its image's box. */
export function overlayLayer(view: OverlaidView, side: "old" | "new") {
  const { className, style } = LAYER[view][side];
  return {
    className: cn("absolute inset-0", className),
    style,
    boxClassName: cn("absolute top-0 left-0", LAYER[view].box),
  };
}

/** Each arrow's step, and the binding its bare press would carry. */
const ARROWS: Record<string, { delta: 1 | -1; binding: string } | undefined> = {
  ArrowRight: { delta: 1, binding: "right" },
  ArrowDown: { delta: 1, binding: "down" },
  ArrowLeft: { delta: -1, binding: "left" },
  ArrowUp: { delta: -1, binding: "up" },
};

const RADIO_CLASS = cn(
  toggleVariants({ variant: "outline", size: "sm" }),
  "relative -mt-px -ml-px cursor-pointer text-muted-foreground focus-visible:z-10 data-[state=on]:text-foreground",
  // Forced colors drop the background and the ring: a bar marks the checked
  // option there, and an outline the focused one.
  "forced-colors:data-[state=on]:after:absolute forced-colors:data-[state=on]:after:inset-x-1.5 forced-colors:data-[state=on]:after:bottom-0.5 forced-colors:data-[state=on]:after:border-b-2",
  "forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid",
);

/**
 * The four views as a radio group: one tab stop, on the checked view, and the
 * arrow keys pick at once with focus following.
 */
export function ImageViewSwitcher({
  view,
  groupRef,
  checkedRef,
}: {
  view: ImageDiffView;
  groupRef: Ref<HTMLDivElement>;
  /** Handed the checked option, where focus lands when a control leaves. */
  checkedRef: Ref<HTMLButtonElement>;
}) {
  const setView = useSetImageDiffView();
  const stepView = useStepImageDiffView();
  const owners = chordOwners(useEffectiveBindings());
  const available = useAvailableActions();

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // A chorded arrow belongs to the app's shortcut listener.
    if (hasChordModifier(e) || isImeKeydown(e)) return;
    const arrow = ARROWS[e.key];
    if (arrow === undefined) return;
    // So does a bare one bound to an action that can run.
    const owner = owners.get(`${e.shiftKey ? "shift+" : ""}${arrow.binding}`);
    if (owner !== undefined && available.has(owner)) return;
    e.preventDefault();
    // Each move writes the setting and re-lays the panes.
    if (e.repeat) return;
    // The panes move focus once the pick is drawn, so an arrow never leaves it
    // on an option that isn't checked.
    stepView(arrow.delta);
  };

  return (
    <div
      ref={groupRef}
      role="radiogroup"
      aria-label="Image view"
      onKeyDown={onKeyDown}
      // The options overlap by their borders, so wrapped rows join too.
      className="mb-4 flex max-w-full flex-wrap justify-center pt-px pl-px"
    >
      {IMAGE_DIFF_VIEWS.map((option) => {
        const checked = option === view;
        return (
          <button
            key={option}
            ref={checked ? checkedRef : undefined}
            type="button"
            role="radio"
            aria-checked={checked}
            data-state={checked ? "on" : "off"}
            tabIndex={checked ? 0 : -1}
            onClick={(e) => {
              // WebKit doesn't focus a clicked button.
              e.currentTarget.focus({ preventScroll: true });
              setView(option);
            }}
            className={RADIO_CLASS}
          >
            {IMAGE_DIFF_VIEW_LABELS[option]}
          </button>
        );
      })}
    </div>
  );
}

/** One side's caption in an overlaid view. */
export function OverlayCaption({
  label,
  detail,
}: {
  label: string;
  /** The size line; absent while the side has no measurement. */
  detail: string | undefined;
}) {
  return (
    <p className="text-xs text-muted-foreground">
      <span className="font-medium">{label}</span>
      {detail !== undefined && (
        <span className="ml-1.5 text-[11px] tabular-nums">{detail}</span>
      )}
    </p>
  );
}

/** What an overlaid view adds around the images; null in Side by side. */
export interface Overlay {
  view: OverlaidView;
  /** The natural size of the frame both images share. */
  frame: ImageSize;
  captions: ReactNode;
}

/**
 * The box the images sit in, on every arm that draws one, with the slider and
 * its position. It is never keyed on the view, nor conditional on it: either
 * would remount the images, which then decode again. The images come in as
 * `children`, so a drag re-renders no data URL.
 */
export function ImageStage({
  id,
  overlay,
  sliderRef,
  unpainted,
  children,
}: {
  /** The file or pair on screen: another one starts at the middle, as another
   *  view does. */
  id: string;
  overlay: Overlay | null;
  sliderRef: Ref<HTMLInputElement>;
  /** Laid out but not painted: a pair whose images haven't all loaded yet. */
  unpainted: boolean;
  children: ReactNode;
}) {
  const stamp = `${id}|${overlay?.view ?? ""}`;
  // The exact position, 0 to 100.
  const [held, setHeld] = useState({ stamp, position: 50 });
  if (held.stamp !== stamp) setHeld({ stamp, position: 50 });
  const position = held.stamp === stamp ? held.position : 50;
  const moveTo = (next: number) => setHeld({ stamp, position: next });

  // The accepted press still held, and the position it moved from.
  const pressed = useRef<{ pointerId: number; from: typeof held } | null>(null);
  // A drag ends when the position resets: the new one isn't its to move.
  // biome-ignore lint/correctness/useExhaustiveDependencies: it runs once per stamp, which `stamp` names
  useLayoutEffect(
    () => () => {
      pressed.current = null;
    },
    [stamp],
  );
  const follow = (e: PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const border = e.currentTarget.clientLeft;
    moveTo(
      swipePositionFromPointer(e.clientX, {
        left: rect.left + border,
        width: rect.width - 2 * border,
      }),
    );
  };
  const drag =
    overlay?.view === "swipe"
      ? {
          onPointerDown: (e: PointerEvent<HTMLDivElement>) => {
            if (e.button !== 0 || !e.isPrimary) return;
            // Control-click opens the native menu on macOS, which can swallow
            // the release.
            if (isMac && e.getModifierState("Control")) return;
            pressed.current = {
              pointerId: e.pointerId,
              from: { stamp, position },
            };
            e.currentTarget.setPointerCapture(e.pointerId);
            // Not for a touch, which can still turn into a scroll: focus would
            // stay behind on a slider out of view.
            if (e.pointerType !== "touch")
              e.currentTarget.parentElement
                ?.querySelector("input")
                ?.focus({ preventScroll: true });
            follow(e);
          },
          // Without this the press moves focus on to the panes' root.
          onMouseDown: (e: MouseEvent<HTMLDivElement>) => {
            if (e.button === 0) e.preventDefault();
          },
          onPointerMove: (e: PointerEvent<HTMLDivElement>) => {
            // The button too: a release the page never saw can leave the
            // capture. The capture too: the mouse has one id for every press,
            // those made elsewhere included.
            if (
              e.buttons & 1 &&
              pressed.current?.pointerId === e.pointerId &&
              e.currentTarget.hasPointerCapture(e.pointerId)
            )
              follow(e);
          },
          onPointerUp: (e: PointerEvent<HTMLDivElement>) => {
            if (pressed.current?.pointerId !== e.pointerId) return;
            // A release can land where no move was reported. The button and the
            // capture for the same reasons as a move's.
            if (
              e.button === 0 &&
              e.currentTarget.hasPointerCapture(e.pointerId)
            )
              follow(e);
            pressed.current = null;
          },
          // The browser took the touch over to scroll the pane.
          onPointerCancel: (e: PointerEvent<HTMLDivElement>) => {
            if (pressed.current?.pointerId !== e.pointerId) return;
            setHeld(pressed.current.from);
            pressed.current = null;
          },
        }
      : undefined;

  const chrome = overlay && { width: chromeWidth(overlay.frame) };
  return (
    <div
      className={cn(
        "flex w-full flex-col items-center",
        // Never `invisible`: a failed side's Retry transitions the inherited
        // visibility, so it would paint a frame late.
        unpainted && "[clip-path:inset(50%)]",
      )}
      inert={unpainted}
    >
      {overlay && chrome && (
        <div
          className="mb-1.5 flex items-baseline justify-between gap-4"
          style={chrome}
        >
          {overlay.captions}
        </div>
      )}
      <div
        className={
          overlay
            ? cn(
                // The border sits outside the measured box, as on one image.
                "relative box-content shrink-0 border select-none",
                FRAME_CLASS[overlay.view],
              )
            : "flex w-full items-start justify-center gap-8"
        }
        style={
          overlay
            ? ({
                ...(overlay.view !== "difference" && CHECKERBOARD),
                width: frameWidth(overlay.frame),
                aspectRatio: `${overlay.frame.w} / ${overlay.frame.h}`,
                [POSITION]: position / 100,
              } as CSSProperties)
            : undefined
        }
        {...drag}
      >
        {children}
        {overlay?.view === "swipe" && (
          // Two tones, so the line shows on a light image and on a dark one, as
          // borders, which forced colors keep; system colors keep them two
          // tones there.
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 left-[calc(var(--image-view-position)*100%)] -ml-px border-r border-l border-r-foreground border-l-background forced-colors:border-l-[Canvas] forced-colors:border-r-[CanvasText]"
          />
        )}
      </div>
      {overlay && chrome && hasSlider(overlay.view) && (
        <div
          // One text line at least, so the row is as tall without the words.
          className="mt-3 flex min-h-4 items-center gap-2 text-xs text-muted-foreground"
          style={chrome}
        >
          {/* None for Swipe: at its right end the whole image is Old. */}
          {overlay.view === "onion-skin" && <span>Old</span>}
          <input
            ref={sliderRef}
            type="range"
            min={0}
            max={100}
            // The exact position: rounded to an end short of it, the slider would
            // leave End or Home nowhere to go.
            step="any"
            value={position}
            onChange={(e: ChangeEvent<HTMLInputElement>) =>
              moveTo(e.currentTarget.valueAsNumber)
            }
            aria-label={SLIDER_NAMES[overlay.view]}
            aria-valuetext={positionText(position)}
            className="min-w-0 flex-1 cursor-pointer accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          />
          {overlay.view === "onion-skin" && <span>New</span>}
        </div>
      )}
      {overlay?.view === "difference" && (
        <p className="mt-3 text-xs text-muted-foreground">
          Black areas look the same in both.
        </p>
      )}
    </div>
  );
}
