import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { focusGuarded } from "@/components/confirm-swap-focus";
import { InfoNote } from "@/components/info-note";
import { BlameDialog } from "@/features/history/BlameDialog";
import { FileHistoryDialog } from "@/features/history/FileHistoryDialog";
import {
  notInWorkingTree,
  openWorkingFileAction,
  revealWorkingPath,
  runOpenWorkingFile,
} from "@/features/repository/open-changed-file";
import { copyText } from "@/lib/clipboard";
import { focusIsLost } from "@/lib/focus-lost";
import { decodeBase64Bytes } from "@/lib/git/api";
import { formatBinding, isWindows } from "@/lib/hotkeys/binding";
import { useEffectiveBindings } from "@/lib/hotkeys/hotkeys";
import { useSettings } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { cn } from "@/lib/utils";
import type { LineJump } from "./FileRows";
import {
  type FileState,
  FileStateBody,
  stateWords,
  useDrawnLineLimit,
} from "./FileStates";
import { FileTextPane } from "./FileTextPane";
import { FileToolbar, type HeldReason, type SvgSide } from "./FileToolbar";
import { decodeFileText } from "./file-text";
import { movedLine, typedLine } from "./line-positions";
import { spoken, versionLabel } from "./version-label";
import type { DeletedIn, FileVersion } from "./view-offer";
import type { FileText, ViewedFile } from "./viewed-file";

const SVG_MIME = "image/svg+xml";
const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);

const OLDER_NOTE: Record<DeletedIn, (asked: string, shown: string) => string> =
  {
    commit: (asked, shown) =>
      `Deleted in ${asked}. This is the version before it, ${shown}.`,
    changes: (_, shown) =>
      `Deleted in these changes. This is the version before them, ${shown}.`,
    workingTree: () =>
      "Deleted from your working tree. This is the last committed version.",
  };

const LOSSY_UTF16 =
  "Some of this file isn't valid UTF-16, so some characters may be wrong.";
const LOSSY_NOTE: Record<FileText["encoding"], string> = {
  "utf-8": "This file isn't UTF-8, so some characters may be wrong.",
  "utf-16le": LOSSY_UTF16,
  "utf-16be": LOSSY_UTF16,
};

/** What no program opens as a file. */
const NOT_A_FILE: ReadonlySet<ViewedFile["kind"]> = new Set([
  "link",
  "behindLink",
  "folder",
  "submodule",
] as const);

/** Why a file without any text on screen has nothing to search, blame or copy, where "not a text
 *  file" would be a guess. */
const NO_TEXT: Partial<
  Record<ViewedFile["kind"], { reason: string; inMenu: string }>
> = {
  tooLarge: {
    reason: "This file is too large to show here.",
    inMenu: "too large",
  },
  unreadable: {
    reason: "This file can't be shown here.",
    inMenu: "can't be read",
  },
  absent: { reason: "There is no file at this path.", inMenu: "no file" },
};

/** What the toast says once the file is copied. Where both hold, the NUL is named: it can cost the
 *  rest of the paste, and the note above the text tells of the characters. */
function copiedWords({ text, lossy }: FileText): string {
  switch (true) {
    case text.includes("\0"):
      return "File copied. Some programs stop pasting at its first NUL character.";
    case lossy:
      return "File copied. Some characters may be wrong.";
    default:
      return "File copied";
  }
}

/** The text on screen, one object for as long as it reads the same: find's cache, the colors and
 *  the rows all hang on its lines. */
interface SteadyText {
  given: FileText | null;
  file: FileText | null;
}

/**
 * Everything under the dialog's title: the toolbar, the notes, and the file as rows or as one of
 * its other states. `view` is what is drawn, `current` the read's own answer; they differ while a
 * file that was deleted meanwhile stays on screen (`gone`).
 */
