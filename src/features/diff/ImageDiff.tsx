import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ImageLightbox, type LightboxImage } from "@/components/image-lightbox";
import { IMAGE_CAPTION_REASON } from "@/components/markdown/markdown-images";
import { Button } from "@/components/ui/button";
import { useRetryFocusRescue } from "@/features/conversations/ConversationListPanel";
import { offlinePendingMessage } from "@/features/conversations/remote-section-state";
import { scrollHostsOf } from "@/features/find/find-dom";
import { formatBytes } from "@/lib/format-bytes";
import type { FileBytes } from "@/lib/git/api";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import {
  type ImageDiffView,
  useImageDiffView,
  useStepImageDiffView,
} from "@/lib/settings/image-diff-view";
import { isAppError } from "@/lib/tauri/invoke";
import { cn } from "@/lib/utils";
import {
  contentSourceKey,
  type ForgePatch,
  useFileAtSource,
} from "./content-source";
import { useDiffPaneHold, useReportPaneSettled } from "./diff-pane-hold";
import {
  boxInFrame,
  fittedWidth,
  frameSize,
  type ImageSize,
} from "./image-view-geometry";
import {
  CHECKERBOARD,
  hasSlider,
  ImageStage,
  ImageViewSwitcher,
  type Overlay,
  OverlayCaption,
  overlayLayer,
} from "./image-views";
import { type LineKeeper, SnapshotMark } from "./snapshot-mark";

const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
};

/** The MIME type when the path looks like a displayable image. */
export function imageMime(filePath: string): string | null {
  const dot = filePath.lastIndexOf(".");
  if (dot === -1) return null;
  const ext = filePath.slice(dot + 1).toLowerCase();
  // Own entries only: "a.constructor" must not read an inherited member.
  return Object.hasOwn(IMAGE_MIME, ext) ? IMAGE_MIME[ext] : null;
}

/** Where to read each side of an image diff: a rev, or null = working tree. */
export interface ImageRevs {
  old: string | null;
  new: string | null;
}

type PaneKey = "old" | "new";

/** How long a new pair waits, drawn but unpainted, for its images to report: a
 *  report that never comes would otherwise leave the pane blank for good. */
const REVEAL_LIMIT_MS = 1000;

/** Why a side has no bytes to show: a refusal (a linked, non-regular or
 *  refused path, or an invalid rev) answers the same on every read, and a read
 *  parked offline resumes by itself on reconnect, so only a failed read offers
 *  Retry. */
type SideError = "notImage" | "readFailed" | "offline";

const SIDE_ERROR_TEXT: Record<SideError, string> = {
  notImage: IMAGE_CAPTION_REASON.notImage,
  readFailed: IMAGE_CAPTION_REASON.readFailed,
  offline: offlinePendingMessage("this image"),
};

interface Pane {
  key: PaneKey;
  label: string;
  /** null = no bytes to show: a pending or failed side (see `pending` and
   *  `error`), else one whose bytes the backend refused (a refusal box). */
  src: string | null;
  /** The read failed, so this side's existence is unknown. */
  error?: SideError;
  /** The side is reading again after a failure; the other side stays shown. */
  pending?: true;
  /** The side's byte length; null or absent = unknown, so no size is shown. */
  bytes?: number | null;
}

/** A side's read: its bytes (null = not in that version), why it couldn't be
 *  read, or still pending. A failure with bytes already loaded keeps showing
 *  them. */
type SideRead =
  { bytes: FileBytes | null } | { error: SideError } | { pending: true };

function sideRead(
  read: {
    data: FileBytes | null | undefined;
    isPending: boolean;
    isError: boolean;
    error: unknown;
    fetchStatus: string;
  },
  forge: boolean,
): SideRead {
  if (read.data !== undefined) return { bytes: read.data };
  // A forge read that can't run is unavailable, never loading: a disabled one
  // (no full sha) answers the same every time, a parked one (offline, a Retry
  // pressed offline included) runs once the network is back.
  if (forge && read.isPending && read.fetchStatus === "idle")
    return { error: "notImage" };
  if (forge && read.fetchStatus === "paused") return { error: "offline" };
  if (read.isPending) return { pending: true };
  if (!read.isError) return { bytes: null };
  return {
    error:
      isAppError(read.error) && read.error.kind === "invalidArgument"
        ? "notImage"
        : "readFailed",
  };
}

/** How an overlaid view places one side: its full-frame layer, and the box in
 *  it that holds the image at the frame's scale. */
