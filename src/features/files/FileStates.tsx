import { type ReactNode, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { CHECKERBOARD } from "@/features/diff/image-views";
import { clipTitleFromText } from "@/lib/clip-title";
import { copyText } from "@/lib/clipboard";
import { formatBytes } from "@/lib/format-bytes";
import { CenteredMessage } from "./FileViewerDialog";
import type { ViewedFile } from "./viewed-file";

/** More lines than this are never drawn: an element holds 33,554,428 px at most (measured in
 *  Chromium 161 and WebKit 27.2), 1,864,134 rows, and wrapped lines need some of that room. */
const MAX_DRAWN_LINES = 1_500_000;
/** The height that takes, a little under the most there is, since a scaled answer comes back a few
 *  px short. */
const HEIGHT_FOR_MAX = 33_550_000;
/** So many fit at five times the scale, the app's largest zoom on a screen at 250%, so nothing is
 *  measured for a file of fewer. */
const ALWAYS_FITS = 300_000;

/** How many lines fit at the zoom and screen scale of now; null until it is asked. */
let fitting: number | null = null;

/** Measured, not computed: the most an element holds counts after the zoom in both engines, and
 *  after the screen's scale in Chromium alone. */
function linesThatFit(): number {
  if (fitting !== null) return fitting;
  const box = document.createElement("div");
  box.style.cssText =
    "position:fixed;top:0;left:0;width:0;height:0;overflow:hidden;visibility:hidden";
  const tall = document.createElement("div");
  tall.style.height = "40000000px";
  box.append(tall);
  document.body.append(box);
  const height = tall.offsetHeight;
  box.remove();
  // No height at all: nothing lays out here.
  const share = height === 0 ? 1 : Math.min(1, height / HEIGHT_FOR_MAX);
  fitting = Math.floor((share * MAX_DRAWN_LINES) / 10_000) * 10_000;
  return fitting;
}

function onResize(changed: () => void) {
  // Nothing listened until now, and a hidden pane measures without listening.
  fitting = null;
  const again = () => {
    fitting = null;
    changed();
  };
  window.addEventListener("resize", again);
  return () => {
    window.removeEventListener("resize", again);
    fitting = null;
  };
}
const neverChanges = () => () => undefined;
const fullLimit = () => MAX_DRAWN_LINES;

/** The most lines that a file of `lineCount` lines may have to be drawn as rows. */
export function useDrawnLineLimit(lineCount: number): number {
  const asks = lineCount > ALWAYS_FITS;
  return useSyncExternalStore(
    asks ? onResize : neverChanges,
    asks ? linesThatFit : fullLimit,
  );
}

/** The ways out to the file on disk. */
export interface FileOpens {
  /** Null while no editor is set. */
  editor: { name: string; open: () => void } | null;
  openDefault: () => void;
  reveal: () => void;
}

function OpenButton({
  onClick,
  children,
}: {
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="gap-[1ch]"
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

const EditorButton = ({ editor }: { editor: FileOpens["editor"] }) =>
  editor ? (
    <OpenButton onClick={editor.open}>
      Open in{" "}
      <span className="max-w-40 truncate" onMouseEnter={clipTitleFromText}>
        {editor.name}
      </span>
    </OpenButton>
  ) : null;

const DefaultButton = ({ opens }: { opens: FileOpens }) => (
  <OpenButton onClick={opens.openDefault}>Open with default program</OpenButton>
);

const RevealButton = ({ opens }: { opens: FileOpens }) => (
  <OpenButton onClick={opens.reveal}>Show in Explorer</OpenButton>
);

/** A picture, never larger than its own size, over what its loader could tell about it. */
function Picture({
  base64,
  mime,
  size,
  name,
  onBroken,
}: {
  base64: string;
  mime: string;
  size: number;
  name: string;
  onBroken: () => void;
}) {
  // Named by the bytes it is about, so that a picture replaced in place starts over.
  const [loaded, setLoaded] = useState<{
    base64: string;
    width: number;
    height: number;
  } | null>(null);
  const known =
    loaded?.base64 === base64 && loaded.width > 0 && loaded.height > 0
      ? `${loaded.width} × ${loaded.height}, `
      : "";
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center gap-2.5 p-4">
      <div className="flex min-h-0 w-full flex-1 items-center justify-center">
        <img
          src={`data:${mime};base64,${base64}`}
          alt={name}
          className="max-h-full max-w-full object-contain"
          style={CHECKERBOARD}
          onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) =>
            setLoaded({ base64, width: naturalWidth, height: naturalHeight })
          }
          onError={onBroken}
        />
      </div>
      <p className="shrink-0 text-muted-foreground">
        {known}
        {formatBytes(size)}
      </p>
    </div>
  );
}