export function FileContents({
  repoPath,
  path,
  name,
  version,
  view,
  current,
  gone,
  label,
  olderId,
  hasHistory,
  open,
  onOpenChange,
  popupRef,
  hostRef,
  scrollerRef,
  onSay,
}: {
  repoPath: string;
  path: string;
  name: string;
  version: FileVersion;
  view: ViewedFile;
  current: ViewedFile;
  gone: boolean;
  /** The words of the version drawn. */
  label: string;
  /** What names the older version an answer fell back to: its own id once known. */
  olderId: string | null;
  hasHistory: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  popupRef: RefObject<HTMLDivElement | null>;
  /** Takes the focus an arm took away with it, while there are no rows. */
  hostRef: RefObject<HTMLDivElement | null>;
  scrollerRef: RefObject<HTMLDivElement | null>;
  /** Puts words in the dialog's status line; stable. */
  onSay: (text: string) => void;
}): ReactNode {
  // ------------------------------------------------------------ an SVG's two sides
  const [svgSide, setSvgSide] = useState<SvgSide>("preview");
  const svg = view.kind === "image" && view.mime === SVG_MIME ? view : null;
  const showsRaw = svg !== null && svgSide === "raw";
  const onPreview = svg !== null && !showsRaw;
  const rawOf = showsRaw ? svg.base64 : null;
  const svgSource = useMemo(
    () => (rawOf === null ? null : decodeFileText(decodeBase64Bytes(rawOf))),
    [rawOf],
  );

  // ------------------------------------------------------------ the text drawn
  const shownText = (() => {
    switch (true) {
      case view.kind === "text" || view.kind === "lfsPointer":
        return view.text;
      case showsRaw:
        return svgSource;
      default:
        return null;
    }
  })();
  const [steady, setSteady] = useState<SteadyText>({
    given: shownText,
    file: shownText,
  });
  const [markedLine, setMarkedLine] = useState<number | null>(null);
  /** What was typed into the line field since the mark was last set or taken away by hand; null
   *  while the field shows the mark's own number. */
  const [typed, setTyped] = useState<string | null>(null);
  const [lineNote, setLineNote] = useState<string | null>(null);
  const [jump, setJump] = useState<LineJump | null>(null);
  /** What there is to say, a new object each time, so that the same words are said again. */
  const [said, setSaid] = useState({ text: "" });
  const say = (text: string) => setSaid({ text });
  const told = useRef<object | null>(null);
  // Once each: a hidden tab's effects run again when it is shown.
  useEffect(() => {
    if (told.current === said) return;
    told.current = said;
    onSay(said.text);
  }, [said, onSay]);
  /** What this pass has to say, once it is known what changed. */
  const news: string[] = [];
  let drawn = steady.file;
  if (steady.given !== shownText) {
    const same = shownText !== null && shownText.text === steady.file?.text;
    drawn = same ? steady.file : shownText;
    setSteady({ given: shownText, file: drawn });
    if (!same) {
      if (markedLine !== null) {
        const at =
          steady.file &&
          shownText &&
          movedLine(steady.file.lines, shownText.lines, markedLine - 1);
        const line = at === null ? null : at + 1;
        setMarkedLine(line);
        if (line === null) {
          const note = `The file changed, so the mark on line ${markedLine} is gone.`;
          setLineNote(note);
          news.push(note);
        }
      }
    }
  }
  const lineCount = drawn?.lines.length ?? 0;
  const lineLimit = useDrawnLineLimit(lineCount);
  const tooManyLines = lineCount > lineLimit;
  const drawsRows = drawn !== null && lineCount > 0 && !tooManyLines;

  // By hand, since the React Compiler leaves this component out (a `switch (true)` over
  // expressions) and the rows are only spared a render while this stays one function.
  const markLine = useCallback(
    (line: number) => {
      const unmarks = markedLine === line;
      setMarkedLine(unmarks ? null : line);
      setTyped(null);
      setLineNote(null);
      setSaid({ text: unmarks ? "Mark removed." : `Line ${line}` });
      scrollerRef.current?.focus({ preventScroll: true });
    },
    [markedLine, scrollerRef],
  );
  const lineText = typed ?? (markedLine === null ? "" : String(markedLine));
  const goToLine = () => {
    const line = typedLine(lineText, lineCount);
    if (line === null) {
      // An emptied field takes the mark away, as a second press on the number does.
      if (markedLine === null) return;
      setMarkedLine(null);
      setTyped(null);
      say("Mark removed.");
      return;
    }
    setMarkedLine(line);
    setTyped(null);
    setLineNote(null);
    setJump((was) => ({ line, seq: (was?.seq ?? 0) + 1 }));
    say(`Line ${line}`);
    focusGuarded(scrollerRef.current);
  };
  const changeSide = (side: SvgSide) => {
    if (side === svgSide) return;
    setSvgSide(side);
    setMarkedLine(null);
    setTyped(null);
    setLineNote(null);
  };

  // ------------------------------------------------------------ a file without rows
  const asked = versionLabel(version.rev);
  /** The bytes of a picture that couldn't be drawn. */
  const [broken, setBroken] = useState<string | null>(null);
  const state: FileState | null = (() => {
    switch (true) {
      case drawsRows:
        return null;
      case tooManyLines:
        return { kind: "tooManyLines", lineCount, limit: lineLimit };
      case drawn !== null || view.kind === "text" || view.kind === "lfsPointer":
        return { kind: "empty" };
      // Its root is an `svg`, and a NUL further on makes the rest no text.
      case showsRaw:
        return { kind: "binary", size: svg.size, shown: svg.shown };
      case view.kind === "image" && view.base64 === broken:
        return { kind: "undrawable", size: view.size };
      default:
        return view;
    }
  })();
  const words =
    state &&
    stateWords(
      state,
      version.rev === null ? "in your working tree" : `in ${asked}`,
      version.source !== "local",
    );

  // ------------------------------------------------------------ the notes
  const fallsBack = current.kind !== "absent" && current.shown.older;
  /** At most one about the version, told apart by what it is about: an older version's words
   *  change when its id becomes known. */
  const versionNote = (() => {
    switch (true) {
      case gone:
        return {
          about: "gone",
          text:
            view.kind === "image" && !showsRaw
              ? "This file was deleted. This is the last picture GitDesktop read."
              : "This file was deleted. This is the last text GitDesktop read.",
        };
      case fallsBack:
        return {
          about: "older",
          text: OLDER_NOTE[version.deletedIn](asked, versionLabel(olderId)),
        };
      default:
        return null;
    }
  })();
  const pointerNote =
    view.kind === "lfsPointer"
      ? "This is a Git LFS pointer. Git keeps the file itself outside the repository."
      : null;
  const lossyNote =
    drawsRows && shownText?.lossy ? LOSSY_NOTE[shownText.encoding] : null;
  // What the reader opened is said, then each change of it, once; nothing outlasts what it is about.
  const about = versionNote?.about ?? null;
  const kind =
    state?.kind === "link" && state.target !== null
      ? `link to ${state.target}`
      : (state?.kind ?? null);
  const stated = words && spoken(words.title, words.detail);
  const [noted, setNoted] = useState<{
    side: SvgSide;
    about: string | null;
    pointerNote: string | null;
    lossyNote: string | null;
    kind: string | null;
    /** A file that grows is read every few seconds: its new size only takes the old words away. */
    stated: string | null;
  } | null>(null);
  const sideChanged = noted !== null && noted.side !== svgSide;
  const changed =
    sideChanged ||
    noted?.about !== about ||
    noted.pointerNote !== pointerNote ||
    noted.lossyNote !== lossyNote ||
    noted.kind !== kind ||
    noted.stated !== stated;
  if (changed) {
    setNoted({ side: svgSide, about, pointerNote, lossyNote, kind, stated });
    if (sideChanged && kind !== "undrawable")
      news.push(showsRaw ? "Showing the source" : "Showing the picture");
    if (versionNote && noted?.about !== about) news.push(versionNote.text);
    if (pointerNote && noted?.pointerNote !== pointerNote)
      news.push(pointerNote);
    if (lossyNote && noted?.lossyNote !== lossyNote) news.push(lossyNote);
    if (stated && noted?.kind !== kind && !(sideChanged && kind === "image"))
      news.push(stated);
  }
  if (news.length > 0 || (changed && said.text !== "")) say(spoken(...news));

  // ------------------------------------------------------------ what can be done with it
  /** The version Blame was opened on, null while it is closed. Held, since a refresh under the
   *  dialog can move the viewer to another version or to none. */
  const [blaming, setBlaming] = useState<{ rev: string | undefined } | null>(
    null,
  );
  const [readingHistory, setReadingHistory] = useState(false);
  // A commit opened from Blame is under this dialog, so it closes too. Blame closes itself and then
  // opens the commit, in one handler: a move made after that close and before the commit that takes
  // Blame away is that one. Any other move while Blame is open leaves the viewer alone.
  const blameClosed = useRef(false);
  const setBlame = (shown: boolean) => {
    blameClosed.current = !shown;
    setBlaming(shown ? { rev: blameRev } : null);
  };
  useEffect(() => {
    if (!blaming) return;
    return useUiStore.subscribe((now, was) => {
      if (blameClosed.current && now.interactionEpoch !== was.interactionEpoch)
        onOpenChange(false);
    });
  }, [blaming, onOpenChange]);

  const settings = useSettings();
  const editorPath = (settings.data?.externalEditor ?? "").trim();
  const editorName =
    (settings.data?.externalEditorName ?? "").trim() || "editor";
  const openVia = (via: "editor" | "default") =>
    void runOpenWorkingFile(
      openWorkingFileAction({
        relPath: path,
        repoPath,
        editorPath,
        windows: isWindows,
        via,
      }),
      repoPath,
      notInWorkingTree,
      "refuse",
    );
  const opens = {
    editor: editorPath
      ? { name: editorName, open: () => openVia("editor") }
      : null,
    openDefault: () => openVia("default"),
    reveal: () =>
      void revealWorkingPath({ relPath: path, repoPath, windows: isWindows }),
  };
  /** Whether the file on screen is the one on disk. */
  const openable =
    !gone && current.kind !== "absent" && current.shown.rev === null;

  const noText = NO_TEXT[view.kind];
  const lineHeld: HeldReason = (() => {
    switch (true) {
      case onPreview:
        return "Switch to Raw to go to a line.";
      case tooManyLines:
        return "This file has too many lines to show here.";
      case drawsRows:
        return null;
      default:
        return noText?.reason ?? "There are no lines to go to.";
    }
  })();
  const findHeld: HeldReason = (() => {
    switch (true) {
      case onPreview:
        return "Switch to Raw to search.";
      case shownText === null:
        return noText?.reason ?? "Only text can be searched.";
      case lineCount === 0:
        return "This file is empty.";
      case tooManyLines:
        return "This file has too many lines to search here.";
      default:
        return null;
    }
  })();
  const blameHeld: HeldReason = (() => {
    switch (true) {
      case gone && current.kind === "absent":
        return "This file was deleted.";
      case version.source !== "local":
        return "This version was read online, so Blame isn't available here.";
      case onPreview:
        return "Switch to Raw to blame its lines.";
      case shownText === null:
        return noText?.reason ?? "Only a text file has lines to blame.";
      case tooManyLines:
        return "This file has too many lines to blame here.";
      default:
        return null;
    }
  })();
  const bindings = useEffectiveBindings();
  const findChord =
    bindings.get("focus-filter") ?? bindings.get("find-in-page") ?? null;
  const copyHeld = (() => {
    switch (true) {
      case onPreview:
        return "switch to Raw first";
      case shownText === null:
        return noText?.inMenu ?? "not a text file";
      default:
        return null;
    }
  })();
  const blameRev =
    current.kind === "absent"
      ? undefined
      : ((fallsBack ? olderId : current.shown.rev) ?? undefined);

  // ------------------------------------------------------------ the arm under the notes
  const arm = `${state?.kind ?? "rows"}:${svg ? svgSide : ""}`;
  const lastArm = useRef(arm);
  // The dialog's own landing doesn't see a change of arm in here.
  useLayoutEffect(() => {
    if (lastArm.current === arm) return;
    lastArm.current = arm;
    if (focusIsLost())
      (scrollerRef.current ?? hostRef.current)?.focus({ preventScroll: true });
  }, [arm, scrollerRef, hostRef]);

  return (
    <div
      className={cn(
        "@container/file-view flex min-h-0 flex-1 flex-col",
        // A drag that leaves one of these would select the rows behind it.
        (blaming || readingHistory) && "select-none",
      )}
    >
      <FileToolbar
        repoPath={repoPath}
        path={path}
        lineText={lineText}
        lineTotal={shownText === null ? "–" : lineCount.toLocaleString()}
        lineHeld={lineHeld}
        onLineText={setTyped}
        onGoToLine={goToLine}
        note={lineNote}
        svgSide={svg ? svgSide : null}
        onSvgSide={changeSide}
        findHeld={findHeld}
        findKeys={findChord && formatBinding(findChord)}
        history={hasHistory}
        blameHeld={blameHeld}
        onBlame={() => setBlame(true)}
        onHistory={() => setReadingHistory(true)}
        workingTree={version.rev === null}
        opens={{ ...opens, held: !openable }}
        hasFile={!NOT_A_FILE.has(view.kind)}
        onCopyFile={() => {
          if (shownText === null) return;
          const { bom, text } = shownText;
          void copyText(
            bom ? BYTE_ORDER_MARK + text : text,
            copiedWords(shownText),
          );
        }}
        copyHeld={copyHeld}
      />
      {versionNote ? <InfoNote>{versionNote.text}</InfoNote> : null}
      {pointerNote ? <InfoNote>{pointerNote}</InfoNote> : null}
      {lossyNote ? <InfoNote>{lossyNote}</InfoNote> : null}
      {state === null && drawn !== null ? (
        <FileTextPane
          repoPath={repoPath}
          path={path}
          name={name}
          label={label}
          shownRev={
            gone || current.kind === "absent" ? null : current.shown.rev
          }
          file={drawn}
          open={open}
          markedLine={markedLine}
          jump={jump}
          popupRef={popupRef}
          hostRef={hostRef}
          scrollerRef={scrollerRef}
          onMarkLine={markLine}
        />
      ) : null}
      {state && words ? (
        <FileStateBody
          state={state}
          words={words}
          name={name}
          opens={openable ? opens : null}
          onBroken={() => setBroken(view.kind === "image" ? view.base64 : null)}
        />
      ) : null}
      {blaming ? (
        <BlameDialog
          repoPath={repoPath}
          path={path}
          rev={blaming.rev}
          open
          onOpenChange={setBlame}
        />
      ) : null}
      {readingHistory ? (
        <FileHistoryDialog
          repoPath={repoPath}
          path={path}
          open
          onOpenChange={setReadingHistory}
        />
      ) : null}
    </div>
  );
}