interface ImageLayer {
  className: string;
  style?: CSSProperties;
  boxClassName: string;
  box: { width: string; height: string };
}

/** An image's dimensions with its byte size, in every view's caption. */
function sizeText(size: ImageSize, bytes: number | null | undefined): string {
  const dimensions = `${size.w} × ${size.h}`;
  return bytes == null
    ? dimensions
    : `${dimensions} · ${formatBytes(bytes).replace(" ", "\u00a0")}`;
}

/** Whether a picture in Side by side draws at no width of its own. Asked
 *  without the width it was given, which goes back before anything paints, and
 *  with its box held at its height: a pane that got shorter for that moment
 *  would lose its scroll for good. null where it can't be asked: without a
 *  layout box (a hidden tab) it has no width either way. */
function collapsesAlone(node: HTMLImageElement): boolean | null {
  const box = node.parentElement;
  if (box === null || node.getClientRects().length === 0) return null;
  const given = node.style.width;
  box.style.minHeight = `${box.offsetHeight}px`;
  node.style.width = "";
  const collapses = node.offsetWidth === 0;
  node.style.width = given;
  box.style.minHeight = "";
  return collapses;
}

/** Whether a picture in `root` reaches below the top edge of the pane that
 *  scrolls it. */
function showsPicture(root: HTMLElement | null): boolean {
  const edge = root && scrollHostsOf(root).at(0)?.getBoundingClientRect().top;
  return (
    edge != null &&
    Array.from(root?.querySelectorAll("img") ?? []).some(
      (img) => img.getBoundingClientRect().bottom > edge,
    )
  );
}

/** One side's image. Every view draws it through the same elements, so a view
 *  change never remounts its `<img>`: a new one decodes again and paints blank
 *  first. */
function ImageSide({
  label,
  size,
  kept,
  answered,
  bytes,
  src,
  layer,
  openRef,
  onOpen,
  onMeasure,
  onFail,
}: {
  label: string;
  /** The parent's record of this side's measurement — the caption's only
   *  source, so the two can't disagree about which file is on screen. */
  size: ImageSize | undefined;
  /** Its last measurement, which outlives new bytes until they measure. */
  kept: ImageSize | undefined;
  /** It has measured or failed to decode. */
  answered: boolean;
  /** Rides the measured caption only, so it never adds a line of its own. */
  bytes?: number | null;
  src: string;
  /** Its layer and box in an overlaid view; null in Side by side. */
  layer: ImageLayer | null;
  openRef: ReturnType<typeof useRetryFocusRescue>["retryRef"];
  onOpen: () => void;
  onMeasure: (size: ImageSize) => void;
  /** The image failed to decode: it will never measure. */
  onFail: () => void;
}) {
  const image = useRef<HTMLImageElement>(null);
  // An image that finishes loading before React commits it fires `load` at no
  // handler. React sends it again on a visible mount, but not on the re-show of
  // one that mounted hidden. Sent again, never read from `complete`: a broken
  // image and an SVG of size zero look the same there.
  useLayoutEffect(() => {
    if (!answered && image.current?.complete) image.current.src = src;
  }, [answered, src]);

  // An SVG with a `viewBox` and no size of its own has no width to give a box
  // that shrinks to its content, and draws at 0 × 0, so it is given one. No
  // other picture should be: the natural size of an SVG without a `viewBox` can
  // have a ratio it isn't drawn at. null = not known, for a picture that loaded
  // where it can't be asked; it gets the width until it can.
  const [collapses, setCollapses] = useState<boolean | null>(null);
  // From the kept size, so it doesn't collapse while new bytes load.
  const width =
    layer === null && collapses !== false && kept && kept.w > 0 && kept.h > 0
      ? fittedWidth(kept)
      : undefined;
  // Back in Side by side, or in a tab shown again, it can be asked.
  const askable = layer === null && collapses === null && size !== undefined;
  useLayoutEffect(() => {
    if (askable && image.current) setCollapses(collapsesAlone(image.current));
  }, [askable]);
  return (
    <figure
      className={
        layer?.className ?? "min-w-0 max-w-[45%] space-y-1.5 text-center"
      }
      style={layer?.style}
    >
      {layer === null && (
        <figcaption className="text-xs font-medium text-muted-foreground">
          {label}
        </figcaption>
      )}
      <div
        className={layer?.boxClassName ?? "relative inline-block border"}
        style={layer?.box ?? CHECKERBOARD}
      >
        {/* The pointer's opener, so a right-click and a drag-out still reach
            the image; the button below is the keyboard's. */}
        <img
          ref={image}
          alt={label}
          className={
            layer === null
              ? "max-h-[60vh] max-w-full cursor-zoom-in"
              : "size-full"
          }
          draggable={layer === null ? undefined : false}
          onClick={
            layer === null
              ? (e) => {
                  // The viewer returns focus to what held it on opening.
                  e.currentTarget.parentElement
                    ?.querySelector("button")
                    ?.focus({ preventScroll: true });
                  onOpen();
                }
              : undefined
          }
          onError={onFail}
          onLoad={(e) => {
            const node = e.currentTarget;
            // An overlaid view gives the image its box's width.
            setCollapses(layer === null ? collapsesAlone(node) : null);
            onMeasure({ w: node.naturalWidth, h: node.naturalHeight });
          }}
          src={src}
          style={{ width }}
        />
        {/* Over the image, not around it: the image keeps its parents in the
            views that have no opener. */}
        {layer === null && (
          <button
            ref={openRef}
            aria-label={`View ${label} image fullscreen`}
            className="pointer-events-none absolute inset-0 outline-none focus-visible:ring-1 focus-visible:ring-ring/50 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid"
            onClick={onOpen}
            type="button"
          />
        )}
      </div>
      {layer === null && size !== undefined && (
        <p className="text-[11px] text-muted-foreground tabular-nums">
          {sizeText(size, bytes)}
        </p>
      )}
    </figure>
  );
}