/** What is shown of a file that isn't drawn as rows. */
export type FileState =
  | { kind: "empty" }
  | { kind: "tooManyLines"; lineCount: number; limit: number }
  /** A picture whose bytes the browser refused. */
  | { kind: "undrawable"; size: number }
  | Exclude<ViewedFile, { kind: "text" | "lfsPointer" }>;

/** A state's words, on screen and in the status line alike. */
export interface StateWords {
  title: string;
  detail?: string;
}

export function stateWords(
  state: FileState,
  /** The version asked for, in words: "in your working tree" or "in c3923d4". */
  askedFor: string,
  /** The forge has the bytes alone, and can't tell a submodule from nothing. */
  onForge: boolean,
): StateWords {
  switch (state.kind) {
    case "empty":
      return { title: "This file is empty." };
    case "tooManyLines":
      return {
        title: `This file has ${state.lineCount.toLocaleString()} lines`,
        detail: `${state.limit < MAX_DRAWN_LINES ? "At this zoom and screen resolution, " : ""}GitDesktop shows files up to ${state.limit.toLocaleString()} lines.`,
      };
    case "image":
      return { title: `Picture, ${formatBytes(state.size)}` };
    case "undrawable":
      return {
        title: "This picture can't be drawn",
        detail: formatBytes(state.size),
      };
    case "binary":
      return { title: `Binary file, ${formatBytes(state.size)}` };
    case "tooLarge":
      // Without a size it is a picture with too many pixels, however small the file.
      return state.size === null
        ? { title: "This file is too large to show" }
        : {
            title: `This file is ${formatBytes(state.size)}`,
            // The cap is 20,000,000 bytes, 19.1 of the MB that the size is counted in.
            detail: "GitDesktop shows files up to 19 MB.",
          };
    case "unreadable":
      return {
        title: "This file can't be shown",
        detail: "It starts like a picture, but GitDesktop can't read it.",
      };
    case "link":
      return state.target === null
        ? {
            title: "This is a link",
            detail:
              "GitDesktop can't show where it points, and doesn't follow it.",
          }
        : {
            title: `Link to ${state.target}`,
            detail:
              "GitDesktop shows where a link points and doesn't follow it.",
          };
    case "behindLink":
      return {
        title: "This path is inside a linked folder",
        detail: "GitDesktop doesn't follow links, so it doesn't open the file.",
      };
    case "submodule":
      return {
        title: "This is a submodule",
        detail:
          "It is a repository of its own, so there is no text to show here.",
      };
    case "folder":
      return { title: "This is a folder", detail: "There is no text to show." };
    case "absent":
      return {
        title: `Nothing at this path ${askedFor}`,
        detail: onForge
          ? "It may have been renamed or deleted, or be a submodule."
          : "It may have been renamed or deleted.",
      };
    default:
      return state satisfies never;
  }
}

export function FileStateBody({
  state,
  words: { title, detail },
  name,
  opens,
  onBroken,
}: {
  state: FileState;
  words: StateWords;
  name: string;
  /** Null while the file on screen isn't the one on disk. */
  opens: FileOpens | null;
  /** The picture on screen can't be drawn. */
  onBroken: () => void;
}) {
  switch (state.kind) {
    case "image":
      return (
        <Picture
          base64={state.base64}
          mime={state.mime}
          size={state.size}
          name={name}
          onBroken={onBroken}
        />
      );
    case "undrawable":
    case "unreadable":
    case "binary":
      return (
        <CenteredMessage title={title} detail={detail}>
          {opens ? (
            <>
              <DefaultButton opens={opens} />
              <RevealButton opens={opens} />
            </>
          ) : null}
        </CenteredMessage>
      );
    case "tooManyLines":
    case "tooLarge":
      return (
        <CenteredMessage title={title} detail={detail}>
          {opens ? (
            <>
              <EditorButton editor={opens.editor} />
              <RevealButton opens={opens} />
            </>
          ) : null}
        </CenteredMessage>
      );
    case "link": {
      const { target } = state;
      if (target === null)
        return <CenteredMessage title={title} detail={detail} />;
      return (
        <CenteredMessage
          title={
            <span
              dir="ltr"
              className="line-clamp-3 max-w-md break-all"
              onMouseEnter={clipTitleFromText}
            >
              {title}
            </span>
          }
          detail={detail}
        >
          <OpenButton onClick={() => void copyText(target, "Target copied")}>
            Copy target
          </OpenButton>
        </CenteredMessage>
      );
    }
    default:
      return <CenteredMessage title={title} detail={detail} />;
  }
}