/** A side whose bytes the backend withheld — an oversized file, or a raster whose
 *  header declares more than the webview's decoder should be handed. Visible, so a
 *  refusal never reads as a blank pane. A pixel-count refusal arrives without
 *  a size, so only a byte-cap refusal names one. */
function RefusedSide({
  label,
  bytes,
}: {
  label: string;
  bytes?: number | null;
}) {
  return (
    <figure className="min-w-0 max-w-[45%] space-y-1.5 text-center">
      <figcaption className="text-xs font-medium text-muted-foreground">
        {label}
      </figcaption>
      <div className="flex h-40 w-56 max-w-full items-center justify-center border px-4">
        <p className="text-xs text-muted-foreground">
          {IMAGE_CAPTION_REASON.tooLarge}
          {bytes != null
            ? ` (${formatBytes(bytes).replace(" ", "\u00a0")})`
            : ""}
        </p>
      </div>
    </figure>
  );
}

/** A side reading again after a failure, in the refusal box's look: empty, so a
 *  local read that settles at once doesn't flash a message. */
function PendingSide({ label }: { label: string }) {
  return (
    <figure className="min-w-0 max-w-[45%] space-y-1.5 text-center">
      <figcaption className="text-xs font-medium text-muted-foreground">
        {label}
      </figcaption>
      <div aria-busy="true" className="h-40 w-56 max-w-full border" />
    </figure>
  );
}

/** A side whose read failed, in the refusal box's look: the reason, and a
 *  Retry when another read could answer differently. */
function FailedSide({
  label,
  error,
  onRetry,
  retryRef,
}: {
  label: string;
  error: SideError;
  onRetry: () => void;
  retryRef: ReturnType<typeof useRetryFocusRescue>["retryRef"];
}) {
  return (
    <figure className="min-w-0 max-w-[45%] space-y-1.5 text-center">
      <figcaption className="text-xs font-medium text-muted-foreground">
        {label}
      </figcaption>
      <div className="flex h-40 w-56 max-w-full flex-col items-center justify-center gap-2 border px-4">
        <p className="text-xs text-muted-foreground">
          {SIDE_ERROR_TEXT[error]}
        </p>
        {error === "readFailed" && (
          <Button
            ref={retryRef}
            variant="outline"
            size="sm"
            className="cursor-pointer"
            onClick={onRetry}
          >
            Retry
          </Button>
        )}
      </div>
    </figure>
  );
}

/** Measured sides and the open viewer, scoped to the file (a forge-patch host)
 *  or the pair (any other host) they belong to. */
interface PanesState {
  id: string;
  old?: ImageSize;
  new?: ImageSize;
  /** Sides whose image fired `error`, so they will never measure. */
  failed?: Partial<Record<PaneKey, true>>;
  /** Each drawn side's last measurement, which sizes an overlaid frame. It
   *  outlives new bytes on a mounted image, so the frame holds until they
   *  measure, and goes once the side draws no image or fails to decode. */
  kept?: Partial<Record<PaneKey, ImageSize>>;
  /** The pair has been on screen: from then on no image still loading hides
   *  it. A held first read still draws nothing. */
  revealed?: true;
  /** The side the viewer shows: a side, never a slot of the shown ones, which
   *  shift when a new-only pair gains its old side. */
  viewing?: PaneKey;
  /** A forge-patch host's last settled reads of this file, drawn while a new
   *  pair's first reads are in flight. */
  settled?: Record<PaneKey, SettledSide>;
}

/** A settled read with the path it was read at: a kept side's type fallback
 *  reads that path, never the pair now reading. */
interface SettledSide {
  read: SideRead;
  path: string;
}

/** The same answer: the same FileBytes object, never a compare of its bytes. */
function sameRead(a: SideRead, b: SideRead): boolean {
  if ("bytes" in a) return "bytes" in b && a.bytes === b.bytes;
  if ("error" in a) return "error" in b && a.error === b.error;
  return "pending" in b;
}

/** The same image: one compare of the bytes, made only when the reads'
 *  FileBytes changed. */
function sameBytes(a: SideRead, b: SideRead): boolean {
  if (!("bytes" in a) || !("bytes" in b)) return false;
  const [x, y] = [a.bytes, b.bytes];
  return (
    x === y ||
    (x !== null && y !== null && x.base64 === y.base64 && x.mime === y.mime)
  );
}

/** `prev` keeping `next` as its settled reads: a side whose bytes changed
 *  drops its measurement and decode failure, which were the previous image's. */
function keepSettled(
  prev: PanesState,
  next: Record<PaneKey, SettledSide>,
): PanesState {
  const out: PanesState = { ...prev, settled: next };
  for (const key of ["old", "new"] as const) {
    if (
      prev.settled === undefined ||
      sameBytes(prev.settled[key].read, next[key].read)
    )
      continue;
    out[key] = undefined;
    if (out.failed?.[key]) out.failed = { ...out.failed, [key]: undefined };
  }
  return out;
}

/**
 * The old/new comparison panes by themselves — also embedded above the text
 * diff for SVGs, which are text but deserve a rendered preview too.
 */
export function ImagePanes({
  repoPath,
  filePath,
  oldPath,
  revs,
  forgePatch,
  lineKeeper,
}: {
  repoPath: string;
  filePath: string;
  /** The old side's path: the diff's rename source, else `filePath`. */
  oldPath: string;
  revs: ImageRevs;
  /** A forge-patch host: each side reads from its source, by sha. */
  forgePatch?: ForgePatch;
  /** Set where the panes sit above a diff's rows: read before and restored
   *  after a change of their layout, so the reader's top line stays put. A view
   *  change that keeps a picture on screen leaves the scroll alone instead. */
  lineKeeper?: { readonly current: LineKeeper | null };
}) {
  // A source not known yet reads nothing.
  const source = forgePatch === undefined ? "local" : forgePatch.source;
  const forge = source !== null && source !== "local";
  const oldFile = useFileAtSource({
    repo: repoPath,
    source: source ?? "local",
    rev: revs.old,
    path: oldPath,
    enabled: source !== null,
  });
  const newFile = useFileAtSource({
    repo: repoPath,
    source: source ?? "local",
    rev: revs.new,
    path: filePath,
    enabled: source !== null,
  });
  // Keyed by the file on a forge-patch host, whose panes outlive a pair
  // change, else by the pair: a switch to another file drops the previous
  // one's measurements and viewer index during render.
  const [state, setState] = useState<PanesState>({ id: "" });

  // Only a first read holds the pair back; a side reading again after a failure
  // (Retry, a focus refetch) pends on its own while the other stays shown. A
  // read that can't run (disabled, paused) never holds it: it's unavailable.
  const pending =
    (oldFile.isPending &&
      oldFile.errorUpdateCount === 0 &&
      oldFile.fetchStatus === "fetching") ||
    (newFile.isPending &&
      newFile.errorUpdateCount === 0 &&
      newFile.fetchStatus === "fetching");
  const oldRead = sideRead(oldFile, forge);
  const newRead = sideRead(newFile, forge);
  // A local first read holds the pair whatever its fetch status.
  const held =
    pending ||
    (!forge &&
      (("pending" in oldRead && oldFile.errorUpdateCount === 0) ||
        ("pending" in newRead && newFile.errorUpdateCount === 0)));
  const keeps = forgePatch !== undefined;
  const pairId = [
    filePath,
    oldPath,
    revs.old,
    revs.new,
    source === null ? "unknown" : contentSourceKey(source),
  ].join("|");
  const id = keeps ? filePath : pairId;
  const current = state.id === id ? state : null;
  // Reset as soon as the id differs, not at the next measurement: a return to
  // the earlier pair mounts new images, which its old record doesn't describe.
  if (state.id !== id) setState({ id });
  // While a new pair's first reads are in flight, a forge-patch host draws
  // this file's last settled reads, so panes on screen never blank and swap
  // in one commit; a new read that failed or can't run shows at once.
  const snapshot = keeps && pending ? (current?.settled ?? null) : null;
  const drawn = (live: SideRead, path: string, key: PaneKey): SettledSide =>
    snapshot !== null && !("error" in live)
      ? snapshot[key]
      : { read: live, path };
  const { read: drawnOld, path: drawnOldPath } = drawn(oldRead, oldPath, "old");
  const { read: drawnNew, path: drawnNewPath } = drawn(
    newRead,
    filePath,
    "new",
  );
  const drawnHeld = held && snapshot === null;
  // This render queues the pair just settled, whose new bytes drop their
  // measurements: `current` still holds the previous pair's.
  const settling =
    keeps &&
    !held &&
    (current?.settled === undefined ||
      !sameRead(current.settled.old.read, oldRead) ||
      !sameRead(current.settled.new.read, newRead) ||
      current.settled.old.path !== oldPath ||
      current.settled.new.path !== filePath);
  if (settling)
    setState((prev) =>
      keepSettled(prev.id === id ? prev : { id }, {
        old: { read: oldRead, path: oldPath },
        new: { read: newRead, path: filePath },
      }),
    );
  // Absent only when the read answered so: a failed side might exist.
  const oldAbsent = "bytes" in drawnOld && drawnOld.bytes === null;
  const newAbsent = "bytes" in drawnNew && drawnNew.bytes === null;
  // One rescue per side, so each Retry keeps its own claim on focus: a retry
  // resets its read to pending, which unmounts that side's Retry.
  const oldRescue = useRetryFocusRescue(
    !drawnHeld && "error" in drawnOld && drawnOld.error === "readFailed",
  );
  const newRescue = useRetryFocusRescue(
    !drawnHeld && "error" in drawnNew && drawnNew.error === "readFailed",
  );
  const patch = (next: Partial<PanesState>) =>
    setState((prev) =>
      prev.id === id ? { ...prev, ...next } : { id, ...next },
    );
  // Merged inside the update: both sides can fail in one tick.
  const markFailed = (key: PaneKey) =>
    setState((prev) => {
      const base: PanesState = prev.id === id ? prev : { id };
      return {
        ...base,
        // New bytes on a local host leave the previous image's size here.
        [key]: undefined,
        failed: { ...base.failed, [key]: true },
        kept: { ...base.kept, [key]: undefined },
      };
    });
  // A load clears an earlier decode failure: on a local host nothing else does
  // while the image stays mounted, so a repaired one would never get its
  // switcher back.
  const markMeasured = (key: PaneKey, size: ImageSize) =>
    setState((prev) => {
      const base: PanesState = prev.id === id ? prev : { id };
      return {
        ...base,
        [key]: size,
        failed: base.failed && { ...base.failed, [key]: undefined },
        kept: { ...base.kept, [key]: size },
      };
    });

  // The sniffed type wins over the extension, which any commit spells freely;
  // it's per-side because the two revisions can hold different formats.
  const paneSrc = (side: FileBytes, path: string) =>
    side.base64 === null
      ? null
      : `data:${side.mime ?? imageMime(path) ?? "application/octet-stream"};base64,${side.base64}`;

  const toPane = (
    key: PaneKey,
    read: SideRead,
    path: string,
    label: string,
  ): Pane | null => {
    if ("pending" in read) return { key, label, src: null, pending: true };
    if ("error" in read) return { key, label, src: null, error: read.error };
    return read.bytes === null
      ? null
      : {
          key,
          label,
          src: paneSrc(read.bytes, path),
          bytes: read.bytes.size,
        };
  };
  const panes = [
    toPane("old", drawnOld, drawnOldPath, newAbsent ? "Deleted" : "Old"),
    toPane("new", drawnNew, drawnNewPath, oldAbsent ? "Added" : "New"),
  ].filter((pane): pane is Pane => pane !== null);

  // A refused side has nothing to show fullscreen, so the viewer indexes only
  // the sides that rendered an image.
  const shown = panes.filter(
    (pane): pane is Pane & { src: string } => pane.src !== null,
  );
  // A side that left takes its record along: kept past its image, a size would
  // caption the next one and open the overlaid views, and a size or a decode
  // failure would settle the pair, all before that image loads.
  const outlived = (["old", "new"] as const).filter(
    (key) =>
      (current?.kept?.[key] !== undefined || current?.failed?.[key]) &&
      !shown.some((pane) => pane.key === key),
  );
  if (outlived.length > 0)
    setState((prev) => {
      const next = {
        ...prev,
        failed: { ...prev.failed },
        kept: { ...prev.kept },
      };
      for (const key of outlived) {
        next[key] = undefined;
        next.failed[key] = undefined;
        next.kept[key] = undefined;
      }
      return next;
    });

  // One image over the other needs both, drawn and measured: a size of zero
  // gives them no common scale. And the pair on screen: kept sizes can both be
  // there while new bytes still hold back its first paint.
  const storedView = useImageDiffView();
  const oldSize = current?.kept?.old;
  const newSize = current?.kept?.new;
  const frame =
    oldSize !== undefined &&
    newSize !== undefined &&
    Math.min(oldSize.w, oldSize.h, newSize.w, newSize.h) > 0
      ? frameSize(oldSize, newSize)
      : null;
  const overlayReady =
    !drawnHeld &&
    shown.length === 2 &&
    !current?.failed?.old &&
    !current?.failed?.new &&
    frame !== null &&
    current?.revealed === true &&
    storedView !== null;
  const view: ImageDiffView = overlayReady ? storedView : "side-by-side";
  const { interactive } = useDiffPaneHold();
  const stepView = useStepImageDiffView();
  useHotkeyAction("switch-image-view", stepView, interactive && overlayReady);

  // One rescue per control that can leave. Each lands on the checked view while
  // the switcher is drawn, else on the root.
  const opens = (key: PaneKey) =>
    !drawnHeld &&
    view === "side-by-side" &&
    shown.some((pane) => pane.key === key);
  const oldOpenRescue = useRetryFocusRescue(opens("old"));
  const newOpenRescue = useRetryFocusRescue(opens("new"));
  const sliderRescue = useRetryFocusRescue(hasSlider(view));
  const switcherRescue = useRetryFocusRescue(overlayReady);
  const hosts = useRef<{
    root: HTMLElement | null;
    checked: HTMLElement | null;
  }>({ root: null, checked: null });
  // From each ref as it attaches: the rescues run in this commit's layout
  // effects, and the root's ref attaches after the switcher's.
  const handHosts = () => {
    const host = hosts.current.checked ?? hosts.current.root;
    oldOpenRescue.hostRef(host);
    newOpenRescue.hostRef(host);
    sliderRescue.hostRef(host);
    switcherRescue.hostRef(host);
  };
  const hostRef = (node: HTMLDivElement | null) => {
    oldRescue.hostRef(node);
    newRescue.hostRef(node);
    hosts.current.root = node;
    handHosts();
  };
  const checkedRef = (node: HTMLButtonElement | null) => {
    hosts.current.checked = node;
    handHosts();
  };
  // A data: URL decodes after the bytes land, and the box sizes (and the w × h
  // caption appears) only then, so settle waits for every shown image of THIS
  // pair to load or fail. New bytes on a mounted image of a local host don't
  // unsettle it: the picture it had stays drawn until they decode. Refused
  // sides and the no-image line are final.
  const loaded =
    !drawnHeld &&
    !settling &&
    shown.every(
      (pane) =>
        current?.[pane.key] !== undefined || current?.failed?.[pane.key],
    );
  useReportPaneSettled(loaded && !panes.some((pane) => pane.pending));
  // An image paints as it loads, a frame before its size can bring the
  // captions and the switcher, so a new pair (a new file on a forge-patch host)
  // stays unpainted until then.
  if (loaded && !current?.revealed) patch({ revealed: true });
  const unpainted = !loaded && !current?.revealed;
  // Reading the bytes doesn't count. A hide ends the wait, a show starts it anew.
  const waiting = unpainted && !drawnHeld;
  useEffect(() => {
    if (!waiting) return;
    const limit = window.setTimeout(
      () =>
        setState((prev) =>
          prev.id === id ? { ...prev, revealed: true } : prev,
        ),
      REVEAL_LIMIT_MS,
    );
    return () => window.clearTimeout(limit);
  }, [waiting, id]);

  // Every change of the panes' layout, a measured caption included. A kept size
  // changes a drawn frame only together with an entry here.
  const layout = drawnHeld
    ? ""
    : JSON.stringify([
        panes.map((p) => [p.key, p.label, p.src === null, p.error, p.pending]),
        current?.old,
        current?.new,
        current?.failed,
        overlayReady ? view : null,
      ]);
  // Whoever changes the view with a picture on screen is looking at it, so the
  // pane keeps its scroll while one still shows after the change; every other
  // change hands the reader's line back, the switcher's first arrival included.
  // After such a view change the keeper still holds the line where it was, and
  // reads it anew only once the scroll has moved: until then no change hands it
  // back while a picture still shows. On a tab's re-show DiffContent hands it
  // back itself, whatever this decides.
  const drawnView = overlayReady ? view : null;
  const pictured = useRef(false);
  const laidOut = useRef<{
    view: ImageDiffView | null;
    /** The scroll a view change left alone. */
    left: number | null;
  }>({ view: drawnView, left: null });
  // biome-ignore lint/correctness/useExhaustiveDependencies: it runs once per layout, which `layout` names
  useLayoutEffect(() => {
    const { root } = hosts.current;
    const pane = lineKeeper && root ? scrollHostsOf(root).at(0) : undefined;
    const { view: before, left } = laidOut.current;
    const switched = before !== null && before !== drawnView;
    const stays =
      pane !== undefined &&
      ((switched && pictured.current) || left === pane.scrollTop) &&
      showsPicture(root);
    laidOut.current = { view: drawnView, left: stays ? pane.scrollTop : null };
    if (!stays) lineKeeper?.current?.restore();
  }, [lineKeeper, layout]);
  // Once the reader scrolls away, the scroll a view change left no longer counts,
  // back at the same place or not. An event that finds the pane still there says
  // nothing: it can arrive late, for a scroll made before the view change.
  useEffect(() => {
    const { root } = hosts.current;
    const pane = lineKeeper && root ? scrollHostsOf(root).at(0) : undefined;
    if (!pane) return;
    const onScroll = () => {
      if (laidOut.current.left !== pane.scrollTop) laidOut.current.left = null;
    };
    pane.addEventListener("scroll", onScroll, { passive: true });
    return () => pane.removeEventListener("scroll", onScroll);
  }, [lineKeeper]);

  // A view picked other than by a click (an arrow, the palette, a re-read of
  // the settings) leaves focus on the option it was on, now unchecked and off
  // the tab order. The palette returns focus before it runs an action, so it is
  // back by this commit. No scroll: a focus never moves the pane.
  // biome-ignore lint/correctness/useExhaustiveDependencies: it runs once per view, which `view` names
  useLayoutEffect(() => {
    const { checked } = hosts.current;
    const at = document.activeElement;
    if (
      checked !== null &&
      at !== checked &&
      checked.parentElement?.contains(at)
    )
      checked.focus({ preventScroll: true });
  }, [view]);

  // The root renders on every arm, pending included (empty and unpadded, so an
  // embedding view lays out as before): it is where a pressed Retry's focus
  // lands once the retried read swaps the panes out.
  const shell = (content: ReactNode) => (
    <div
      ref={hostRef}
      tabIndex={-1}
      className={cn(
        "flex flex-col items-center outline-none",
        !drawnHeld && "p-6",
      )}
      // Here, not on the unpainted stage: inert hides that one from assistive
      // tech.
      aria-busy={drawnHeld || unpainted || undefined}
    >
      {/* Mounted on every arm, so the reads precede each layout change. */}
      <SnapshotMark
        on={layout}
        read={() => {
          if (lineKeeper) pictured.current = showsPicture(hosts.current.root);
        }}
      />
      <SnapshotMark on={layout} read={() => lineKeeper?.current?.read()} />
      {content}
    </div>
  );

  if (drawnHeld) {
    return shell(null);
  }

  // Keyed by side, so the viewer's zoom and image survive a side's move to
  // another index (a new-only pair gaining its old side).
  const images: LightboxImage[] = shown.map((pane) => ({
    id: pane.key,
    src: pane.src,
    alt: pane.label,
    label: pane.label,
    naturalWidth: current?.[pane.key]?.w,
    naturalHeight: current?.[pane.key]?.h,
  }));
  // The viewer's slot follows its side; a side that left closes it for good.
  const viewingAt = shown.findIndex((pane) => pane.key === current?.viewing);
  const viewing = viewingAt === -1 ? null : viewingAt;
  if (current?.viewing !== undefined && viewing === null)
    patch({ viewing: undefined });

  const overlay: Overlay | null =
    view === "side-by-side" || frame === null
      ? null
      : {
          view,
          frame,
          captions: shown.map((pane) => {
            const size = current?.[pane.key];
            return (
              <OverlayCaption
                key={pane.key}
                label={pane.label}
                detail={size && sizeText(size, pane.bytes)}
              />
            );
          }),
        };
  const layerOf = (key: PaneKey): ImageLayer | null => {
    const size = current?.kept?.[key];
    if (overlay === null || size === undefined) return null;
    return {
      ...overlayLayer(overlay.view, key),
      box: boxInFrame(size, overlay.frame),
    };
  };

  return shell(
    <>
      {overlayReady && (
        <ImageViewSwitcher
          view={view}
          groupRef={switcherRescue.retryRef}
          checkedRef={checkedRef}
        />
      )}
      <ImageStage
        id={id}
        overlay={overlay}
        sliderRef={sliderRescue.retryRef}
        unpainted={unpainted}
      >
        {panes.map((pane) => {
          // Keyed by the panes' scope as well as the slot: an `<img>` kept
          // across a file switch paints the previous file until the new src
          // decodes, while a forge-patch host's new pair reuses it.
          const key = `${id}|${pane.key}`;
          if (pane.pending) {
            return <PendingSide key={key} label={pane.label} />;
          }
          if (pane.error !== undefined) {
            const read = pane.key === "old" ? oldFile : newFile;
            const rescue = pane.key === "old" ? oldRescue : newRescue;
            return (
              <FailedSide
                key={key}
                label={pane.label}
                error={pane.error}
                onRetry={() => void read.refetch()}
                retryRef={rescue.retryRef}
              />
            );
          }
          if (pane.src === null) {
            return (
              <RefusedSide key={key} label={pane.label} bytes={pane.bytes} />
            );
          }
          const { src } = pane;
          return (
            <ImageSide
              key={key}
              label={pane.label}
              layer={layerOf(pane.key)}
              openRef={
                (pane.key === "old" ? oldOpenRescue : newOpenRescue).retryRef
              }
              onMeasure={(size) => markMeasured(pane.key, size)}
              onFail={() => markFailed(pane.key)}
              onOpen={() => patch({ viewing: pane.key })}
              size={current?.[pane.key]}
              kept={current?.kept?.[pane.key]}
              answered={
                current?.[pane.key] !== undefined ||
                current?.failed?.[pane.key] === true
              }
              bytes={pane.bytes}
              src={src}
            />
          );
        })}
        {panes.length === 0 && (
          <p className="py-8 text-xs text-muted-foreground">
            Could not load this image.
          </p>
        )}
      </ImageStage>
      {/* Nested here, since these panes render inside StashesDialog on one of
          their routes: from a shared host, an Escape pressed while focus is
          still in that dialog would close it and leave the viewer open. Outside
          the stage: a press in the viewer bubbles through React to its parents. */}
      <ImageLightbox
        images={images}
        index={viewing ?? 0}
        onIndexChange={(next) => patch({ viewing: shown[next]?.key })}
        onOpenChange={(open) => {
          if (!open) patch({ viewing: undefined });
        }}
        open={viewing !== null}
      />
    </>,
  );
}

/**
 * Old/new rendering for binary image files, replacing the "binary file"
 * placeholder wherever local revisions are available.
 */
export function ImageDiff({
  repoPath,
  filePath,
  oldPath,
  revs,
  forgePatch,
}: {
  repoPath: string;
  filePath: string;
  /** The old side's path: the diff's rename source, else `filePath`. */
  oldPath: string;
  revs: ImageRevs;
  /** See {@link ImagePanes}' prop of the same name. */
  forgePatch?: ForgePatch;
}) {
  return (
    // ph-no-capture: user image content — block from session replay.
    <div className="ph-no-capture flex h-full flex-col">
      <div className="min-h-0 flex-1 overflow-auto">
        <ImagePanes
          repoPath={repoPath}
          filePath={filePath}
          oldPath={oldPath}
          revs={revs}
          forgePatch={forgePatch}
        />
      </div>
    </div>
  );
}
