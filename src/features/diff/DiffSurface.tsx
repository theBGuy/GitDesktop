import type { DiffAST, DiffFileHighlighter } from "@git-diff-view/core";
import {
  DiffFile,
  DiffModeEnum,
  DiffView,
  DiffViewWithMultiSelect,
  type DiffViewWithMultiSelectRef,
  highlighter,
  type LineRange,
  type MultiSelectResult,
  type MultiSelectState,
  SplitSide,
} from "@git-diff-view/react";
import { FileIcon, GearSixIcon } from "@phosphor-icons/react";
import type { UseQueryResult } from "@tanstack/react-query";
import {
  createContext,
  Fragment,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type Ref,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { LabeledGroup } from "@/components/form/labeled-group";
import { InfoNote } from "@/components/info-note";
import { PathText } from "@/components/path-text";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Radio, RadioGroup } from "@/components/ui/radio-group";
import { Separator } from "@/components/ui/separator";
import {
  ADDING_DISCARD_BODY,
  discardPromptReturnsTo,
  useDiscardGuard,
} from "@/components/use-discard-guard";
import { DegradedListNotice } from "@/features/conversations/ConversationListPanel";
import {
  detailNoticeMessage,
  offlinePendingMessage,
  refreshFailed,
} from "@/features/conversations/remote-section-state";
import { FIND_SKIP_ATTR } from "@/features/find/find-dom";
import { useFindScope } from "@/features/find/use-find-scope";
import { focusIsLost } from "@/lib/focus-lost";
import { decodeBase64Utf8, type FileBytes } from "@/lib/git/api";
import {
  classifyHeaderOnlyDiff,
  type HeaderOnlyDiff,
  headerOnlyMessage,
  modeChangeMessage,
  type TypechangeHalves,
  typechangeHalves,
  withBlankContextSpaces,
} from "@/lib/git/diff-split";
import type { FileDiff } from "@/lib/git/types";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import type { AppSettings, CustomLanguage } from "@/lib/settings/api";
import {
  useHideWhitespace,
  useSetHideWhitespace,
} from "@/lib/settings/hide-whitespace";
import { useSettings, useSettingsFieldWriter } from "@/lib/settings/queries";
import { useRepoVisitKey } from "@/lib/stores/repo-visit";
import { useUiStore } from "@/lib/stores/ui";
import { useEffectiveSyntax } from "@/lib/syntax/queries";
import { toastError } from "@/lib/toast";
import { useContainerWidth } from "@/lib/use-container-width";
import {
  ARIA_DISABLED_CLASS,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { useIsDark } from "@/lib/use-is-dark";
import { useLatestRef } from "@/lib/use-latest-ref";
import { useRetained } from "@/lib/use-retained";
import { cn } from "@/lib/utils";
import { BinaryFileSummary } from "./BinaryFileSummary";
import {
  type CutLine,
  capDiffText,
  DIFF_LINE_CAP,
  DIFF_MAX_LINE_CHARS,
  DIFF_MEGA_LINE_CHARS,
  HIGHLIGHT_MAX_LINES,
  hasLineLongerThan,
  highlightCostLength,
  isCutShort,
  longestLineLength,
  NO_CUT_LINES,
  realLineCount,
  restsLength,
  restsText,
  shortenLongLines,
} from "./cap-diff";
import { DiffErrorBoundary } from "./DiffErrorBoundary";
import { DiffLanguagePicker } from "./DiffLanguagePicker";
import { DIFF_PANE_ROOT_CLASS, DiffPathRow } from "./DiffPathRow";
import { DiffPlaceholder } from "./DiffPlaceholder";
import { diffLang, fileExt } from "./diff-lang";
import {
  useDiffPaneHold,
  useInDiffPaneSlot,
  useReportPaneSettled,
} from "./diff-pane-hold";
import { HOLD_BOUND_MS } from "./diff-pane-slots";
import { noBuildMessage } from "./diff-resting-message";
import { usePaintedPublish } from "./file-slot";
import { base64Bytes } from "./forge-whitespace";
import type { Assert, IsData } from "./held-data";
import {
  type AnchorRegistry,
  anchorKey,
  createAnchorRegistry,
  type PaintedCut,
  type PaneReport,
  samePaneReport,
} from "./painted-view";
import "./code-highlight.css";
import {
  contentSourceKey,
  type DiffContentSource,
  FORGE_CONTENT_BUDGET_BYTES,
  type ForgePatch,
  useFileAtSource,
} from "./content-source";
import {
  anchorRow,
  anchorRows,
  anchorScrollTop,
  captureLineAnchor,
  diffRendersRows,
  type LineAnchor,
  landHunkFocus,
  PANE_SCROLL_KEYS,
  RESTORE_BOUND_MS,
  restoreDecision,
} from "./diff-rows";
import { DiffRowsRoot } from "./diff-rows-root";
import { drawnLayout } from "./drawn-layout";
import {
  createEditorKeep,
  DiffRowsHeldContext,
  type EditorKeep,
  KeptRow,
  type KeptToken,
  ShownRecordContext,
  useEditorKeepVersion,
} from "./editor-keep";
import {
  changesSince,
  contentBuildGate,
  contentReadsKey,
  contentUpgradeGate,
  type Painted,
  paintedAfter,
} from "./file-content-gate";
import { HUNK_SCOPED_MAX_LINES, hunkScopedProcessAST } from "./gap-isolation";
import {
  HIGHLIGHT_MAX_CHARS_HLJS,
  HIGHLIGHT_MAX_CHARS_SHIKI,
} from "./highlight-budget";
import {
  hunkScopedHljsHighlighter,
  installHljsGapIsolation,
} from "./hljs-gap-isolation";
import { installPatchedJsGrammars } from "./hljs-ts-no-jsx";
import { hunksMatchContent } from "./hunk-match";
import { ImageDiff, ImagePanes, type ImageRevs, imageMime } from "./ImageDiff";
import { withLineRests } from "./line-rests";
import {
  canPreviewMarkdown,
  type MarkdownDiffView,
  MarkdownDocPreview,
  MarkdownViewToggle,
} from "./MarkdownPreview";
import {
  ensureBuiltinShikiLang,
  ensureShikiGrammars,
  isBuiltinShikiLang,
  isShikiLang,
  SYNTAX_LINE_CAP,
  shikiDiffHighlighter,
} from "./shiki-highlighter";
import { type LineKeeper, SnapshotMark } from "./snapshot-mark";
import { SPLIT_MIN_CONTAINER_PX } from "./split-threshold";
import { ensureCustomLanguages } from "./syntax";
import { type StagingSide, UNDECODABLE_NOTE_COPY } from "./undecodable-note";
import { useConnectedRoot } from "./use-connected-root";
import {
  useFocusOnControlsSwap,
  useHiddenTriggerFocus,
} from "./use-hidden-trigger-focus";
import { useWorkerHighlight, type WorkerAsts } from "./use-worker-highlight";
import {
  DIFF_EDITOR_SELECTOR,
  diffEditorOpen,
  LAYOUT_COMPOSER_HELD,
  lineComposerOpen,
  SHOW_FULL_COMPOSER_HELD,
  SHOW_WHITESPACE_LABEL,
  WHITESPACE_COMPOSER_HELD,
  WHITESPACE_ONLY_MESSAGE,
  WHITESPACE_SHEET_STAGING_NOTE,
  whitespaceComposerOpen,
} from "./whitespace-mode";

/** Raw/Preview's twin of the layout flip's held reason: Preview unmounts the
 *  rows, and an editor open in them would lose its text. */
const PREVIEW_COMPOSER_HELD =
  "Finish or close the comment you're writing, then switch between Raw and Preview.";

/**
 * A line-anchored annotation rendered under a diff line (e.g. a PR review
 * thread), always-visible in both Unified and Split modes.
 *
 * `extendData` holds ONE entry per line per side — duplicates silently
 * last-write-win — so callers must pre-group same-side+line items into one
 * placement (as PrFilesPane does). Anchors past the large-diff cap don't
 * render until "Show full diff".
 *
 * An anchor is a PLACEMENT, data only: held rows and a held arm keep it for as
 * long as an editor holds them, and compare it by value. Its body comes from
 * the host's `renderAnchor`, read live on every render and never stored, so
 * a held row draws the host's current items and handlers.
 */
export interface DiffLineAnchor {
  side: "old" | "new";
  /** 1-based line number in that side's file. */
  line: number;
  /** The host's ids of the items this row draws, resolved by `renderAnchor`. */
  items: readonly string[];
  /** The ids of the editors this row can host (`reply:<thread id>`,
   *  `edit:<comment id>`, `draft:<draft id>`): an editor open in it is put
   *  back after a remount of the rows only when the row still lists its id. */
  ids?: readonly string[];
}
// Held across a hold and compared by value, so nothing callable may be
// reachable from it (held-data.ts; `tsc -b` fails this line otherwise).
export type DiffLineAnchorIsData = Assert<IsData<DiffLineAnchor>>;

/**
 * An inline composer opened from a diff line: a click on a line number (or a
 * drag along the gutter) selects, and the "+" on a line of the diff itself, not
 * one expanded into view, opens a slot BELOW it, for the selected lines when it
 * is one of them (an open composer's own "+" changes nothing). Any surface
 * (PR review, commit comments) can reuse it. Absent = the plain vendored
 * `<DiffView>`, no clickable line numbers and no range-select wrapper — this
 * component also backs history/working-tree diffs.
 *
 * `render` receives the anchored `line` (a range's END), `fromLine` (its start,
 * undefined for a single line), the resolved `side`, an `onClose`, and
 * `rowsBehind`: the rows on screen are not yet built from the live `text`
 * (a deferred or held paint), so a line counted in that text isn't the one
 * drawn under the widget.
 */
export interface LineWidget {
  enabled: boolean;
  render: (args: {
    side: "new" | "old";
    line: number;
    fromLine?: number;
    onClose: () => void;
    /** Always passed here; optional so a test stand-in may omit it. */
    rowsBehind?: boolean;
  }) => ReactNode;
}

/** `rowsBehind` for the open widget, through context rather than the widget
 *  renderer's deps: the library memoizes its table on that renderer, so a flip
 *  re-renders the widget alone. */
const PaintedRowsBehindContext = createContext(false);

/** What a diff pane's rows draw NOW: `text` is the patch the rows on screen
 *  were built from (an arm that draws no rows names its own data's), `cut`
 *  what holds part of it back when something does, with the path and `-w`
 *  mark they were built with, the anchor rows mounted now (keys from
 *  `anchorKey`) and the items they draw. The pane's painted report, as
 *  painted-view.ts names it. */
interface RowsReport {
  path: string;
  text: string;
  cut: PaintedCut | null;
  whitespaceHidden: boolean;
  anchors: readonly string[];
  drawn: readonly string[];
}

/** How a pane report's rows came in: the arm's own read, the text arm's
 *  rows, or a typechange's text half. */
type RowsFrom = "read" | "rows" | "half";

function paneReportOf(rows: RowsReport, truncated: boolean): PaneReport {
  return {
    path: rows.path,
    patch: rows.text,
    whitespaceHidden: rows.whitespaceHidden,
    truncated,
    cut: rows.cut,
    anchors: rows.anchors,
    drawn: rows.drawn,
  };
}

function sameRows(a: RowsReport, b: RowsReport): boolean {
  return (
    a.text === b.text &&
    a.cut === b.cut &&
    a.path === b.path &&
    a.whitespaceHidden === b.whitespaceHidden &&
    a.anchors.length === b.anchors.length &&
    a.anchors.every((k, i) => k === b.anchors[i]) &&
    a.drawn.length === b.drawn.length &&
    a.drawn.every((k, i) => k === b.drawn[i])
  );
}

/** The host's anchor bodies for the rows below, read live by each row. */
const AnchorRenderContext = createContext<
  ((anchor: DiffLineAnchor) => ReactNode) | null
>(null);

/** Placements by value: the same rows, items and editor ids. */
function sameAnchors(
  a: readonly DiffLineAnchor[] | undefined,
  b: readonly DiffLineAnchor[] | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  const same = (x: readonly string[] = [], y: readonly string[] = []) =>
    x.length === y.length && x.every((k, i) => k === y[i]);
  return a.every((p, i) => {
    const q = b[i];
    return (
      p.side === q.side &&
      p.line === q.line &&
      same(p.items, q.items) &&
      same(p.ids, q.ids)
    );
  });
}

/** One anchor row: the host's current body for its placement. A null body
 *  (the host draws none of its items any more) mounts no chrome and no
 *  AnchorMount, so its ids are absent from the painted report's `drawn`, and
 *  the host lists any comment it still has whose id `drawn` lacks. */
function AnchorRow({
  data,
  keep,
  registry,
  whitespace,
}: {
  data: AnchorRowData;
  keep: EditorKeep;
  registry: AnchorRegistry;
  /** Valued like the composer wrapper, so the editor probes
   *  (whitespace-mode.ts) count an editor open in this row by the flips that
   *  rebuild it. */
  whitespace: boolean;
}) {
  const renderAnchor = useContext(AnchorRenderContext);
  const body = renderAnchor?.(data.anchor) ?? null;
  if (body === null || body === false) return null;
  const { side, line } = data.anchor;
  return (
    <div
      data-diff-anchor={whitespace ? "whitespace" : "layout"}
      className="border-y bg-background px-3 py-2 font-sans text-xs"
    >
      <KeptRow
        keep={keep}
        kind="anchor"
        side={side}
        line={line}
        file={data.file}
        record={data.record}
      >
        <AnchorMount
          registry={registry}
          anchor={anchorKey(side, line)}
          items={JSON.stringify(data.anchor.items)}
        />
        {body}
      </KeptRow>
    </div>
  );
}

/** Counts a line anchor's row, and the items its placement names, as mounted
 *  for exactly as long as it is. `items` is serialized, so a re-render with
 *  the same placement keeps the registration. */
function AnchorMount({
  registry,
  anchor,
  items,
}: {
  registry: AnchorRegistry;
  anchor: string;
  items: string;
}) {
  useLayoutEffect(
    () => registry.add(anchor, JSON.parse(items) as string[]),
    [registry, anchor, items],
  );
  return null;
}

function LineWidgetBody({
  render,
}: {
  render: (rowsBehind: boolean) => ReactNode;
}) {
  return render(useContext(PaintedRowsBehindContext));
}

/** A line on one side, and a normalized range of them (`from <= to`). */
type SideLine = { side: "old" | "new"; line: number };
type SideRange = { side: "old" | "new"; from: number; to: number };
/** A line comment: the line its composer sits under, and the lines it is on. */
type LineComment = SideLine & { range: SideRange };

/** The library's widget store: the line its one widget sits under, which only
 *  a "+", a confirmed discard, a close, a new view, a tab show and our own
 *  restore set. */
interface WidgetStore {
  getReadonlyState: () => {
    widgetSide?: SplitSide;
    widgetLineNumber?: number;
    setWidget: (widget: { side?: SplitSide; lineNumber?: number }) => void;
  };
}

/** The library's SplitSide enum (old=1, new=2) → our "old"/"new" tags, so the
 *  widget callback speaks the same side vocabulary as the anchors and drafts. */
const sideTag = (side: SplitSide): "new" | "old" =>
  side === SplitSide.old ? "old" : "new";
const splitSide = (side: "new" | "old"): SplitSide =>
  side === "old" ? SplitSide.old : SplitSide.new;

/** An open composer's lines when they are more than its own. */
const rangeOf = (open: { range: SideRange } | null): SideRange | null =>
  open !== null && open.range.from !== open.range.to ? open.range : null;

const sameRange = (a: SideRange, b: SideRange) =>
  a.side === b.side && a.from === b.from && a.to === b.to;

/** Whether closing the line composer would lose something: typed text, by the
 *  composers' own test, or an add still running. */
const holdsComment = (kept: KeptToken | null) =>
  kept !== null && (kept.busy || kept.text.trim() !== "");

function widgetLine(store: WidgetStore | null): SideLine | null {
  const { widgetSide, widgetLineNumber } = store?.getReadonlyState() ?? {};
  return widgetSide === undefined || widgetLineNumber === undefined
    ? null
    : { side: sideTag(widgetSide), line: widgetLineNumber };
}

/** Runs `onShown` once the library view it follows has run its effects: on its
 *  own mount and on a tab show. Once more a commit after the mount, when the
 *  library has named the rows it draws a selection on. */
function AfterRows({ onShown }: { onShown: () => void }) {
  const [named, setNamed] = useState(false);
  useEffect(() => {
    if (!named) setNamed(true);
    onShown();
  }, [named, onShown]);
  return null;
}

/** A (lineNumber, side)'s counterpart-side line number via the library's
 *  unified index, or null on any missing step or throw. Module scope: the
 *  React Compiler can't lower value blocks inside a try/catch. */
function crossSideLine(
  viewRef: { readonly current: DiffViewWithMultiSelectRef | null },
  lineNumber: number,
  fromSide: "old" | "new",
  toSide: "old" | "new",
): number | null {
  try {
    const instance = viewRef.current?.getDiffFileInstance();
    if (!instance) return null;
    const index = instance.getUnifiedLineIndexByLineNumber(
      lineNumber,
      splitSide(fromSide),
    );
    if (index == null || index < 0) return null;
    const item = instance.getUnifiedLine(index);
    const mapped = toSide === "old" ? item?.oldLineNumber : item?.newLineNumber;
    return typeof mapped === "number" ? mapped : null;
  } catch {
    return null;
  }
}

/** User syntax preferences threaded into diff building. */
export interface SyntaxPrefs {
  syntaxMap?: Record<string, string>;
  customLanguages?: CustomLanguage[];
}

/**
 * Which revisions to read each side's full file text from, so highlighting has
 * whole-file comment/string context (a hunk starting mid-block-comment would
 * otherwise mis-color everything after it). `null` = working tree; omit a side
 * when it has no version there (e.g. an added file's old side). The pair MUST
 * match the diff command's own old/new, or tokens map onto the wrong lines.
 */
export interface DiffContentRevs {
  oldRev?: string | null;
  newRev?: string | null;
}

/** `\n`-split segments in a string, allocation-free. A final newline's empty
 *  segment counts too: the coverage check is unaffected (it compares against
 *  the last real line) and the read-back budget errs one line tight.
 *  Diff-size gates use cap-diff's realLineCount instead. */
function countLines(s: string): number {
  let n = 1;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
  return n;
}

/**
 * The highest old/new line numbers a unified diff's hunk headers reference.
 * Content mode maps syntax onto the diff BY LINE NUMBER, so a stale, shorter
 * cached read (e.g. `:0` cached when the staged file was smaller, then it grew)
 * highlights only the lines it covers and leaves the rest plain —
 * {@link useFileContent} uses this to fall back to the hunk-only path.
 */
function diffMaxLineNumbers(diffText: string): { old: number; new: number } {
  let maxOld = 0;
  let maxNew = 0;
  const re = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;
  let m: RegExpExecArray | null = re.exec(diffText);
  while (m !== null) {
    const oldStart = Number(m[1]);
    const oldCount = m[2] === undefined ? 1 : Number(m[2]);
    const newStart = Number(m[3]);
    const newCount = m[4] === undefined ? 1 : Number(m[4]);
    if (oldCount > 0) maxOld = Math.max(maxOld, oldStart + oldCount - 1);
    if (newCount > 0) maxNew = Math.max(maxNew, newStart + newCount - 1);
    m = re.exec(diffText);
  }
  return { old: maxOld, new: maxNew };
}

/**
 * Whether the highlight.js singleton would skip this diff: hunk-only mode pads
 * each side to the highest line its hunks reference, and the core skips a side
 * whose padded length (that + 1, hence `>=`) passes SYNTAX_LINE_CAP. Content
 * mode never qualifies: its reads cap at HIGHLIGHT_MAX_LINES.
 */
function pastSyntaxCap(diffText: string): boolean {
  const max = diffMaxLineNumbers(diffText);
  return Math.max(max.old, max.new) >= SYNTAX_LINE_CAP;
}

type DiffViewMode = AppSettings["diffViewMode"];

/**
 * The persisted Unified/Split preference as the pane shows it, and its writer.
 * While `splitDisabled` (the pane is too narrow, see
 * {@link SPLIT_MIN_CONTAINER_PX}) the pane shows unified and the writer is
 * withheld: a persisted `split` must survive the narrow pane that hid it.
 */
export function useDiffViewMode(splitDisabled: boolean): {
  effective: DiffViewMode;
  write: (value: DiffViewMode) => void;
} {
  const settings = useSettings();
  const writeViewMode = useSettingsFieldWriter("diffViewMode", {
    onError: toastError,
  });
  const effective = splitDisabled
    ? "unified"
    : (settings.data?.diffViewMode ?? "unified");
  const write = (value: DiffViewMode) => {
    if (splitDisabled || !settings.data) return;
    writeViewMode(value);
  };
  return { effective, write };
}

/**
 * One rendered diff (a whole file or a single hunk) using the user's view
 * mode, theme, and syntax highlighting. Wrapped in a boundary because the
 * underlying renderer can throw while laying out certain diffs. The fallback
 * clears when the path or the text changes; the same diff keeps it until Try
 * again.
 */
export function GitDiffView({
  filePath,
  oldPath,
  text,
  repoPath,
  contentRevs,
  lineAnchors,
  renderAnchor,
  lineWidget,
  forceUnified,
  revealLanding,
  scrollerRef,
  rebuildsOnWhitespace,
  forgePatch,
  keepScope,
  dataIsPlaceholder,
  armHeld,
  onRowsHeld,
  whitespaceHidden,
  lineKeeper,
  onRows,
}: {
  filePath: string;
  /** The path the old side's whole-file read uses (a rename's source).
   *  Omitted = `filePath`, for hosts with no old side to read. */
  oldPath?: string;
  text: string;
  /** The diff's own repo, for reading full file text (highlight context). */
  repoPath?: string;
  contentRevs?: DiffContentRevs;
  /** Line-anchored annotations (e.g. PR review threads) rendered under a line. */
  lineAnchors?: DiffLineAnchor[];
  /** An anchor's body from the host's current items, or null when it lists
   *  none of them (the row then draws nothing). Passed straight through and
   *  read live, never stored. */
  renderAnchor?: (anchor: DiffLineAnchor) => ReactNode;
  /** Inline composer opened from a diff line. Absent = plain read-only diff. */
  lineWidget?: LineWidget;
  /** Render unified whatever the preference says — the measuring pane sets this
   *  when it's too narrow for split. Omitted = follow the preference. */
  forceUnified?: boolean;
  /** Where focus lands when Show full diff takes its own button away and the
   *  diff's own group isn't mounted to take it (the host's path-row controls),
   *  and when the error pane appears or goes. Omitted = a sink beside the diff. */
  revealLanding?: { readonly current: HTMLElement | null };
  /** The host's scroller, whose top visible line a split/unified switch or a
   *  Show full diff expand keeps. Omitted = no restore. */
  scrollerRef?: { readonly current: HTMLElement | null };
  /** The host re-reads this diff on a whitespace flip (DiffContent's
   *  `whitespaceControl`), so an open composer holds that flip as well as a
   *  layout one. Omitted = a fixed patch only a layout flip rebuilds. */
  rebuildsOnWhitespace?: boolean;
  /** See {@link DiffContent}'s prop of the same name. */
  forgePatch?: ForgePatch;
  /** The record the host's rows belong to, for a diff that takes no
   *  `forgePatch` (a typechange's text half): a rebuild under it is judged
   *  for open editors rather than dropping them. `forgePatch.scope` wins. */
  keepScope?: string;
  /** `text` is the previous record's diff, painted while this one's loads:
   *  its build stays, whatever record `forgePatch.scope` names. */
  dataIsPlaceholder?: boolean;
  /** The host keeps these rows up over a diff of another kind until their
   *  editors close (DiffContent's arm hold): line submits read as held. */
  armHeld?: boolean;
  /** Takes whether the rows keep an earlier build for an open editor while
   *  this diff's replacement waits, and false when they unmount. */
  onRowsHeld?: (held: boolean) => void;
  /** `text` is a `-w` diff (the diff's `whitespaceHidden` mark): under
   *  `forgePatch`, the hunk-match guard compares lines as `-w` does. */
  whitespaceHidden?: boolean;
  /** Filled with the call that keeps the top visible line across a layout
   *  change above the rows in `scrollerRef` (see `useModeLineAnchor`). */
  lineKeeper?: { current: LineKeeper | null };
  /** Takes what the rows draw and mount, on mount and on each change, and
   *  nothing drawn when they unmount (DiffContent's report). */
  onRows?: (rows: RowsReport) => void;
}) {
  const sinkRef = useRef<HTMLSpanElement>(null);
  return (
    <>
      {/* Outside the error boundary, so the landing survives a failed build. */}
      {revealLanding === undefined && (
        <span ref={sinkRef} tabIndex={-1} className="sr-only" />
      )}
      <DiffErrorBoundary
        resetKey={`${filePath} ${text}`}
        landing={revealLanding ?? sinkRef}
      >
        <RenderedDiff
          filePath={filePath}
          oldPath={oldPath}
          text={text}
          repoPath={repoPath}
          contentRevs={contentRevs}
          lineAnchors={lineAnchors}
          renderAnchor={renderAnchor}
          lineWidget={lineWidget}
          forceUnified={forceUnified}
          revealLanding={revealLanding ?? sinkRef}
          scrollerRef={scrollerRef}
          rebuildsOnWhitespace={rebuildsOnWhitespace}
          forgePatch={forgePatch}
          keepScope={keepScope}
          dataIsPlaceholder={dataIsPlaceholder}
          armHeld={armHeld}
          onRowsHeld={onRowsHeld}
          whitespaceHidden={whitespaceHidden}
          lineKeeper={lineKeeper}
          onRows={onRows}
        />
      </DiffErrorBoundary>
    </>
  );
}

/**
 * Whether a diff of `textLength` chars is over the synchronous-tokenize budget
 * for the engine it routes to. Over budget for a Shiki language the sync path
 * skips highlighting and the worker tokenizes off-thread. Shared so the worker
 * call site computes engagement the SAME way {@link createDiffFile} does.
 */
export function overHighlightBudget(
  textLength: number,
  useShiki: boolean,
): boolean {
  const maxChars = useShiki
    ? HIGHLIGHT_MAX_CHARS_SHIKI
    : HIGHLIGHT_MAX_CHARS_HLJS;
  return textLength > maxChars;
}

// useShikiRouting's rebuild key while a diff is worker-routed: one stable
// identity, so a grammar load then never re-triggers a build.
const WORKER_ROUTED_GRAMMAR_STATE: Record<string, "ready" | "failed"> = {};

// An empty tree for a side whose AST the worker didn't supply; the renderer
// treats it as "no highlighting" (that side plain — fail-open).
const EMPTY_WORKER_AST: DiffAST = { type: "root", children: [] };

/**
 * A @git-diff-view highlighter backed by ASTs the worker already tokenized:
 * `getAST` looks the side up by its raw text, never by a hash of it: the view
 * draws the tree's own text. No engine on the main thread; a miss returns the
 * empty AST (that side plain). Handed to the view as
 * `registerHighlighter`, whose effect runs `initSyntax` on the view's OWN clone
 * in place — so the ASTs paint without rebuilding the DiffFile.
 * `name`/`type` must stay `"shiki"`/`"style"`: the core's re-entry guards
 * (DiffFile.initSyntax, File.doSyntax) bail on a highlighter matching the one
 * already applied, so a pair matching the interim "lowlight" pass would keep it.
 * Hunk-scoped like the worker's Shiki highlighter that produced the ASTs, so
 * both carry the same (absent) line cap and placeholder-skipping `processAST`.
 */
function precomputedHighlighter(asts: WorkerAsts): DiffFileHighlighter {
  return {
    name: "shiki",
    type: "style",
    maxLineToIgnoreSyntax: HUNK_SCOPED_MAX_LINES,
    setMaxLineToIgnoreSyntax: () => undefined,
    ignoreSyntaxHighlightList: [],
    setIgnoreSyntaxHighlightList: () => undefined,
    getAST: (raw: string) =>
      asts.sides.find((s) => s.raw === raw)?.ast ?? EMPTY_WORKER_AST,
    processAST: hunkScopedProcessAST,
    hasRegisteredCurrentLang: () => true,
  };
}
// Content mode reads and highlights BOTH whole files over IPC (≈2× the hunk
// path's cost), so it keeps the original, tighter 100KB budget.
const CONTENT_HIGHLIGHT_MAX_CHARS = 100_000;

// Pin the highlight.js singleton's line cap: the core gates its whole-buffer
// pass on the RECONSTRUCTED file's line count — the library's default 2000
// would drop a small edit deep in a big file. Placeholder lines tokenize at
// ~5–20µs (≤~200ms one-time here); real-content cost is bounded by the char
// budgets above. Past the cap, createDiffFile routes to the hunk-scoped hljs
// highlighter instead (see {@link pastSyntaxCap}).
highlighter.setMaxLineToIgnoreSyntax(SYNTAX_LINE_CAP);
// Same singleton, gap isolation: a hunk-reconstructed buffer is tokenized per
// contiguous non-blank run, so an unclosed construct at a hunk boundary can't
// bleed to EOF. An explicit call, not a side-effect import, so it can't be
// tree-shaken.
installHljsGapIsolation();
// Before any tokenize, and before ensureCustomLanguages (createDiffFile) so a
// user grammar registered under `typescript`/`tsx`/`javascript`/`markdown`
// still wins, and gives the id back to these when it goes.
installPatchedJsGrammars(highlighter.getHighlighterEngine());

/** Stands between the parts of a cache key. Half of a surrogate pair is in no
 *  text the app reads, so no other key or text can equal one that holds it. */
const KEY_SEPARATOR = String.fromCharCode(0xd800);

/**
 * Build a parsed `DiffFile` from unified-diff text, with syntax highlighting
 * when the file is small enough for the renderer to bother. Returns null for
 * blank text and for a build that failed, which `noBuildMessage` tells apart.
 * Exposed so callers that need the instance (e.g. the line-selection manager)
 * can build it directly.
 */
export function createDiffFile(
  filePath: string,
  text: string,
  prefs?: SyntaxPrefs,
  // Full old/new file text. When supplied, the renderer highlights the whole
  // files (correct comment/string state) and maps tokens onto the diff lines —
  // and switches to collapsible full-file context instead of a bare hunk.
  content?: { old: string | null; new: string | null },
  theme?: { readonly current: "light" | "dark" },
  // The lines `shortenLongLines` cut in `text`, whose heads and rests are colored
  // along.
  cutLines: readonly CutLine[] = [],
): DiffFile | null {
  if (!text.trim()) return null;
  try {
    // Before the language is looked up. An empty list goes too: it gives back the
    // ids that another list took. Cheap when unchanged.
    const customLanguages = prefs?.customLanguages;
    if (customLanguages) {
      ensureCustomLanguages(customLanguages);
    }
    const lang = diffLang(filePath, prefs?.syntaxMap);
    // Render via Shiki (VSCode-fidelity, TextMate) when the language carries a
    // full grammar — either a custom language that imported a `.tmLanguage.json`
    // or a built-in Shiki language like astro that highlight.js can't express.
    // Everything else uses highlight.js.
    const tmLang =
      lang && customLanguages?.find((c) => c.id === lang && c.tmGrammar);
    if (tmLang) ensureShikiGrammars([tmLang]);
    // Built-in Shiki grammars load lazily (useShikiRouting kicks that off), so
    // this synchronous build can only route to Shiki once the grammar is already
    // loaded. Until then a built-in Shiki language falls back to highlight.js /
    // plain; the rebuild that picks it up rides useShikiRouting's
    // `holdForGrammar` turning false.
    const useShiki = lang ? isShikiLang(lang) : false;
    // Gate on the char budget for the engine this diff routes to (see the
    // constants), counting both whole files in content mode since this pass
    // tokenizes them.
    const overBudget = (length: number) =>
      overHighlightBudget(highlightCostLength(length, content), useShiki);
    // Heads and rests never change the route: what doesn't fit goes without them.
    const rests = restsText(cutLines);
    const isCut = !!lang && cutLines.some(isCutShort);
    const withRests = isCut && !overBudget(text.length + restsLength(cutLines));
    const ownKey = withRests || (isCut && overBudget(text.length));
    const hunkText = withBlankContextSpaces(text);
    const data = {
      oldFile: {
        fileName: filePath,
        fileLang: lang,
        content: content?.old ?? null,
      },
      newFile: {
        fileName: filePath,
        fileLang: lang,
        content: content?.new ?? null,
      },
      hunks: [hunkText],
    };
    // The library keeps each side's colors under its drawn text, which two diffs
    // with different rests can share, so a build with rests gets a key of its own,
    // and so does one for the worker, whose answer the library refuses over colors
    // that it kept. The whole texts, never a hash: a kept entry's own text is drawn.
    const file = ownKey
      ? new DiffFile(
          filePath,
          content?.old ?? "",
          filePath,
          content?.new ?? "",
          data.hunks,
          lang,
          lang,
          [hunkText, rests, content?.old ?? "", content?.new ?? ""].join(
            KEY_SEPARATOR,
          ),
        )
      : DiffFile.createInstance(data);
    // Read through a ref at build time: the view re-themes its clone on a
    // toggle, while a build dependency would rebuild and drop expanded context.
    if (theme) file.initTheme(theme.current);
    file.initRaw();
    // Line count only picks the hljs highlighter: the singleton's whole-buffer
    // pass below the cap, the hunk-scoped one past it.
    if (lang && !overBudget(text.length)) {
      const engine = useShiki
        ? shikiDiffHighlighter()
        : pastSyntaxCap(text)
          ? hunkScopedHljsHighlighter
          : highlighter;
      file.initSyntax({
        registerHighlighter: withRests
          ? withLineRests(engine, file, cutLines)
          : engine,
      });
    }
    return file;
  } catch {
    return null;
  }
}

/** A whole-file read content mode can't use, judged from its exact sizes so
 *  it is never decoded (a local read is capped at the 20 MB image cap alone).
 *  A side past FORGE_CONTENT_BUDGET_BYTES fails `fitsBudget` once decoded,
 *  except one a byte-order mark puts over (the decoder drops the mark): that
 *  side alone is refused while its text would fit. */
function overContentBudget(bytes: FileBytes | null | undefined): boolean {
  if (!bytes) return false;
  return (
    bytes.tooLarge ||
    (bytes.size ?? 0) > FORGE_CONTENT_BUDGET_BYTES ||
    base64Bytes(bytes.base64) > FORGE_CONTENT_BUDGET_BYTES
  );
}

/**
 * Reads the full old/new file text for whole-file highlight context (content
 * mode). `content` is `{old,new}` for {@link createDiffFile}, or null when
 * content mode shouldn't apply (no revs, unreadable side, or a diff too big in
 * lines/chars). `pending` is true only while content mode WANTS to apply but
 * its reads haven't settled — callers gate on it so the diff is painted ONCE in
 * its final layout instead of hunk-only then rebuilt. `hold` is true while a
 * refresh's text and reads still disagree (see file-content-gate.ts): callers
 * keep their previous build on screen rather than build a paint the rest of
 * the refresh would restructure, so each refresh paints once. The rev pair MUST
 * match the diff's own old/new. `diffText`/`filePath` should already be
 * deferred.
 */
export function useFileContent(
  repoPath: string | undefined,
  filePath: string,
  // The old side's path: the diff's rename source, else `filePath`.
  oldPath: string,
  diffText: string,
  contentRevs?: DiffContentRevs,
  // Max diff size before content mode engages: each host's render cap, so a
  // capped render is never content mode. The staging view passes
  // stagingContentMaxLines(showFull), its own cap until Show full diff.
  maxDiffLines: number = DIFF_LINE_CAP,
  // Keep the shown build whatever its reads do (a view held on purpose).
  frozen = false,
  // The diff text came from a forge: the hunk-match guard gates content mode,
  // and an upgrade over a hunk-only paint waits for `release`.
  forgePatch?: ForgePatch,
  // An editor is open inside this diff (read only with `forgePatch`).
  editorOpen = false,
  // The record `diffText` belongs to (`forgePatch.scope`, deferred with the
  // text), and whether `diffText` is a previous record's placeholder paint.
  scope: string | undefined = forgePatch?.scope,
  placeholder = false,
  // `diffText` is a `-w` diff (its `whitespaceHidden` mark, deferred with
  // the text): the guard compares lines as `-w` does.
  whitespaceHidden = false,
): {
  content: { old: string; new: string } | null;
  pending: boolean;
  hold: boolean;
  /** An enabled side read is fetching, a refetch of cached data included. */
  fetching: boolean;
  /** A forge-patch diff's content build is ready and withheld until
   *  `release`, which the caller runs once it has kept the reader's line. */
  pendingUpgrade: boolean;
  release: () => void;
} {
  const oldRev = contentRevs?.oldRev;
  const newRev = contentRevs?.newRev;
  // A forge-patch host whose source isn't known yet reads nothing.
  const source = forgePatch === undefined ? "local" : forgePatch.source;
  const wantContent =
    !!repoPath &&
    !!contentRevs &&
    source !== null &&
    realLineCount(diffText) <= maxDiffLines;
  const oldQ = useFileAtSource({
    repo: repoPath ?? "",
    source: source ?? "local",
    rev: oldRev ?? null,
    path: oldPath,
    enabled: wantContent && oldRev !== undefined,
    maxBytes: FORGE_CONTENT_BUDGET_BYTES,
  });
  const newQ = useFileAtSource({
    repo: repoPath ?? "",
    source: source ?? "local",
    rev: newRev ?? null,
    path: filePath,
    enabled: wantContent && newRev !== undefined,
    maxBytes: FORGE_CONTENT_BUDGET_BYTES,
  });
  // An omitted side (undefined rev) has no version there → "" — gated on the
  // rev, not just the data, because a disabled `null` read shares the worktree
  // query key and would otherwise cache-hit the *other* side's content. A null
  // read with a defined rev = the file is absent there (added/deleted) → "",
  // and so does a refused one, whose payload carries no base64.
  const oldB64 = oldQ.data?.base64 ?? null;
  const newB64 = newQ.data?.base64 ?? null;
  const oldOver = oldRev !== undefined && overContentBudget(oldQ.data);
  const newOver = newRev !== undefined && overContentBudget(newQ.data);
  const oldText = useMemo(
    () =>
      oldRev !== undefined && oldB64 && !oldOver
        ? decodeBase64Utf8(oldB64)
        : "",
    [oldRev, oldB64, oldOver],
  );
  const newText = useMemo(
    () =>
      newRev !== undefined && newB64 && !newOver
        ? decodeBase64Utf8(newB64)
        : "",
    [newRev, newB64, newOver],
  );
  // Usable once the enabled side-reads settle and both files fit the highlight
  // budget (a 1-line change in a huge file stays hunk-only, no whole-file walk).
  const oldSettled =
    oldRev === undefined || !(oldQ.isPending && oldQ.errorUpdateCount === 0);
  const newSettled =
    newRev === undefined || !(newQ.isPending && newQ.errorUpdateCount === 0);
  // Both whole files are highlighted with no line cut, so a line past the cap
  // counts anywhere in them, also where the diff's own text doesn't show it.
  const fitsBudget = (s: string) =>
    s.length <= CONTENT_HIGHLIGHT_MAX_CHARS &&
    countLines(s) <= HIGHLIGHT_MAX_LINES &&
    !hasLineLongerThan(s, DIFF_MAX_LINE_CHARS);
  // Each side's read-back text must reach the highest line the diff references
  // (see diffMaxLineNumbers) — a stale, shorter read would half-highlight.
  const { old: maxOldLine, new: maxNewLine } = diffMaxLineNumbers(diffText);
  const covers = (s: string, max: number) => max === 0 || countLines(s) >= max;
  const settled = oldSettled && newSettled;
  const useContent =
    wantContent &&
    settled &&
    !oldOver &&
    !newOver &&
    (oldText !== "" || newText !== "") &&
    fitsBudget(oldText) &&
    fitsBudget(newText) &&
    covers(newText, maxNewLine) &&
    covers(oldText, maxOldLine) &&
    // A forge's text isn't built from these files: content mode lays them
    // around its hunks only when the text is exactly their change.
    (forgePatch === undefined ||
      hunksMatchContent(diffText, oldText, newText, {
        ignoreWhitespace: whitespaceHidden,
      }));
  // A forge-patch host's build on screen: its record, path and text, and the
  // content it was built with (null: hunk-only), recorded from its first paint.
  const [shown, setShown] = useState<{
    scope: string | undefined;
    path: string;
    text: string;
    content: { old: string; new: string } | null;
  } | null>(null);
  const fresh = useMemo(
    () => ({ old: oldText, new: newText }),
    [oldText, newText],
  );
  // Any build of this path counts against blanking it; its content counts
  // only for its own record, since another record's identical text says
  // nothing about the lines outside its hunks. A placeholder paint is the
  // previous record's diff, so it keeps that record's build.
  const pathOnScreen = shown !== null && shown.path === filePath;
  const textOnScreen =
    pathOnScreen &&
    shown.text === diffText &&
    (placeholder || shown.scope === scope);
  const shownContent = textOnScreen ? shown.content : null;
  const upgrade =
    forgePatch !== undefined
      ? contentUpgradeGate({
          forge: source !== null && source !== "local",
          wanted: wantContent,
          onScreen: textOnScreen,
          contentShown: shownContent !== null,
          pathOnScreen,
          settled,
          matched: useContent,
          same:
            shownContent !== null &&
            shownContent.old === oldText &&
            shownContent.new === newText,
          editorOpen,
        })
      : null;
  if (upgrade === "hunk-only" && !textOnScreen)
    setShown({ scope, path: filePath, text: diffText, content: null });
  if (upgrade === "build")
    setShown({ scope, path: filePath, text: diffText, content: fresh });
  const release = useCallback(
    () => setShown({ scope, path: filePath, text: diffText, content: fresh }),
    [scope, filePath, diffText, fresh],
  );
  const content = ((): { old: string; new: string } | null => {
    switch (upgrade) {
      case null:
        return useContent ? fresh : null;
      case "build":
        return fresh;
      case "keep":
      case "release":
        return shownContent;
      default:
        return null;
    }
  })();
  // Content mode wants to apply but its reads are in flight — the caller holds
  // the paint rather than build a hunk-only diff it will restructure. Only a
  // first read pends: a background refetch of cached data must never re-blank,
  // nor one of a failed read, which react-query resets to pending each time.
  // A forge-patch host pends only as `contentUpgradeGate` says.
  const pending =
    upgrade === null ? wantContent && !settled : upgrade === "pending";

  // The inputs of the build on screen, and the one whose hold ran its bound.
  const [painted, setPainted] = useState<Painted | null>(null);
  const [expiredFor, setExpiredFor] = useState<Painted | null>(null);
  const now = {
    reads: contentReadsKey(filePath, oldRev, newRev, oldPath),
    text: diffText,
    oldText,
    newText,
  };
  const oldFetching = oldRev !== undefined && oldQ.isFetching;
  const newFetching = newRev !== undefined && newQ.isFetching;
  const decision = contentBuildGate({
    wantContent,
    oldSettled,
    newSettled,
    oldFetching,
    newFetching,
    ...changesSince(painted, now),
    boundExpired: painted !== null && expiredFor === painted,
    frozen,
    paintsUnsettled: upgrade !== null && upgrade !== "pending",
  });
  const nextPainted = paintedAfter(painted, decision, pending, now, {
    wantContent,
    inFlight: oldFetching || newFetching,
  });
  if (nextPainted !== painted) setPainted(nextPainted);
  const hold = decision === "hold-previous";
  // The bound runs from the hold's start: no render during a hold moves
  // `painted`.
  useEffect(() => {
    if (!hold || frozen || painted === null) return;
    const bound = window.setTimeout(
      () => setExpiredFor(painted),
      HOLD_BOUND_MS,
    );
    return () => window.clearTimeout(bound);
  }, [hold, frozen, painted]);
  const fetching = oldFetching || newFetching;
  const pendingUpgrade = upgrade === "release";
  return useMemo(
    () => ({ content, pending, hold, fetching, pendingUpgrade, release }),
    [content, pending, hold, fetching, pendingUpgrade, release],
  );
}

/**
 * Shiki routing for one diff: lazily loading the built-in grammar it needs,
 * holding the paint until that settles, triggering the rebuild that picks it up,
 * and off-thread worker ASTs for an over-budget Shiki-routed diff. Shared by
 * both {@link createDiffFile} call sites so they apply the same routing rules.
 *
 * Contract: the rebuild that picks a loaded grammar up rides `holdForGrammar`
 * turning false. A caller whose {@link createDiffFile} build is a memo still
 * lists `grammarState` in its deps for biome and an uncompiled caller; the
 * compiler derives a compiled caller's keys from the body and drops it.
 * `workerHighlighter` goes to the view as its `registerHighlighter` prop and
 * must NOT be a build dep: keeping the DiffFile identity stable across the
 * ASTs' arrival is what preserves the view's expansion state.
 */
export function useShikiRouting({
  filePath,
  text,
  cutLines,
  content,
  contentPending,
  blocked = false,
  syntaxMap,
  customLanguages,
}: {
  /** Deferred path of the file whose diff is being built. */
  filePath: string;
  /** The exact text that will be handed to createDiffFile (already capped/shortened). */
  text: string;
  /** The lines cut in `text`, as createDiffFile gets them. */
  cutLines: readonly CutLine[];
  /** Whole-file old/new content (content mode), or null. */
  content: { old: string; new: string } | null;
  /** Content-mode reads still settling — worker requests must wait on this. */
  contentPending: boolean;
  /** Surface is showing a placeholder, not a diff (mega-line block). */
  blocked?: boolean;
  syntaxMap?: Record<string, string>;
  customLanguages?: CustomLanguage[];
}): {
  holdForGrammar: boolean;
  grammarState: Record<string, "ready" | "failed">;
  workerHighlighter: DiffFileHighlighter | undefined;
} {
  // Built-in Shiki grammars load lazily (off the startup bundle). Hold the paint
  // until the load settles rather than rebuild on arrival (highlight pop-in).
  // Track "ready" OR "failed" so a failed import still releases the gate — a
  // missing grammar must fall back to hljs/plain, never deadlock the pane.
  const [grammarState, setGrammarState] = useState<
    Record<string, "ready" | "failed">
  >({});
  const lang = useMemo(
    () => diffLang(filePath, syntaxMap),
    [filePath, syntaxMap],
  );
  // No line-count gate here: a hunk deep in a big file tokenizes hunk-scoped
  // (Shiki always, hljs past SYNTAX_LINE_CAP), so it consumes a grammar, a paint
  // hold, and worker ASTs exactly like a small file; the char budgets bound it.
  useEffect(() => {
    if (
      !lang ||
      // A blocked mega file shows a placeholder, not a diff — don't fetch a
      // grammar it will never render.
      blocked ||
      !isBuiltinShikiLang(lang) ||
      isShikiLang(lang) ||
      grammarState[lang] !== undefined ||
      // Over the Shiki budget (a builtin-Shiki lang is Shiki-routed, so that's
      // the budget that applies) the main thread never tokenizes this file —
      // the worker loads its own grammar copy. Deliberately judged on the diff
      // text alone, so a content-mode mount fetches in parallel with its reads;
      // a fetch the content then routes to the worker can't rebuild the paint:
      // over budget `holdForGrammar` stays false, so its settle flips nothing
      // (the frozen rebuild key below backstops an uncompiled caller).
      overHighlightBudget(text.length, true)
    )
      return;
    let cancelled = false;
    ensureBuiltinShikiLang(lang).then((ok) => {
      if (!cancelled)
        setGrammarState((s) => ({ ...s, [lang]: ok ? "ready" : "failed" }));
    });
    return () => {
      cancelled = true;
    };
  }, [lang, grammarState, text.length, blocked]);

  // A built-in Shiki grammar this diff needs is still loading (never seen a
  // "ready"/"failed" result for it): hold the paint. `isShikiLang(lang)` already
  // true means it loaded (this or an earlier diff), so it isn't pending.
  const grammarPending =
    !!lang &&
    isBuiltinShikiLang(lang) &&
    !isShikiLang(lang) &&
    !grammarState[lang];

  // Off-thread highlighting, Shiki-only: an over-budget Shiki-routed file would
  // otherwise get the view clone's hljs pass — the engine those languages are
  // routed OFF on purpose. An over-budget hljs file sends NO request (the
  // clone's own hljs pass covers it, plain past SYNTAX_LINE_CAP). A builtin
  // Shiki lang whose grammar the main thread hasn't loaded also routes here —
  // the worker loads its own copy. A custom `tmGrammar` routes directly: its
  // registration happens lazily inside createDiffFile with no rebuild trigger,
  // and the grammar (unlike module state) is available on the first render.
  const tmGrammar = useMemo(
    () =>
      lang
        ? (customLanguages?.find((c) => c.id === lang)?.tmGrammar ?? null)
        : null,
    [lang, customLanguages],
  );
  const useShikiWorker =
    !!lang &&
    (isShikiLang(lang) || isBuiltinShikiLang(lang) || tmGrammar != null);
  // Content-aware like createDiffFile's sync gate, so the worker takes exactly
  // the content-mode paints the main thread won't tokenize.
  const overBudget =
    !!lang &&
    overHighlightBudget(
      highlightCostLength(text.length, content),
      useShikiWorker,
    );
  const workerAsts = useWorkerHighlight({
    // Shiki-routed + over budget only. Don't request while whole-file reads are
    // still settling — the worker input would be built on interim text and
    // superseded. (Over budget we never hold the paint on grammarPending, so it
    // isn't gated on here.)
    enabled: overBudget && useShikiWorker && !contentPending,
    filePath,
    text,
    cutLines,
    lang: lang ?? null,
    content,
    tmGrammar,
  });
  // Memoized: the view's `registerHighlighter` effect re-runs on identity, so a
  // fresh object each render would re-tokenize the clone every render.
  const workerHighlighter = useMemo(
    () => (workerAsts ? precomputedHighlighter(workerAsts) : undefined),
    [workerAsts],
  );

  // Over budget the main thread never Shiki-tokenizes, so holding the paint for
  // a grammar only the worker needs would just delay the interim paint. Under
  // budget, hold — so the lazy-grammar rebuild still lands in one paint.
  const holdForGrammar = grammarPending && !overBudget;

  // Over budget the main thread never Shiki-tokenizes, so a grammar settling
  // then must not rebuild the interim paint. `holdForGrammar` staying false
  // holds that for compiled callers, whose memo keys drop `grammarState`; the
  // frozen key backstops an uncompiled caller that still keys on it.
  return {
    holdForGrammar,
    grammarState: overBudget ? WORKER_ROUTED_GRAMMAR_STATE : grammarState,
    workerHighlighter,
  };
}

/** What one mounted line anchor carries between commits. */
interface LineAnchorRuntime {
  /** The reading position a switch or an expand restores. */
  anchor: LineAnchor | null;
  /** The scrollTop `anchor` was read or placed at, so the keeper can tell a
   *  scroll since that read from a layout that moved under it. */
  readAt: number | null;
  /** The rows sampling bisects, walked once per build: a new build or any
   *  child mutation under the scroller drops the list. */
  rows: ArrayLike<Element> | null;
  /** Set while a restore waits for rows: sampling pauses, so the rowless
   *  commit's own clamp can't overwrite the anchor the restore reads. */
  armed: { tookOver: boolean; disarm: () => void } | null;
  /** Set by a restore until the next input anywhere or RESTORE_BOUND_MS: the
   *  snapshot it placed stays the anchor, so the restore's own scrolls (a clamp
   *  at the scroll end included) never re-sample it, and `place` puts back a
   *  line a scroll or a re-laid layout moved off its offset. */
  frozen: { place: () => void; release: () => void } | null;
  /** The anchor `keepLine` read ahead of an expand, and the build it read. */
  kept: { anchor: LineAnchor | null; content: unknown } | null;
}

// Inputs that hand the reading position back to scrolling. Document-wide, and
// they reach the capture listener before the toggle or press they start acts.
const ANCHOR_RELEASE_INPUTS = [
  "wheel",
  "touchmove",
  "keydown",
  "pointerdown",
] as const;

function releaseLineAnchor(rt: LineAnchorRuntime) {
  rt.frozen?.release();
}

function freezeLineAnchor(
  rt: LineAnchorRuntime,
  scroller: HTMLElement,
  anchor: LineAnchor,
  split: boolean,
) {
  releaseLineAnchor(rt);
  // Every re-place stamps `readAt`, so the keeper never takes a scrollTop the
  // freeze wrote for a scroll and re-reads a layout that moved since.
  const place = () => {
    placeLineAnchor(scroller, anchor, split);
    rt.readAt = scroller.scrollTop;
  };
  // A layout can re-lay its rows after the restore (wrapped rows settling to
  // their height) with no scroll event, so a content resize re-places too. The
  // children are re-observed when the scroller's content root is replaced.
  const resized = new ResizeObserver(place);
  const watch = () => {
    resized.disconnect();
    for (const child of scroller.children) resized.observe(child);
  };
  const swapped = new MutationObserver(watch);
  const timer = setTimeout(release, RESTORE_BOUND_MS);
  function release() {
    clearTimeout(timer);
    resized.disconnect();
    swapped.disconnect();
    for (const type of ANCHOR_RELEASE_INPUTS)
      document.removeEventListener(type, release, true);
    if (rt.frozen?.release === release) rt.frozen = null;
  }
  watch();
  swapped.observe(scroller, { childList: true });
  for (const type of ANCHOR_RELEASE_INPUTS)
    document.addEventListener(type, release, { capture: true, passive: true });
  rt.anchor = anchor;
  rt.readAt = scroller.scrollTop;
  rt.frozen = { place, release };
}

/** Reads the pane's top line from its DOM as it stands, unless a restore owns
 *  the anchor (a wait in flight, a placed line still frozen). A read that finds
 *  no rendered row (a hidden subtree, a rowless arm) keeps the anchor it had. */
function readTopLine(rt: LineAnchorRuntime, scroller: HTMLElement) {
  if (rt.armed !== null || rt.frozen !== null) return;
  const anchor = captureLineAnchor(scroller);
  if (anchor === null) return;
  rt.anchor = anchor;
  rt.readAt = scroller.scrollTop;
}

/** Puts the anchored line back at its offset when its row is rendered;
 *  returns whether it was. A write within a pixel of the target is skipped,
 *  so a re-placement never feeds its own scroll event. */
function placeLineAnchor(
  scroller: HTMLElement,
  anchor: LineAnchor,
  split: boolean,
): boolean {
  if (anchor.atTop) {
    if (scroller.scrollTop !== 0) scroller.scrollTop = 0;
    return true;
  }
  const row = anchorRow(scroller, anchor, split);
  if (row === null) return false;
  const top = anchorScrollTop(scroller, row, anchor);
  if (Math.abs(top - scroller.scrollTop) > 1) scroller.scrollTop = top;
  return true;
}

/** Restores `anchor` in the layout `armedFor.mode` names: in this commit when
 *  its row is here, else once it lands, yielding to a wheel, touch scroll,
 *  press, focus move or scroll key in the scroller once armed (a latch, never a
 *  scrollTop compare), to another mode or file than `armedFor` (read from
 *  `live`), and to RESTORE_BOUND_MS. Returns the wait's disarm. Once placed,
 *  the line is frozen (`freezeLineAnchor`). */
function restoreLineAnchor(
  rt: LineAnchorRuntime,
  scroller: HTMLElement,
  anchor: LineAnchor,
  armedFor: { mode: string; file: string },
  live: () => { mode: string; file: string },
): (() => void) | undefined {
  const split = armedFor.mode === "split";
  if (placeLineAnchor(scroller, anchor, split)) {
    freezeLineAnchor(rt, scroller, anchor, split);
    return undefined;
  }
  const start = performance.now();
  const armed = { tookOver: false, disarm };
  rt.armed = armed;
  function disarm() {
    mo.disconnect();
    clearTimeout(timer);
    document.removeEventListener("wheel", latch, true);
    document.removeEventListener("touchmove", latch, true);
    document.removeEventListener("keydown", latchKey, true);
    document.removeEventListener("pointerdown", latch, true);
    document.removeEventListener("focusin", latch, true);
    if (rt.armed === armed) rt.armed = null;
  }
  const step = () => {
    const now = live();
    const next = restoreDecision({
      armedMode: armedFor.mode,
      armedFile: armedFor.file,
      mode: now.mode,
      file: now.file,
      tookOver: armed.tookOver,
      elapsedMs: performance.now() - start,
      rowReady: anchorRow(scroller, anchor, split) !== null,
    });
    if (next === "wait") return;
    disarm();
    if (next === "fire" && placeLineAnchor(scroller, anchor, split))
      freezeLineAnchor(rt, scroller, anchor, split);
  };
  const latch = (e: Event) => {
    if (!(e.target instanceof Node) || !scroller.contains(e.target)) return;
    armed.tookOver = true;
    step();
  };
  const latchKey = (e: KeyboardEvent) => {
    if (PANE_SCROLL_KEYS.has(e.key)) latch(e);
  };
  const mo = new MutationObserver(step);
  const timer = setTimeout(disarm, RESTORE_BOUND_MS);
  const passive = { capture: true, passive: true };
  document.addEventListener("wheel", latch, passive);
  document.addEventListener("touchmove", latch, passive);
  document.addEventListener("keydown", latchKey, passive);
  document.addEventListener("pointerdown", latch, true);
  document.addEventListener("focusin", latch, true);
  mo.observe(scroller, { childList: true, subtree: true });
  return disarm;
}

/** Keeps the top visible line in place across a split/unified switch, whatever
 *  flipped the effective mode (the toggle, the setting, the narrow-pane
 *  override), and across an expand of the same diff: the layouts lay out at
 *  different heights and an expand replaces every row, so a kept scrollTop
 *  shows another line. Scrolling samples the anchor; the returned `mark`,
 *  rendered once in the arm that mounts the rows, reads it in the commit that
 *  switches, before any DOM change, and a hide reads it too, as does the
 *  returned `keepLine` called just before an expand; the next layout or build
 *  restores it with an absolute scrollTop. No scroller, no restore. `content`
 *  is the built diff on screen: any other new build under the same path and
 *  mode re-reads the anchor from its rows. */
export function useModeLineAnchor(
  scrollerRef: { readonly current: HTMLElement | null } | undefined,
  mode: string,
  file: string,
  content: unknown,
  // Filled with the calls that keep the reader's line through a layout change
  // above the rows that no scroll or build reports (image panes over the diff).
  keeper?: { current: LineKeeper | null },
): { keepLine: () => void; mark: ReactNode } {
  const runtime = useRef<LineAnchorRuntime>({
    anchor: null,
    readAt: null,
    rows: null,
    armed: null,
    frozen: null,
    kept: null,
  });
  // The last mode and file applied, so an <Activity> re-show restores only
  // when the mode changed while hidden; a new file drops the anchor.
  const appliedRef = useRef({ mode, file });
  const contentRef = useRef({ content, mode, file });
  // An ancestor host's scroller ref detaches before a descendant's layout
  // cleanup on an <Activity> hide and attaches after its layout effects on the
  // re-show (the tree is un-hidden by then), so the hide-time read and the
  // re-show's restore fall back to the scroller last seen.
  const seenScroller = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const scroller = scrollerRef?.current;
    if (!scroller) return;
    seenScroller.current = scroller;
    const rt = runtime.current;
    let frame = 0;
    const sample = () => {
      frame = 0;
      if (rt.armed !== null || rt.frozen !== null) return;
      rt.rows ??= anchorRows(scroller);
      rt.anchor = captureLineAnchor(scroller, rt.rows);
      rt.readAt = scroller.scrollTop;
    };
    const onScroll = () => {
      if (rt.frozen !== null) {
        rt.frozen.place();
        return;
      }
      if (frame === 0 && rt.armed === null)
        frame = requestAnimationFrame(sample);
    };
    const drop = new MutationObserver(() => {
      rt.rows = null;
    });
    drop.observe(scroller, { childList: true, subtree: true });
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(frame);
      drop.disconnect();
      rt.rows = null;
      releaseLineAnchor(rt);
    };
  }, [scrollerRef]);
  // A hide runs this cleanup while the rows are still laid out, so a switch
  // made while hidden restores the line the pane showed then. Declared ahead
  // of the mode edge, whose cleanup disarms: a wait in flight keeps its anchor.
  useLayoutEffect(() => {
    const rt = runtime.current;
    return () => {
      const scroller = scrollerRef?.current ?? seenScroller.current;
      if (scroller) readTopLine(rt, scroller);
    };
  }, [scrollerRef]);
  // Its cleanup is the disarm, so the next mode or file edge, a hide and an
  // unmount each end a wait.
  useLayoutEffect(() => {
    const rt = runtime.current;
    const applied = appliedRef.current;
    appliedRef.current = { mode, file };
    if (applied.file !== file) {
      rt.anchor = null;
      rt.kept = null;
      releaseLineAnchor(rt);
      return;
    }
    const anchor = rt.anchor;
    const seen = seenScroller.current?.isConnected
      ? seenScroller.current
      : null;
    const scroller = scrollerRef?.current ?? seen;
    if (applied.mode === mode || anchor === null || !scroller) return;
    return restoreLineAnchor(
      rt,
      scroller,
      anchor,
      { mode, file },
      () => appliedRef.current,
    );
  }, [mode, file, scrollerRef]);
  // A new build under a kept scrollTop (another commit of the same path, a
  // stage or unstage) moves the lines without a scroll event, so the anchor is
  // re-read from its committed rows; an expand `keepLine` read restores that
  // read instead. Either way a wait armed for the build it replaces ends: its
  // snapshot never lands in another build. Not in the commit a mode or file
  // edge ran in: that edge owns the anchor.
  useLayoutEffect(() => {
    const rt = runtime.current;
    const prev = contentRef.current;
    contentRef.current = { content, mode, file };
    if (prev.content === content) return;
    const kept = rt.kept;
    rt.kept = null;
    rt.rows = null;
    const scroller = scrollerRef?.current;
    if (!scroller || prev.mode !== mode || prev.file !== file) return;
    rt.armed?.disarm();
    if (kept?.anchor && kept.content === prev.content)
      return restoreLineAnchor(
        rt,
        scroller,
        kept.anchor,
        { mode, file },
        () => appliedRef.current,
      );
    releaseLineAnchor(rt);
    rt.rows = anchorRows(scroller);
    rt.anchor = captureLineAnchor(scroller, rt.rows);
    rt.readAt = scroller.scrollTop;
  }, [content, mode, file, scrollerRef]);
  // `read` runs before the change's DOM mutations, but only after a scroll
  // since the last read: with none, the anchor is still the reader's line,
  // while the DOM may already have moved (an image box grows when it decodes,
  // ahead of the commit its load causes). `restore` puts the anchor back
  // exactly as a switch does; a wait already armed owns it.
  useLayoutEffect(() => {
    if (keeper === undefined) return;
    keeper.current = {
      read() {
        const rt = runtime.current;
        const scroller = scrollerRef?.current;
        if (!scroller) return;
        if (rt.anchor !== null && rt.readAt === scroller.scrollTop) return;
        readTopLine(rt, scroller);
      },
      restore() {
        const rt = runtime.current;
        const scroller = scrollerRef?.current;
        if (!scroller || rt.anchor === null || rt.armed !== null) return;
        restoreLineAnchor(
          rt,
          scroller,
          rt.anchor,
          appliedRef.current,
          () => appliedRef.current,
        );
      },
    };
    return () => {
      keeper.current = null;
    };
  }, [keeper, scrollerRef]);
  // The switch's read, in the commit that changes `mode`.
  const readMode = useCallback(() => {
    const scroller = scrollerRef?.current;
    if (scroller) readTopLine(runtime.current, scroller);
  }, [scrollerRef]);
  // Called just before an expand of the diff on screen: reads the line the
  // pane shows now, which the expanded build restores.
  const keepLine = useCallback(() => {
    const rt = runtime.current;
    const scroller = scrollerRef?.current;
    if (!scroller) return;
    rt.kept = {
      anchor: rt.armed !== null ? rt.anchor : captureLineAnchor(scroller),
      content: contentRef.current.content,
    };
  }, [scrollerRef]);
  return { keepLine, mark: <SnapshotMark on={mode} read={readMode} /> };
}

/** One anchor row's data: its placement and the build and record it was
 *  placed on. Held with the rows, so nothing in it is callable. */
interface AnchorRowData {
  anchor: DiffLineAnchor;
  file: DiffFile;
  record: string | null;
}
/** One side's line -> anchor row data map, as the vendored DiffView consumes. */
type AnchorExtendData = Record<string, { data: AnchorRowData }>;

/** What one diff build is made of. */
interface DiffBuildInputs extends SyntaxPrefs {
  path: string;
  text: string;
  cutLines: readonly CutLine[];
  content: { old: string; new: string } | null;
}

function sameBuildInputs(a: DiffBuildInputs, b: DiffBuildInputs): boolean {
  return (
    a.path === b.path &&
    a.text === b.text &&
    restsText(a.cutLines) === restsText(b.cutLines) &&
    a.syntaxMap === b.syntaxMap &&
    a.customLanguages === b.customLanguages &&
    (a.content === b.content ||
      (a.content !== null &&
        b.content !== null &&
        a.content.old === b.content.old &&
        a.content.new === b.content.new))
  );
}

/**
 * The diff's DiffFile, built once per set of inputs: a gate that withheld the
 * build (a refresh's hold, a pending read) and lets the same inputs through
 * again gets the same instance back. The view keys its rows by the instance,
 * so a new one remounts them; an editor open in them is the keeper's to carry
 * over or hold for (`createEditorKeep`, editor-keep.tsx). A grammar loads
 * before the first build of its language, so no build predates its arrival.
 */
function useDiffBuild(
  inputs: DiffBuildInputs,
  gated: boolean,
  theme: { readonly current: "light" | "dark" },
): DiffFile | null {
  const [last, setLast] = useState<{
    inputs: DiffBuildInputs;
    file: DiffFile | null;
  } | null>(null);
  if (gated) return null;
  if (last !== null && sameBuildInputs(last.inputs, inputs)) return last.file;
  const file = createDiffFile(
    inputs.path,
    inputs.text,
    inputs,
    inputs.content ?? undefined,
    theme,
    inputs.cutLines,
  );
  // Rows prebuilt for both layouts, as the library's own mount effect builds
  // them: its view remounts on every rebuild (Show full diff among them), and
  // rows built only in that effect would leave the scroller rowless for a
  // commit, which clamps it to the top. The layout stays out of the inputs,
  // since a new build would drop the user's expanded context.
  file?.buildSplitDiffLines();
  file?.buildUnifiedDiffLines();
  setLast({ inputs, file });
  return file;
}

/** The marks `DIFF_EDITOR_SELECTOR` reads, as an observer's attribute filter. */
const DIFF_EDITOR_MARKS = [
  "data-diff-line-widget",
  "data-diff-anchor",
  "data-thread-editing",
  "data-diff-editor",
];

/** How many editors are open inside the diff under `root`, kept live by an
 *  observer over it: opening one changes no state this diff renders from. */
function useDiffEditorCount(attached: HTMLElement | null): number {
  const root = useConnectedRoot(attached);
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (root === null) return () => undefined;
      const observer = new MutationObserver(onChange);
      observer.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: DIFF_EDITOR_MARKS,
      });
      return () => observer.disconnect();
    },
    [root],
  );
  const snapshot = useCallback(
    () => root?.querySelectorAll(DIFF_EDITOR_SELECTOR).length ?? 0,
    [root],
  );
  return useSyncExternalStore(subscribe, snapshot);
}

// A build's id never holds it and comes first, so a key names one pair.
const VIEW_KEY_SEPARATOR = String.fromCharCode(0xffff);

/** The library view's key: a new build, or the same build after a record
 *  move that found an editor open, mounts a fresh view. */
function viewKey(generation: number, diffFile: DiffFile): string {
  return `${diffFile.getId()}${VIEW_KEY_SEPARATOR}${generation}`;
}

function RenderedDiff({
  filePath,
  oldPath,
  text,
  repoPath,
  contentRevs,
  lineAnchors,
  renderAnchor,
  lineWidget,
  forceUnified,
  revealLanding,
  scrollerRef,
  rebuildsOnWhitespace = false,
  forgePatch,
  keepScope,
  dataIsPlaceholder = false,
  armHeld = false,
  onRowsHeld,
  whitespaceHidden = false,
  lineKeeper,
  onRows,
}: {
  filePath: string;
  oldPath?: string;
  text: string;
  repoPath?: string;
  contentRevs?: DiffContentRevs;
  lineAnchors?: DiffLineAnchor[];
  /** An anchor's body from the host's current items, or null when it lists
   *  none of them (the row then draws nothing). Passed straight through and
   *  read live, never stored. */
  renderAnchor?: (anchor: DiffLineAnchor) => ReactNode;
  lineWidget?: LineWidget;
  forceUnified?: boolean;
  revealLanding?: { readonly current: HTMLElement | null };
  scrollerRef?: { readonly current: HTMLElement | null };
  rebuildsOnWhitespace?: boolean;
  forgePatch?: ForgePatch;
  keepScope?: string;
  dataIsPlaceholder?: boolean;
  armHeld?: boolean;
  onRowsHeld?: (held: boolean) => void;
  whitespaceHidden?: boolean;
  lineKeeper?: { current: LineKeeper | null };
  onRows?: (rows: RowsReport) => void;
}) {
  const settings = useSettings();
  const isDark = useIsDark();
  const themeRef = useLatestRef<"light" | "dark">(isDark ? "dark" : "light");
  // The narrow-pane override renders unified without ever writing the setting,
  // so widening the pane restores the user's split preference on its own.
  const viewMode = drawnLayout(forceUnified, settings.data?.diffViewMode);

  // Large diffs are capped (the renderer isn't virtualized — see cap-diff.ts);
  // "Show full diff" opts into the whole thing. Reset when the file changes so
  // a previously-expanded file doesn't carry over to the next one.
  const [showFull, setShowFull] = useState(false);
  // A generated/minified file (one enormous line) shows a placeholder rather
  // than freezing the un-virtualized renderer; "Show diff anyway" opts in.
  // (Reset lives below, keyed on the DEFERRED path — see the comment there.)
  const [showAnyway, setShowAnyway] = useState(false);
  const [prevPath, setPrevPath] = useState(filePath);
  if (prevPath !== filePath) {
    setPrevPath(filePath);
    if (showFull) setShowFull(false);
  }

  // Build the diff off deferred values so rapid arrow-key navigation isn't
  // forced to rebuild on every keystroke: React keeps the previous diff on
  // screen and builds the new one at low priority, coalescing fast steps.
  const deferredText = useDeferredValue(text);
  const deferredPath = useDeferredValue(filePath);
  const deferredOldPath = useDeferredValue(oldPath ?? filePath);
  // The record the deferred text belongs to, deferred with it: an urgent
  // render pairs the old text with these values' old state.
  const deferredScope = useDeferredValue(forgePatch?.scope);
  const deferredHostScope = useDeferredValue(forgePatch?.scope ?? keepScope);
  const deferredPlaceholder = useDeferredValue(dataIsPlaceholder);
  const deferredWhitespaceHidden = useDeferredValue(whitespaceHidden);
  // The anchors ride the text they were built for: a host hands a new diff's
  // anchors in the urgent render that still draws the previous text's rows.
  const deferredAnchors = useDeferredValue(lineAnchors);

  // Reset on the DEFERRED path, not the urgent `filePath`: `blocked` derives
  // from `deferredText`, so an urgent reset would re-block the OUTGOING mega
  // file for the transition frames and flash the placeholder over its opted-in
  // render. Keyed on deferredPath it rides the same values `blocked` reads.
  const [prevDeferredPath, setPrevDeferredPath] = useState(deferredPath);
  if (prevDeferredPath !== deferredPath) {
    setPrevDeferredPath(deferredPath);
    if (showAnyway) setShowAnyway(false);
  }

  // The longest single line drives both guards below. The renderer mounts the
  // longest line synchronously on the main thread, so a mega-line (minified
  // bundle, source map, `.tsbuildinfo`) freezes the app — that file gets a
  // placeholder; any rendered diff also hard-shortens over-long lines.
  const longestLine = useMemo(
    () => longestLineLength(deferredText),
    [deferredText],
  );
  const isMegaLine = longestLine > DIFF_MEGA_LINE_CHARS;
  const blocked = isMegaLine && !showAnyway;

  // Whole-file highlight context + collapsible expand for small diffs (`content`
  // null = capped hunk-only). Hold the whole paint while `contentPending` so the
  // diff is built ONCE in its final layout rather than rebuilt (the "flash"),
  // and keep the previous build up through a refresh's `contentHold`.
  // This diff's root, observed for an open editor on a host that can hold one
  // (see `observesRoot`): it holds Show full diff, and a forge patch's upgrade.
  const [diffRoot, setDiffRoot] = useState<HTMLDivElement | null>(null);
  const openEditors = useDiffEditorCount(diffRoot);
  const editorOpen = openEditors > 0;
  const {
    content,
    pending: contentPending,
    hold: contentHold,
    pendingUpgrade,
    release,
  } = useFileContent(
    repoPath,
    deferredPath,
    deferredOldPath,
    deferredText,
    // Shortened hunk text (long lines cut) would no longer line up with the
    // whole-file reads content mode maps syntax onto, and the two whole-file
    // IPC reads are pure waste when we're going to hunk-only anyway — skip
    // content mode entirely once any line is over the shorten cap.
    longestLine > DIFF_MAX_LINE_CHARS ? undefined : contentRevs,
    DIFF_LINE_CAP,
    false,
    forgePatch,
    editorOpen,
    deferredScope,
    deferredPlaceholder,
    deferredWhitespaceHidden,
  );

  const { shown, hidden, shortened, nearChange, cutLines } = useMemo(() => {
    // On a blocked mega file we show a placeholder, not a diff — do no cap or
    // shorten work on the (potentially ~1MB single-line) text.
    if (blocked)
      return {
        shown: "",
        hidden: 0,
        shortened: 0,
        nearChange: 0,
        cutLines: NO_CUT_LINES,
      };
    // Content mode renders the full diff (the renderer collapses non-hunk
    // context into expandable gaps), so the cap doesn't apply there.
    const capped = content
      ? { text: deferredText, hidden: 0 }
      : showFull
        ? { text: deferredText, hidden: 0 }
        : capDiffText(deferredText, DIFF_LINE_CAP);
    // Hard-shorten over-long lines UNCONDITIONALLY on whatever renders: "Show
    // full diff" reveals hidden lines but long lines stay shortened, since one
    // minified line alone can freeze the view. `longestLine` is measured on the
    // FULL text, so ≤ cap there implies ≤ cap on any subset — skipping the
    // shorten pass is safe and avoids a re-scan.
    const short =
      longestLine <= DIFF_MAX_LINE_CHARS
        ? {
            text: capped.text,
            shortened: 0,
            nearChange: 0,
            cutLines: NO_CUT_LINES,
          }
        : shortenLongLines(capped.text, DIFF_MAX_LINE_CHARS);
    return {
      shown: short.text,
      hidden: capped.hidden,
      shortened: short.shortened,
      nearChange: short.nearChange,
      cutLines: short.cutLines,
    };
  }, [deferredText, showFull, content, blocked, longestLine]);
  // What a build of the deferred text draws of it.
  const drawnNow = useMemo<Omit<RowsReport, "anchors" | "drawn">>(
    () => ({
      path: deferredPath,
      text: deferredText,
      cut: ((): PaintedCut | null => {
        if (blocked) return "mega-line";
        return hidden > 0 ? "cap" : null;
      })(),
      whitespaceHidden: deferredWhitespaceHidden,
    }),
    [deferredPath, deferredText, blocked, hidden, deferredWhitespaceHidden],
  );

  // Syntax prefs follow the active repo (repo-scoped custom languages); the
  // active repo owns every surface that supplies content, so this matches.
  const activeRepo = useUiStore((s) => s.repoPath);
  const { syntaxMap, customLanguages } = useEffectiveSyntax(activeRepo);

  const { holdForGrammar, workerHighlighter } = useShikiRouting({
    filePath: deferredPath,
    text: shown,
    cutLines,
    content: content ?? null,
    contentPending: contentPending || contentHold,
    blocked,
    syntaxMap,
    customLanguages,
  });

  const builtDiffFile = useDiffBuild(
    {
      path: deferredPath,
      text: shown,
      cutLines,
      content: content ?? null,
      syntaxMap,
      customLanguages,
    },
    blocked || contentPending || holdForGrammar || contentHold,
    themeRef,
  );
  // The texts of the editors open in these rows, kept across a remount of
  // them. Above the per-build view key, so a remount never takes it along.
  const [keep] = useState(createEditorKeep);
  const keepVersion = useEditorKeepVersion(keep);
  // The record the rows' text belongs to, deferred with that text: the host's
  // scope, else the revisions its content reads, else none (a new build is
  // then always another record).
  const deferredRevs = useDeferredValue(
    contentRevs === undefined
      ? undefined
      : `${contentRevs.oldRev}\0${contentRevs.newRev}`,
  );
  const recordScope = deferredHostScope ?? deferredRevs;
  const record =
    recordScope === undefined ? null : `${deferredPath}\0${recordScope}`;
  // The rows on screen: their build, layout, anchors and record. A new one
  // goes through when no editor is open in them, when every open editor goes
  // back on its line in it, or when it is another record's; otherwise the
  // rows on screen stay until the editors close.
  const [mounted, setMounted] = useState({
    file: builtDiffFile,
    path: deferredPath,
    layout: viewMode,
    anchors: deferredAnchors,
    record,
  });
  // A build gated behind the mega-line opt-in, a grammar or a first content
  // read is no candidate yet for the same record: the rows on screen stay
  // while an editor is open in them.
  const gated = blocked || contentPending || holdForGrammar;
  const sameRecord = record === mounted.record && deferredPath === mounted.path;
  const incoming =
    contentHold || (gated && sameRecord) ? mounted.file : builtDiffFile;
  const fileMoved = incoming !== mounted.file;
  // Two records whose file diff reads the same share one build, so a record
  // move is a change of its own. Rows a refresh holds or a placeholder paints
  // stay the earlier record's, and only a host-named scope moves one: revs
  // landing, lost or moved to a new head are the same record.
  const recordKept = contentHold || deferredPlaceholder;
  const recordMoved =
    !recordKept &&
    deferredHostScope !== undefined &&
    mounted.record !== null &&
    record !== mounted.record;
  const changed =
    fileMoved ||
    recordMoved ||
    viewMode !== mounted.layout ||
    !sameAnchors(deferredAnchors, mounted.anchors);
  // Known gap: a rebuild under a placeholder paint judges the next record and
  // drops an edit (typechange half + same-path switch + syntax change in one).
  const recordChanged =
    recordMoved ||
    (fileMoved &&
      (incoming === null || record === null || record !== mounted.record));
  const fits =
    !changed ||
    recordChanged ||
    keep.placed(keepVersion, {
      openEditors,
      file: fileMoved ? incoming : null,
      shown,
      anchors: deferredAnchors ?? [],
      widgetEnabled: lineWidget?.enabled ?? false,
    });
  // A held build's release takes a commit of its own (the step below), so
  // the line read off the held rows is the one the new build restores.
  const [heldFor, setHeldFor] = useState<DiffFile | null>(null);
  const releasing = fits && fileMoved && heldFor !== null;
  const waiting =
    gated &&
    sameRecord &&
    mounted.file !== null &&
    keep.editing(keepVersion, openEditors);
  const rowsHold = !fits || releasing || waiting;
  if (!fits && fileMoved && heldFor !== incoming) setHeldFor(incoming);
  if (!changed && heldFor !== null) setHeldFor(null);
  // A record move with an editor open remounts the library view, so a widget
  // it holds never carries to the next record; with none open the rows stay.
  const [viewGen, setViewGen] = useState(0);
  if (
    changed &&
    !rowsHold &&
    recordMoved &&
    keep.editing(keepVersion, openEditors)
  )
    setViewGen(viewGen + 1);
  if (changed && !rowsHold)
    setMounted({
      file: incoming,
      path: deferredPath,
      layout: viewMode,
      anchors: deferredAnchors,
      record: recordKept ? mounted.record : record,
    });
  const shownRecord = mounted.record;
  // Through a refresh's hold and a rows hold, the build already on screen,
  // with the worker highlighting painted on it (the worker answers nothing
  // while held).
  const retain = !contentHold && !rowsHold;
  const diffFile = useRetained(builtDiffFile, retain);
  const shownHighlighter = useRetained(workerHighlighter, retain);
  // What the rows on screen draw, and the text they were built from, retained
  // with their build.
  const paintedShown = useRetained(
    builtDiffFile === null ? null : drawnNow,
    retain,
  );
  const paintedText = paintedShown?.text ?? null;
  // The cap footer counts what the rows on screen hid: a held build's own.
  const shownHidden = useRetained(hidden, !rowsHold);
  const shownShortened = useRetained(shortened, !rowsHold);
  const shownNearChange = useRetained(nearChange, !rowsHold);
  const rowsBehind = paintedText !== text;
  // The one cause that asks to close an editor: the keep refused a replacement
  // that is there now (a candidate build, or the final mega-line placeholder)
  // whose text differs from the rows'. A read or grammar still on its way, or
  // a release's commit, catches up by itself and reads as `rowsBehind`.
  const replacementReady =
    fileMoved ||
    (blocked && !contentPending && !holdForGrammar && !contentHold);
  // The host's arm hold paints these rows' own text over a diff of another
  // kind, which is a replacement waiting the same way.
  const editorHeldRows =
    replacementReady &&
    (!fits || waiting) &&
    paintedShown !== null &&
    paintedShown.text !== drawnNow.text;
  const rowsHeld = armHeld || editorHeldRows;
  useLayoutEffect(() => {
    if (onRowsHeld === undefined) return;
    onRowsHeld(editorHeldRows);
    return () => onRowsHeld(false);
  }, [onRowsHeld, editorHeldRows]);

  // The anchor rows this diff has mounted, whatever build they belong to.
  const [anchorRegistry] = useState(createAnchorRegistry);
  // Per-side extendData maps, keyed by String(line). Memoized for referential
  // stability: the vendored DiffView is store-based and a fresh object each
  // render thrashes it. Each row counts its line as mounted: the report's
  // anchors are these rows, an expanded gap's included, never lines read off
  // the patch. The anchors are deferred with the text, so a build pairs with
  // the anchors handed beside its own diff. The path gate is kept: a deferred
  // frame still showing another file drops that file's anchors, as before.
  const anchorsFitRows = deferredPath === filePath;
  const liveExtendData = useMemo(() => {
    if (
      !anchorsFitRows ||
      !deferredAnchors ||
      deferredAnchors.length === 0 ||
      diffFile === null
    )
      return undefined;
    const oldFile: AnchorExtendData = {};
    const newFile: AnchorExtendData = {};
    for (const a of deferredAnchors) {
      const target = a.side === "old" ? oldFile : newFile;
      target[String(a.line)] = {
        data: { anchor: a, file: diffFile, record: shownRecord },
      };
    }
    return { oldFile, newFile };
  }, [anchorsFitRows, deferredAnchors, diffFile, shownRecord]);
  // A held row keeps the placement it had when the hold began (a
  // same-numbered live anchor may be another thread); its body still comes
  // from the host's live `renderAnchor`.
  const extendData = useRetained(liveExtendData, !rowsHold);

  // --- The open comment's lines, and the highlight ---
  // The library's own range serves neither: drawing a highlight writes it, the
  // line its widget reports is read off it, and every gesture wipes it, the
  // press on "+" included. So a press fixes its comment's lines once, here, and
  // the highlight is derived from these refs. Renders only read them.
  const multiSelectRef = useRef<DiffViewWithMultiSelectRef>(null);
  const widgetStoreRef = useRef<WidgetStore | null>(null);
  // The open composer: the line it sits under, and its comment's lines.
  const openRef = useRef<LineComment | null>(null);
  // The last completed drag or clicked number, until a "+" takes or drops it.
  const selectionRef = useRef<SideRange | null>(null);
  // What the last step of a gesture found selected and emptied, as the library
  // does. A press on "+" is one step, so its handler reads the selection here.
  const setAsideRef = useRef<SideRange | null>(null);
  // What a "+" asked for while the open composer held the comment `kept`. Its
  // lines were read off the rows on screen, so a replacement of them, or a
  // layout switch, drops it with its question.
  const askedRef = useRef<{
    comment: LineComment;
    kept: KeptToken | null;
  } | null>(null);

  const onMultiSelectChange = useCallback(
    (_range: LineRange | null, { isSelecting }: MultiSelectState) => {
      if (!isSelecting) return;
      setAsideRef.current = selectionRef.current;
      selectionRef.current = null;
    },
    [],
  );
  const onMultiSelectComplete = useCallback(({ range }: MultiSelectResult) => {
    selectionRef.current = {
      side: range.side,
      from: Math.min(range.startLineNumber, range.endLineNumber),
      to: Math.max(range.startLineNumber, range.endLineNumber),
    };
  }, []);
  /** Draws the lines a "+" inside them would take. One that names the comment
   *  already open takes none. */
  const drawHighlight = useCallback(() => {
    const api = multiSelectRef.current;
    if (!api) return;
    // The library also draws its last gesture's lines, so a finished selection
    // it still holds goes; one under way is the user's. Clearing walks every
    // row, so not without one.
    const { isSelecting, currentRange } = api.getSelectionState();
    if (!isSelecting && currentRange !== null) api.clearSelection();
    const lit = selectionRef.current ?? rangeOf(openRef.current);
    // Only a side with lines is named, as the library's own drag names it: it
    // reads an empty list as an infinite range.
    const lines: Partial<Record<"old" | "new", number[]>> =
      lit === null ? {} : { [lit.side]: [lit.from, lit.to] };
    api.setPreselectedLines(
      lines as Parameters<typeof api.setPreselectedLines>[0],
    );
  }, []);

  const moveWidget = ({ side, line }: SideLine) =>
    widgetStoreRef.current
      ?.getReadonlyState()
      .setWidget({ side: splitSide(side), lineNumber: line });
  // Here rather than in each composer: a "+" moves the library's one widget
  // without asking the composer in it.
  const moveGuard = useDiscardGuard({
    open: keep.widgetOpen(keepVersion),
    isDirty: () => holdsComment(keep.widgetRecord()),
    prompt: { kind: "comment" },
    sendingBody: () => (keep.widgetRecord()?.busy ? ADDING_DISCARD_BODY : null),
    onOpenChange: (next) => {
      const asked = askedRef.current;
      askedRef.current = null;
      if (next || asked === null || keep.widgetRecord() !== asked.kept) return;
      openRef.current = asked.comment;
      selectionRef.current = null;
      moveWidget(asked.comment);
      drawHighlight();
    },
  });

  const dropQuestion = useEffectEvent(() => {
    askedRef.current = null;
    moveGuard.abandon();
  });

  // The layout the rows on screen draw: a Split/Unified swap waits with the
  // rest of `mounted` for the editors open in them.
  const drawn = mounted.layout;
  const diffViewMode =
    drawn === "split" ? DiffModeEnum.Split : DiffModeEnum.Unified;
  // The last step of a press on "+", before anything renders: the library has
  // moved its widget to the pressed line. Its arguments can name a range's end
  // or the other side instead, so the line is read from its store.
  const onAddWidgetClick = () => {
    const at = widgetLine(widgetStoreRef.current);
    if (at === null) return;
    /** The pressed line's number on `side`: a unified row speaks for both. */
    const lineOn = (side: "old" | "new") => {
      if (side === at.side) return at.line;
      return drawn === "unified"
        ? crossSideLine(multiSelectRef, at.line, at.side, side)
        : null;
    };
    const open = openRef.current;
    const over = setAsideRef.current;
    const lit = over ?? rangeOf(open);
    const line = lit === null ? null : lineOn(lit.side);
    const inside =
      lit !== null && line !== null && line >= lit.from && line <= lit.to;
    const comment: LineComment = {
      ...at,
      range: inside ? lit : { side: at.side, from: at.line, to: at.line },
    };
    const isOpen =
      open !== null &&
      (lineOn(open.side) === open.line || sameRange(comment.range, open.range));
    const kept = keep.widgetRecord();
    if (open === null || (!isOpen && !holdsComment(kept))) {
      openRef.current = comment;
      drawHighlight();
      return;
    }
    // The open composer stays where it is, and so does a newer drag.
    selectionRef.current = over;
    moveWidget(open);
    drawHighlight();
    if (isOpen) return;
    askedRef.current = { comment, kept };
    // The prompt hands focus back to what has it as it opens, which is before
    // the browser moves focus to the pressed "+".
    diffLandingRef.current
      ?.querySelector<HTMLElement>("[data-diff-line-widget] textarea")
      ?.focus({ preventScroll: true });
    moveGuard.requestClose();
  };
  // A card renders inside the diff table; give it a neutral, non-mono container
  // so it doesn't inherit the code cell's font/background.
  // Valued like the composer wrapper, so the editor probes (whitespace-mode.ts)
  // count a reply or an edit open in this row by the flips that rebuild it.
  const renderExtendLine = extendData
    ? ({ data }: { data: AnchorRowData }) => (
        <AnchorRow
          data={data}
          keep={keep}
          registry={anchorRegistry}
          whitespace={rebuildsOnWhitespace}
        />
      )
    : undefined;

  // Memoized since a fresh closure redraws the open widget. A host that builds
  // `lineWidget` in its own render still makes one each time.
  const renderWidgetLine = useCallback(
    ({
      lineNumber,
      side: librarySide,
      onClose,
    }: {
      lineNumber: number;
      side: SplitSide;
      onClose: () => void;
    }) => {
      if (!lineWidget || diffFile === null) return null;
      const side = sideTag(librarySide);
      // `lineNumber` is the end of a range highlighted on this side, when there
      // is one, so the widget's own line comes from its store.
      const at = widgetLine(widgetStoreRef.current);
      const line = at?.side === side ? at.line : lineNumber;
      const open = openRef.current;
      const range =
        open?.side === side && open.line === line
          ? open.range
          : { side, from: line, to: line };
      return (
        // The library's widget slot gives the row no background, so the composer
        // gets its own opaque elevated card. The slot's `color: initial` reset
        // (and its extend-wrapper twin) is stripped at build time by a postcss
        // plugin (see vite.config.ts), so natural inheritance holds and no color
        // hammer is needed.
        //
        // The slot renders under the pressed line, which can sit inside the
        // range; the composer's "Lines X–Y" label carries the true anchor.
        //
        // The attribute's value tells the two composer probes apart
        // (whitespace-mode.ts): every composer holds a layout flip, only a
        // "whitespace" one a whitespace flip. Find skips the draft's preview,
        // as it skips a conversation's own new-comment box.
        <div
          data-diff-line-widget={rebuildsOnWhitespace ? "whitespace" : "layout"}
          className="m-2 rounded-none border bg-popover p-3 font-sans text-xs text-popover-foreground shadow-md"
          {...{ [FIND_SKIP_ATTR]: "" }}
        >
          <KeptRow
            keep={keep}
            kind="widget"
            side={side}
            line={line}
            file={diffFile}
            record={shownRecord}
            span={range}
          >
            <LineWidgetBody
              render={(rowsBehind) =>
                lineWidget.render({
                  side: range.side,
                  line: range.to,
                  fromLine: range.from !== range.to ? range.from : undefined,
                  rowsBehind,
                  onClose: () => {
                    openRef.current = null;
                    drawHighlight();
                    onClose();
                  },
                })
              }
            />
          </KeptRow>
        </div>
      );
    },
    [
      lineWidget,
      drawHighlight,
      rebuildsOnWhitespace,
      keep,
      diffFile,
      shownRecord,
    ],
  );
  // Each new view hands over its widget store (a remount of the rows makes a
  // new one), and so does a tab show, which closes the widget first: a kept
  // line composer reopens on its line, any other is gone without our `onClose`.
  // Hand-over records of the replacement that made this view stay claimable
  // until the next task (a zero-delay timer), then go unless an editor
  // re-claimed them; a later replacement's stay for its own view (React flushes
  // this passive effect before any later commit, so none is read here).
  const widgetOn = useLatestRef(lineWidget?.enabled ?? false);
  const onCreateUseWidgetHook = useCallback(
    (hook: WidgetStore) => {
      widgetStoreRef.current = hook;
      const kept = keep.widgetRecord();
      if (kept !== null && widgetOn.current)
        hook.getReadonlyState().setWidget({
          side: splitSide(kept.side),
          lineNumber: kept.line,
        });
      else openRef.current = null;
      keep.queueHandOverDrop();
    },
    [keep],
  );

  // Inside a diff-pane slot, settle waits for THIS diffFile's first row: the
  // library builds rows in its own passive effect, so a built diffFile can
  // still paint rowless. A diff with no hunk lines never gets a row, so it
  // settles at build. The probe (a sibling just before the view) and its
  // observer exist only in a slot, leaving every other host's tree as it was.
  const inSlot = useInDiffPaneSlot();
  const rowsProbeRef = useRef<HTMLSpanElement>(null);
  const [rowsFor, setRowsFor] = useState<DiffFile | null>(null);
  useEffect(() => {
    const probe = rowsProbeRef.current;
    const host = probe?.parentElement;
    if (!probe || !host || !diffFile || !diffRendersRows(diffFile)) return;
    const hasRow = () =>
      probe.nextElementSibling?.querySelector("tr[data-line]") != null;
    if (hasRow()) {
      setRowsFor(diffFile);
      return;
    }
    const mo = new MutationObserver(() => {
      if (!hasRow()) return;
      mo.disconnect();
      setRowsFor(diffFile);
    });
    mo.observe(host, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, [diffFile]);
  // A refresh's hold over a paint that never built (a grammar was still
  // loading) has nothing to keep, so it renders nothing too.
  const holdBlank = contentHold && diffFile === null;
  // Reported by value (a host keeps it in state): what the rows on screen
  // draw, never a text still building behind them through a hold or a
  // deferred frame. The placeholder and an unbuilt paint draw nothing.
  const unbuilt = {
    path: deferredPath,
    text: deferredText,
    whitespaceHidden: deferredWhitespaceHidden,
  };
  const reported = ((): Omit<RowsReport, "anchors" | "drawn"> => {
    if (waiting) return paintedShown ?? { ...unbuilt, cut: null };
    if (blocked) return drawnNow;
    if (contentPending || holdForGrammar || holdBlank)
      return { ...unbuilt, cut: "pending" };
    return paintedShown ?? { ...unbuilt, cut: null };
  })();
  // The anchors are read when the report runs, after this commit's rows ran
  // their effects. A row the library mounts without rendering this component
  // (a gap expand) re-renders it through the registry, so the report re-runs.
  const [, rowsMoved] = useState(0);
  useLayoutEffect(
    () => anchorRegistry.subscribe(() => rowsMoved((n) => n + 1)),
    [anchorRegistry],
  );
  const lastShown = useRef<RowsReport | null>(null);
  useLayoutEffect(() => {
    if (onRows === undefined) return;
    const rows = {
      ...reported,
      anchors: anchorRegistry.snapshot(),
      drawn: anchorRegistry.drawn(),
    };
    const prev = lastShown.current;
    if (prev !== null && sameRows(prev, rows)) return;
    lastShown.current = rows;
    onRows(rows);
  });
  // Leaving draws and mounts nothing. Under an error fallback, which reports
  // nothing itself, this report stands; another arm of the pane reports over
  // it in the same commit.
  const leaving = useLatestRef({ onRows, unbuilt });
  useLayoutEffect(
    () => () => {
      lastShown.current = null;
      const { onRows: report, unbuilt: left } = leaving.current;
      report?.({ ...left, cut: null, anchors: [], drawn: [] });
    },
    [],
  );
  // The blocked placeholder is final; the pending arm below renders nothing.
  // Rows held while no candidate has built are as settled as they were.
  useReportPaneSettled(
    waiting ||
      blocked ||
      (!contentPending &&
        !holdForGrammar &&
        !holdBlank &&
        (diffFile === null ||
          !diffRendersRows(diffFile) ||
          rowsFor === diffFile)),
  );

  // Show full diff takes its own button away, as does a same-file refresh that
  // uncaps the diff: only focus the button held as it left, in that same file,
  // lands, without scrolling, on the diff's own named group (so focus stays in
  // the diff and announces it), else on `revealLanding`. The cleanup reads the
  // last committed path, so a file switch's unmount never lands.
  const diffLandingRef = useRef<HTMLDivElement>(null);
  // An editor lives only in the line widget or an anchor row, so a host with
  // neither never observes its root and renders as before.
  const observesRoot =
    forgePatch !== undefined ||
    lineWidget !== undefined ||
    lineAnchors !== undefined;
  const diffRootRef = useCallback(
    (node: HTMLDivElement | null) => {
      diffLandingRef.current = node;
      if (observesRoot) setDiffRoot(node);
    },
    [observesRoot],
  );
  // The widget store reaches its view's whole table, so it goes once the view
  // has. After each commit, never as a cleanup: a tab hide runs those, and the
  // rows it hides can still render from the store.
  useEffect(() => {
    if (diffLandingRef.current === null) widgetStoreRef.current = null;
  });
  const footerFocus = useRef<{
    button: HTMLElement;
    hadFocus: boolean;
    forPath: string;
  } | null>(null);
  const committedPath = useRef(deferredPath);
  const captureFooter = useCallback(
    (node: HTMLButtonElement | null) => () => {
      if (node !== null)
        footerFocus.current = {
          button: node,
          hadFocus: node.contains(document.activeElement),
          forPath: committedPath.current,
        };
    },
    [],
  );
  // False only inside a held or preparing diff-pane slot, whose inert subtree
  // must not take focus.
  const { interactive } = useDiffPaneHold();
  // No dependency array: it consumes the capture every commit, after that
  // commit's ref cleanups wrote it. A button still mounted (a re-render that
  // kept it focused) never counts as taken away; defence in depth, as the
  // identity-stable capture callback only fires on a detach.
  useLayoutEffect(() => {
    const held = footerFocus.current;
    footerFocus.current = null;
    if (
      held !== null &&
      held.forPath === deferredPath &&
      !held.button.isConnected &&
      interactive
    )
      landHunkFocus(held, diffLandingRef.current ?? revealLanding?.current);
    committedPath.current = deferredPath;
  });
  const { keepLine, mark } = useModeLineAnchor(
    scrollerRef,
    drawn,
    deferredPath,
    diffFile,
    lineKeeper,
  );
  // A view that mounts onto a source built under the other theme (the arm
  // swap below keeps the build, a held candidate is released onto a new view)
  // first-commits the theme its source carries: the view clones the source in
  // render, before its own theme effect runs.
  useLayoutEffect(() => {
    const theme = isDark ? "dark" : "light";
    diffFile?.initTheme(theme);
    builtDiffFile?.initTheme(theme);
  }, [diffFile, builtDiffFile, isDark]);
  // A forge-patch upgrade lands in a step of its own, declared after the hook
  // above: the line read here from the hunk-only rows is the one the content
  // build restores. An editor open in this diff would lose its text with the
  // rebuild, so it holds the step until it closes.
  const upgradeHadFocus = useRef(false);
  useLayoutEffect(() => {
    const root = diffLandingRef.current;
    if (!pendingUpgrade || (root !== null && diffEditorOpen(root))) return;
    const active = document.activeElement;
    upgradeHadFocus.current =
      root !== null && active !== root && root.contains(active);
    keepLine();
    release();
  }, [pendingUpgrade, keepLine, release]);
  // Focus that was inside the rows the upgrade replaced lands on the diff's
  // own group, never on <body>.
  useLayoutEffect(() => {
    const had = upgradeHadFocus.current;
    upgradeHadFocus.current = false;
    if (!had || diffFile === null) return;
    const root = diffLandingRef.current;
    const active = document.activeElement;
    if (
      root !== null &&
      interactive &&
      (active === null || active === document.body || !active.isConnected)
    )
      root.focus({ preventScroll: true });
  }, [diffFile, interactive]);
  // A held build's release: the line read here off the held rows is the one
  // the new build restores (only when the held rows are the incoming build's
  // file: another file's line means nothing there), and focus that sat in
  // them, or was lost as the editor holding them closed, lands on the diff's
  // own group.
  const releasesSamePath = mounted.path === deferredPath;
  useLayoutEffect(() => {
    if (!releasing) return;
    const root = diffLandingRef.current;
    const active = document.activeElement;
    upgradeHadFocus.current =
      root !== null &&
      active !== root &&
      (active === null ||
        active === document.body ||
        !active.isConnected ||
        root.contains(active));
    if (releasesSamePath) keepLine();
    setHeldFor(null);
  }, [releasing, releasesSamePath, keepLine]);
  // A commit that replaced the rows, or a tab show: the keep judges its
  // releases, and focus that was in a row that left lands on the diff's own
  // group, unless its row took it back or it has moved elsewhere since.
  const landInteractive = useLatestRef(interactive);
  const selectionRowsRef = useRef({ diffFile, shownRecord, drawn });
  useLayoutEffect(() => {
    const focusLeft = keep.rowsReplaced(diffFile, drawn, shownRecord);
    // Lines read off other rows were never checked against these. A tab
    // show runs this again over the same ones, which still draw it.
    const was = selectionRowsRef.current;
    selectionRowsRef.current = { diffFile, shownRecord, drawn };
    const otherRows =
      was.diffFile !== diffFile || was.shownRecord !== shownRecord;
    if (otherRows) selectionRef.current = null;
    if (otherRows || was.drawn !== drawn) dropQuestion();
    const root = diffLandingRef.current;
    if (
      focusLeft &&
      root !== null &&
      landInteractive.current &&
      (focusIsLost() ||
        // Still in a discard prompt, whose return target went with the rows.
        discardPromptReturnsTo()?.isConnected === false)
    )
      root.focus({ preventScroll: true });
    return () => {
      // A drag under way ends here: the next record can share this build and
      // its view, and the drag would complete into that record's selection. On
      // a tab hide the library would leave its dragging class on: it takes it
      // off through a ref the hide has detached by then.
      const api = multiSelectRef.current;
      if (api?.getSelectionState().isSelecting) api.clearSelection();
      keep.rowsLeaving();
    };
  }, [keep, diffFile, drawn, shownRecord]);

  // A generated/minified file (one enormous line) would freeze the renderer:
  // placeholder + one-click opt-in. FIRST, so a blocked mega file never flashes
  // null while an irrelevant grammar loads. Held rows stay up instead.
  if (blocked && !waiting) {
    return (
      <DiffPlaceholder
        message="Looks like a generated or minified file"
        action={
          <Button
            size="xs"
            variant="outline"
            onClick={() => setShowAnyway(true)}
          >
            Show diff anyway
          </Button>
        }
      />
    );
  }
  // Inputs still settling: render nothing rather than a hunk-only diff we'd
  // immediately rebuild (the single-paint gate). Must precede the empty-state
  // placeholder so loading never reads as "No changes to show". Over budget
  // `holdForGrammar` is never true — the interim hljs paint isn't delayed for a
  // grammar only the worker needs.
  if (!waiting && (contentPending || holdForGrammar || holdBlank)) return null;
  if (!diffFile) return <DiffPlaceholder message={noBuildMessage(shown)} />;
  return (
    // The Show full landing: a named group, so focus that lands here stays in
    // the diff (scroll keys keep reading it) and announces which diff it is.
    <div
      ref={diffRootRef}
      role="group"
      aria-label={`Diff of ${deferredPath}`}
      tabIndex={-1}
      className="outline-none"
    >
      {inSlot && <span ref={rowsProbeRef} hidden />}
      {mark}
      {/* Keyed per build: the library clears its on-screen clone during render
          when the source changes, so a view React keeps across a discarded
          render would repaint in the light theme. And per record: a widget it
          holds open never carries to another record's rows of the same text. */}
      <DiffRowsRoot diffFile={diffFile}>
        <DiffRowsHeldContext value={rowsHeld}>
          <ShownRecordContext value={shownRecord}>
            <AnchorRenderContext value={renderAnchor ?? null}>
              {lineWidget?.enabled ? (
                // Line-comment mode: the multi-select variant adds clickable line numbers
                // and drag-to-select, for the composer a "+" opens. Opt-in only.
                <PaintedRowsBehindContext value={rowsBehind}>
                  <DiffViewWithMultiSelect<AnchorRowData>
                    key={viewKey(viewGen, diffFile)}
                    ref={multiSelectRef}
                    diffFile={diffFile}
                    // Worker ASTs land as a highlighter PROP, not a rebuild: the view's
                    // effect applies them to its own clone, so expansion state survives.
                    registerHighlighter={shownHighlighter}
                    diffViewMode={diffViewMode}
                    diffViewTheme={isDark ? "dark" : "light"}
                    diffViewHighlight
                    diffViewWrap
                    diffViewFontSize={12}
                    extendData={extendData}
                    renderExtendLine={renderExtendLine}
                    // Draws the "+" of the diff's own lines, none on an expanded one
                    // (flows through to the inner DiffView): it opens the widget slot.
                    diffViewAddWidget
                    enableMultiSelect
                    onMultiSelectComplete={onMultiSelectComplete}
                    onMultiSelectChange={onMultiSelectChange}
                    onAddWidgetClick={onAddWidgetClick}
                    renderWidgetLine={renderWidgetLine}
                    onCreateUseWidgetHook={onCreateUseWidgetHook}
                  />
                  <AfterRows
                    key={`${viewKey(viewGen, diffFile)} ${drawn} ${shownRecord}`}
                    onShown={drawHighlight}
                  />
                </PaintedRowsBehindContext>
              ) : (
                <DiffView<AnchorRowData>
                  key={viewKey(viewGen, diffFile)}
                  diffFile={diffFile}
                  registerHighlighter={shownHighlighter}
                  diffViewMode={diffViewMode}
                  diffViewTheme={isDark ? "dark" : "light"}
                  diffViewHighlight
                  diffViewWrap
                  diffViewFontSize={12}
                  extendData={extendData}
                  renderExtendLine={renderExtendLine}
                  onCreateUseWidgetHook={onCreateUseWidgetHook}
                />
              )}
            </AnchorRenderContext>
          </ShownRecordContext>
        </DiffRowsHeldContext>
      </DiffRowsRoot>
      <DiffCapFooter
        hidden={shownHidden}
        shortened={shownShortened}
        nearChange={shownNearChange}
        onShowFull={() => {
          keepLine();
          setShowFull(true);
        }}
        // Show full diff rebuilds the rows, and an editor open in them would
        // lose its text: held, with its reason, until the editor closes.
        held={observesRoot ? editorOpen : undefined}
        heldReason={observesRoot ? SHOW_FULL_COMPOSER_HELD : undefined}
        buttonRef={captureFooter}
      />
    </div>
  );
}

const SHOW_FULL_DIFF_LABEL = "Show full diff";

/**
 * The strip under a capped or shortened diff: what was hidden or shortened, and
 * Show full diff while lines are hidden. The one source of this copy for every
 * diff host. A host that holds its diff's actions passes `held`/`heldReason`
 * (the button then explains its hold and keeps its tab stop) and its own
 * `onButtonKeyDown`; without them the button is a plain Button.
 */
export function DiffCapFooter({
  hidden,
  shortened,
  nearChange,
  onShowFull,
  onButtonKeyDown,
  held,
  heldReason,
  buttonRef,
}: {
  hidden: number;
  shortened: number;
  /** How many of the shortened lines are drawn from near their change. */
  nearChange: number;
  onShowFull: (e: ReactMouseEvent<HTMLElement>) => void;
  onButtonKeyDown?: (e: ReactKeyboardEvent<HTMLElement>) => void;
  held?: boolean;
  heldReason?: string;
  buttonRef?: Ref<HTMLButtonElement>;
}) {
  if (hidden <= 0 && shortened <= 0) return null;
  return (
    <div className="flex items-center justify-center gap-3 border-t bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
      {hidden > 0 && (
        <span>
          {hidden.toLocaleString()} more {hidden === 1 ? "line" : "lines"}{" "}
          hidden for performance
        </span>
      )}
      {shortened > 0 && (
        <span>
          {shortened.toLocaleString()} long {shortened === 1 ? "line" : "lines"}{" "}
          shortened
          {hidden > 0 ? "" : " for performance"}
          {nearChange > 0 &&
            (nearChange === shortened
              ? ", shown from near the change"
              : `, ${nearChange.toLocaleString()} of them shown from near the change`)}
        </span>
      )}
      {hidden > 0 &&
        (held === undefined && heldReason === undefined ? (
          <Button
            ref={buttonRef}
            size="xs"
            variant="outline"
            onClick={onShowFull}
          >
            {SHOW_FULL_DIFF_LABEL}
          </Button>
        ) : (
          <DisabledReasonButton
            ref={buttonRef}
            size="xs"
            variant="outline"
            disabled={held}
            reason={heldReason}
            onKeyDown={onButtonKeyDown}
            onClick={onShowFull}
          >
            {SHOW_FULL_DIFF_LABEL}
          </DisabledReasonButton>
        ))}
    </div>
  );
}

const SPLIT_NARROW_REASON = "Pane too narrow for split view";

/**
 * The diff toolbar's "Diff options" sheet: the app-wide whitespace mode (where
 * the host has one) and the Unified/Split preference. It stays open while
 * settings change, each written at once, so the host must keep the trigger
 * mounted across every arm a flip passes through: an unmounted trigger takes
 * the portaled sheet, and the focus inside it, down with it.
 */
export function DiffOptionsSheet({
  splitDisabled,
  whitespace,
  stagingSide,
}: {
  /** The pane is too narrow for split (the host's `narrowPane`). */
  splitDisabled: boolean;
  /** Absent: the host has no whitespace mode, so its section, the gear's dot
   *  and the hidden-state name are all absent too. */
  whitespace?: {
    onToggle: (next: boolean) => void;
    /** Runs on each open, before any flip: a host whose flip would swap its
     *  arm while the other mode loads warms that read here. */
    onOpen?: () => void;
  };
  /** Working-tree staging host's side: shows its WHITESPACE_SHEET_STAGING_NOTE. */
  stagingSide?: StagingSide;
}) {
  const hidden = useHideWhitespace();
  const mode = useDiffViewMode(splitDisabled);
  // An open line composer holds the radios wherever it is (`lineComposerOpen`)
  // and the checkbox only on a diff a whitespace flip re-reads
  // (`whitespaceComposerOpen`). One can't open or close while focus is in the
  // sheet, so the read on open holds.
  const [held, setHeld] = useState({ whitespace: false, layout: false });
  const noteId = useId();
  const stagingNote =
    stagingSide === undefined
      ? undefined
      : WHITESPACE_SHEET_STAGING_NOTE[stagingSide];
  const wsHold = useDisabledReason({
    disabled: held.whitespace,
    reason: WHITESPACE_COMPOSER_HELD,
    describedBy: stagingNote === undefined ? undefined : noteId,
  });
  const unifiedHold = useDisabledReason({
    disabled: held.layout,
    reason: LAYOUT_COMPOSER_HELD,
  });
  // The narrow pane's reason wins on Split: closing the composer still
  // wouldn't offer it.
  const splitHold = useDisabledReason({
    disabled: splitDisabled || held.layout,
    reason: splitDisabled ? SPLIT_NARROW_REASON : LAYOUT_COMPOSER_HELD,
  });
  const checkboxId = useId();
  const unifiedId = useId();
  const splitId = useId();
  const displayId = useId();
  const marked = whitespace !== undefined && hidden;
  const label = marked
    ? "Diff options, whitespace changes hidden"
    : "Diff options";
  return (
    <Popover
      onOpenChange={(open) => {
        if (!open) return;
        setHeld({
          whitespace: whitespaceComposerOpen(),
          layout: lineComposerOpen(),
        });
        whitespace?.onOpen?.();
      }}
    >
      <PopoverTrigger
        onKeyDown={(e) => {
          // Closing the sheet returns focus here while Enter may still be held,
          // and a native button clicks on each Enter keydown: a repeat reopens it.
          if (e.repeat && e.key === "Enter") {
            e.preventDefault();
            e.preventBaseUIHandler();
          }
        }}
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={label}
            title={label}
            className="relative"
          />
        }
      >
        <GearSixIcon aria-hidden />
        {marked && (
          <span
            aria-hidden
            className="absolute top-0.5 right-0.5 size-1.5 bg-primary"
          />
        )}
      </PopoverTrigger>
      <PopoverContent align="end" className="w-64">
        <PopoverHeader>
          <PopoverTitle>Diff options</PopoverTitle>
        </PopoverHeader>
        {whitespace !== undefined && (
          <>
            <LabeledGroup label="Whitespace">
              <div
                className="flex items-center gap-2"
                title={wsHold.wrapperTitle}
              >
                <span
                  className={cn(
                    "inline-flex shrink-0",
                    wsHold.blockedReason !== null && "cursor-not-allowed",
                  )}
                >
                  <Checkbox
                    id={checkboxId}
                    checked={hidden}
                    readOnly={held.whitespace}
                    aria-disabled={held.whitespace || undefined}
                    aria-describedby={wsHold.describedBy}
                    className={ARIA_DISABLED_CLASS}
                    onCheckedChange={(next) => {
                      if (!held.whitespace) whitespace.onToggle(next);
                    }}
                  />
                </span>
                <Label
                  htmlFor={checkboxId}
                  className={cn(held.whitespace && "opacity-50")}
                >
                  Hide whitespace changes
                </Label>
              </div>
              {wsHold.blockedReason !== null && (
                <span id={wsHold.reasonId} className="sr-only">
                  {wsHold.blockedReason}
                </span>
              )}
              {stagingNote !== undefined && (
                <p id={noteId} className="pl-6 text-muted-foreground">
                  {stagingNote}
                </p>
              )}
            </LabeledGroup>
            <Separator />
          </>
        )}
        {/* The caption names the radiogroup itself, with no wrapping group:
            a group named the same would announce it twice. */}
        <div className="space-y-2">
          <Label id={displayId}>Diff display</Label>
          {/* readOnly on the group as well while a composer holds both radios:
              it is what states the hold (aria-readonly) to assistive tech. */}
          <RadioGroup
            aria-labelledby={displayId}
            readOnly={held.layout}
            value={mode.effective}
            onValueChange={(value) => {
              // Base UI types the group's value as `any`; the writer refuses
              // every pick while the narrow pane overrides the preference.
              if (value === "unified" || value === "split") mode.write(value);
            }}
          >
            <div
              className="flex items-center gap-2"
              title={unifiedHold.wrapperTitle}
            >
              <span
                className={cn(
                  "inline-flex shrink-0",
                  unifiedHold.blockedReason !== null && "cursor-not-allowed",
                )}
              >
                <Radio
                  id={unifiedId}
                  value="unified"
                  readOnly={held.layout}
                  aria-describedby={unifiedHold.describedBy}
                  className="data-readonly:opacity-50 data-readonly:focus-visible:opacity-100"
                />
              </span>
              <Label
                htmlFor={unifiedId}
                className={cn(held.layout && "opacity-50")}
              >
                Unified
              </Label>
            </div>
            <div
              className="flex items-center gap-2"
              title={splitHold.wrapperTitle}
            >
              <span
                className={cn(
                  "inline-flex shrink-0",
                  splitHold.blockedReason !== null && "cursor-not-allowed",
                )}
              >
                {/* Held by `readOnly` alone: Base UI's arrow-key roving skips
                    an aria-disabled radio, which would leave its reason
                    unreachable from the keyboard. */}
                <Radio
                  id={splitId}
                  value="split"
                  readOnly={splitDisabled || held.layout}
                  aria-describedby={splitHold.describedBy}
                  className="data-readonly:opacity-50 data-readonly:focus-visible:opacity-100"
                />
              </span>
              <Label
                htmlFor={splitId}
                className={cn((splitDisabled || held.layout) && "opacity-50")}
              >
                Split
              </Label>
            </div>
          </RadioGroup>
          {unifiedHold.blockedReason !== null && (
            <span id={unifiedHold.reasonId} className="sr-only">
              {unifiedHold.blockedReason}
            </span>
          )}
          {splitHold.blockedReason !== null && (
            <span id={splitHold.reasonId} className="sr-only">
              {splitHold.blockedReason}
            </span>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Renders a single file diff (with loading/binary/empty placeholders and the
 * Diff options sheet) for any diff query — working tree or a commit.
 */
export function DiffSurface({
  filePath,
  diff,
  repoPath,
  imageRevs,
  contentRevs,
  previewRev,
  lineAnchors,
  renderAnchor,
  lineWidget,
  stagingSide,
  forgePatch,
  paintsOtherCommit,
  revealInScrollHost,
}: {
  filePath: string;
  diff: UseQueryResult<FileDiff>;
  repoPath?: string;
  imageRevs?: ImageRevs;
  contentRevs?: DiffContentRevs;
  /** See {@link DiffContent}'s prop of the same name — preview only. */
  previewRev?: string;
  lineAnchors?: DiffLineAnchor[];
  /** An anchor's body from the host's current items, or null when it lists
   *  none of them (the row then draws nothing). Passed straight through and
   *  read live, never stored. */
  renderAnchor?: (anchor: DiffLineAnchor) => ReactNode;
  lineWidget?: LineWidget;
  /** See {@link DiffContent}'s prop of the same name. */
  stagingSide?: StagingSide;
  /** See {@link DiffContent}'s prop of the same name. */
  forgePatch?: ForgePatch;
  /** See {@link DiffContent}'s prop of the same name. */
  paintsOtherCommit?: boolean;
  /** See {@link DiffContent}'s prop of the same name. */
  revealInScrollHost?: boolean;
}) {
  return (
    <DiffContent
      filePath={filePath}
      data={diff.data}
      isPending={diff.isPending}
      isError={diff.isError}
      isPaused={diff.isPaused}
      isFetching={diff.isFetching}
      onRetry={() => void diff.refetch()}
      repoPath={repoPath}
      imageRevs={imageRevs}
      contentRevs={contentRevs}
      previewRev={previewRev}
      dataIsPlaceholder={diff.isPlaceholderData}
      lineAnchors={lineAnchors}
      renderAnchor={renderAnchor}
      lineWidget={lineWidget}
      stagingSide={stagingSide}
      forgePatch={forgePatch}
      paintsOtherCommit={paintsOtherCommit}
      revealInScrollHost={revealInScrollHost}
      whitespaceControl
    />
  );
}

/**
 * The diff renderer itself, decoupled from TanStack Query so callers with an
 * already-resolved FileDiff (e.g. a PR's split unified diff) can reuse it.
 */
export function DiffContent({
  filePath,
  data: liveData,
  isPending,
  isError,
  isPaused = false,
  isFetching = false,
  onRetry,
  repoPath,
  imageRevs: liveImageRevs,
  contentRevs: liveContentRevs,
  previewRev: livePreviewRev,
  dataIsPlaceholder: livePlaceholder,
  lineAnchors: liveLineAnchors,
  renderAnchor,
  lineWidget,
  stagingSide,
  anchorCommit: liveAnchorCommit,
  whitespaceControl = false,
  forgePatch: liveForgePatch,
  typechangeAnchors = false,
  whitespaceNote: liveWhitespaceNote,
  paintsOtherCommit = false,
  revealInScrollHost = false,
}: {
  filePath: string;
  /** Absent only when the source query has nothing to show; never an empty
   *  stand-in, which would read as "No changes to show". */
  data: FileDiff | undefined;
  isPending: boolean;
  /** Beside `data`, a failed refresh: the diff stays up under a notice. */
  isError: boolean;
  /** The source read is parked offline (react-query's `isPaused`). */
  isPaused?: boolean;
  /** The source read has a fetch in flight; over `isError` it hasn't settled
   *  yet. Omitted, an error reads as settled. */
  isFetching?: boolean;
  /** Refetches the source query; offered only on a failed refresh, since a
   *  parked read resumes by itself once back online. */
  onRetry?: () => void;
  /** With `imageRevs`, binary image files render as an image comparison. */
  repoPath?: string;
  imageRevs?: ImageRevs;
  /** Revs to read full file text from for highlight context (text diffs). */
  contentRevs?: DiffContentRevs;
  /** Rev to read the NEW side from for markdown preview when the diff is a
   *  server-provided patch with no trustworthy local rev pair (PR surfaces).
   *  Feeds ONLY the preview toggle/pane — never content-mode highlighting
   *  (silently-capped forge patches would mis-map tokens) and never image revs. */
  previewRev?: string;
  /** True while `data` is another query key's retained result (placeholder). Content
   *  mode token-maps whole-file reads at the CURRENT revs onto `data`'s hunks, so a
   *  placeholder pairing would highlight the wrong lines — the preview pane and image
   *  arms read whole files by rev and stay correct for the new selection. */
  dataIsPlaceholder?: boolean;
  /** Line-anchored annotations (e.g. PR review threads). Absent = no anchors. */
  lineAnchors?: DiffLineAnchor[];
  /** An anchor's body from the host's current items, or null when it lists
   *  none of them (the row then draws nothing). Passed straight through and
   *  read live, never stored. */
  renderAnchor?: (anchor: DiffLineAnchor) => ReactNode;
  /** Inline composer opened from a diff line (PR review). Absent = read-only. */
  lineWidget?: LineWidget;
  /** Set only by the working-tree staging host; enables the non-UTF-8 note.
   *  Absent = read-only host, no note. */
  stagingSide?: StagingSide;
  /** PR surfaces only: the commit oid gating the binary-size lookups (PR head on Files,
   *  the commit on Commits). undefined = local surface. See BinaryFileSummary. */
  anchorCommit?: string | null;
  /** Adds the whitespace section to the Diff options sheet and answers the
   *  whitespace palette action: set by {@link DiffSurface} and by the
   *  forge-patch hosts whose `data` comes through `useForgeWhitespaceDiff`. */
  whitespaceControl?: boolean;
  /** The diff text came from a forge (a pull request's patch), not from
   *  `contentRevs`: content mode builds only when the hunk-match guard
   *  (hunk-match.ts) passes, a hunk-only paint upgrades in place, and the
   *  whole-file and image reads come from `forgePatch.source`. */
  forgePatch?: ForgePatch;
  /** A joined typechange's text half takes `lineAnchors` and `lineWidget`
   *  (hosts that draw no binary pane's comments elsewhere). Omitted = the half
   *  is read-only. */
  typechangeAnchors?: boolean;
  /** One quiet line above a text diff (a forge-patch file that keeps its
   *  whitespace changes, and why). Not a live region. */
  whitespaceNote?: string;
  /** The host's comments name another commit than the one this paint shows
   *  (History while its header or its diff read lags the selection): the
   *  painted report says pending, so no comment is judged against it. */
  paintsOtherCommit?: boolean;
  /** Find in page may scroll every vertical host above the pane, up to the
   *  outermost (nested columns that scroll when the window is short). */
  revealInScrollHost?: boolean;
}) {
  // The pane measures itself: this surface mounts at widths from a full window
  // down to a rail-flanked column, and both the split gate and the toolbar's
  // container queries key off THIS box, not the viewport.
  const [paneRef, paneWidth] = useContainerWidth<HTMLDivElement>();
  // Pre-measure (`null`) is deliberately NOT an override, so the first paint
  // matches the persisted preference instead of flashing split→unified→split.
  const narrowPane = paneWidth !== null && paneWidth < SPLIT_MIN_CONTAINER_PX;

  // The picker's trigger is hidden below @md, so the palette action is its only
  // route at narrow widths — which makes the open state the toolbar's to own.
  const [langOpen, setLangOpen] = useState(false);
  // Raw ⇄ Preview for markdown/MDX files. Per-file and never persisted — a
  // sticky global "preview" would be meaningless on the non-markdown files
  // that are most of a diff list, so every file opens on Raw.
  const [mdView, setMdView] = useState<MarkdownDiffView>("raw");
  const [prevMdPath, setPrevMdPath] = useState(filePath);
  // Guarded same-component reset during render (React's adjust-state-when-
  // props-change idiom, same as RenderedDiff's prevPath resets): it converges
  // before commit, where an effect would paint the outgoing file's view first.
  if (prevMdPath !== filePath) {
    setPrevMdPath(filePath);
    if (mdView !== "raw") setMdView("raw");
  }
  const {
    wrapRef: langWrapRef,
    controlsRef,
    returnFocusIfTriggerHidden,
  } = useHiddenTriggerFocus({
    open: langOpen,
    close: () => setLangOpen(false),
  });
  const hideWhitespace = useHideWhitespace();
  // A change of arm (a push turning a text diff into a typechange, a
  // header-only, binary or empty one) would unmount the rows and an editor
  // open in them. The text-bearing arm on screen keeps painting its own inputs,
  // its line submits held, until its editors close; a record or file change
  // still drops it, as a rebuild's does.
  const [armNode, setArmNode] = useState<HTMLElement | null>(null);
  const armEditing = useDiffEditorCount(armNode) > 0;
  // What find in page can search: a Preview that drew a Markdown body, or rows
  // that drew an anchor's body. Code rows alone offer no find.
  const [previewBody, setPreviewBody] = useState(false);
  const [rowsDrawAnchor, setRowsDrawAnchor] = useState(false);
  const liveRecord = armRecordOf(liveForgePatch, liveContentRevs);
  const liveRetainedOther =
    liveData !== undefined &&
    (liveData.filePath !== filePath ||
      (whitespaceControl &&
        liveForgePatch === undefined &&
        !hideWhitespace &&
        liveData.whitespaceOnly === true));
  const liveArm = useMemo(
    () =>
      liveData === undefined
        ? null
        : rowsArmOf(liveData, filePath, {
            whitespaceOnly:
              (hideWhitespace || liveForgePatch !== undefined) &&
              liveData.whitespaceOnly === true,
            typechangeAnchors,
          }),
    [liveData, filePath, hideWhitespace, liveForgePatch, typechangeAnchors],
  );
  const [armShown, setArmShown] = useState<ArmPaint | null>(null);
  // A held arm draws one held paint, data only: rows, the panes above them,
  // notes, anchor placements (side, line, item ids). Nothing callable is held:
  // cards render from the host's current props by item id, and one the host no
  // longer lists draws nothing; line posting and Add suggestion are refused
  // while held, and the diff draws exactly the anchors its host hands it. A
  // release lands focus that sat in, or was lost from, the held body. Not
  // covered, and the classes this accepts: gd-conventions SKILL.md, In-diff
  // editor keep (held paint).
  const armHeld =
    armShown !== null &&
    armEditing &&
    !isPending &&
    liveData !== undefined &&
    !liveRetainedOther &&
    armShown.data.filePath === filePath &&
    armShown.record !== null &&
    (livePlaceholder === true || armShown.record === liveRecord) &&
    liveArm !== armShown.kind;
  if (!armHeld) {
    // A placeholder paint is the earlier record's, so it keeps that record.
    const next: ArmPaint | null =
      liveArm === null || liveRetainedOther || isPending || !liveData
        ? null
        : {
            kind: liveArm,
            data: liveData,
            record: livePlaceholder ? (armShown?.record ?? null) : liveRecord,
            contentRevs: liveContentRevs,
            forgePatch: liveForgePatch,
            imageRevs: liveImageRevs,
            previewRev: livePreviewRev,
            placeholder: livePlaceholder === true,
            anchorCommit: liveAnchorCommit,
            whitespaceNote: liveWhitespaceNote,
            lineAnchors: liveLineAnchors,
          };
    if (!sameArmPaint(armShown, next)) setArmShown(next);
  }
  // Every input the arm paints from, the panes above its rows and its
  // placeholder pairing included, is the held paint's: a live one would pair
  // the new head's revisions with the old source and text.
  const heldPaint = armHeld ? armShown : null;
  const data = heldPaint ? heldPaint.data : liveData;
  const contentRevs = heldPaint ? heldPaint.contentRevs : liveContentRevs;
  const forgePatch = heldPaint ? heldPaint.forgePatch : liveForgePatch;
  const hostImageRevs = heldPaint ? heldPaint.imageRevs : liveImageRevs;
  const previewRev = heldPaint ? heldPaint.previewRev : livePreviewRev;
  const dataIsPlaceholder = heldPaint ? heldPaint.placeholder : livePlaceholder;
  const anchorCommit = heldPaint ? heldPaint.anchorCommit : liveAnchorCommit;
  const whitespaceNote = heldPaint
    ? heldPaint.whitespaceNote
    : liveWhitespaceNote;
  // A thread the live diff anchors would render beside the held text.
  const lineAnchors = heldPaint ? heldPaint.lineAnchors : liveLineAnchors;
  // The rows below keep an earlier build of this arm for an editor (a
  // same-arm hold), which the notice names as the held paint's.
  const [rowsHeldBelow, setRowsHeldBelow] = useState(false);
  // Computed above the early-return chain (which the `emptyDiff` arm joins, so
  // the text is trimmed once) because the registrations below are hooks: offer
  // each action only in the states that actually render its control.
  const emptyDiff = data !== undefined && data.text.trim() === "";
  // A section that changed no content (an empty file, a mode change, a pure
  // rename or copy) has no body for a toolbar to configure.
  const dataText = data?.text;
  const headerOnly = useMemo(
    () => (dataText === undefined ? null : classifyHeaderOnlyDiff(dataText)),
    [dataText],
  );
  // A host keeping previous data retains the other mode's answer through the
  // refetch after a flip, and it keeps painting: the two answers differ only in
  // whitespace lines, so a flip never blanks a read-only host. The one stale
  // case is a hunkless whitespace-only `-w` answer once the mode is off: its
  // empty text would claim "No changes to show". A forge-patch host's view
  // (useForgeWhitespaceDiff) follows the mode itself, and holds a `-w` view
  // past a flip only while an editor is open, so its marks are never stale.
  const modeStale =
    whitespaceControl &&
    forgePatch === undefined &&
    !hideWhitespace &&
    data !== undefined &&
    data.whitespaceOnly === true;
  // Another file's retained answer, or the stale one above: none of it paints.
  const retainedOther =
    data !== undefined && (data.filePath !== filePath || modeStale);
  const whitespaceOnly =
    (hideWhitespace || forgePatch !== undefined) &&
    data !== undefined &&
    !retainedOther &&
    data.whitespaceOnly === true;
  // A failed refresh keeps the diff, and its toolbar, on screen.
  const showsToolbar =
    !isPending &&
    data !== undefined &&
    !retainedOther &&
    !data.isBinary &&
    !emptyDiff &&
    headerOnly === null &&
    !whitespaceOnly;
  // Preview's rev source: the diff's own pair where there is one, else the
  // new-side-only `previewRev`. Deliberately not merged into `contentRevs` — a
  // previewRev host has no old side and must not light up content mode.
  // A forge-patch host's pair never feeds it, local or forge-read: its Preview
  // stays on the host's head-only `previewRev`, as on every other PR view.
  const localRevs = forgePatch === undefined ? contentRevs : undefined;
  const previewRevs: DiffContentRevs | undefined =
    localRevs ??
    (previewRev === undefined ? undefined : { newRev: previewRev });
  const canPreview =
    showsToolbar && canPreviewMarkdown(filePath, repoPath, previewRevs);
  const previewOn = canPreview && mdView === "preview";
  // The text arm's Preview body's own guard, read before the returns.
  const previewShown =
    previewOn && Boolean(repoPath) && previewRevs !== undefined;
  // Each capture node records whether it held focus in its own ref cleanup,
  // which runs before that node's removal: never React's deletion order between
  // siblings, nor a blur event that removal may not fire.
  const paneHeldFocus = useRef(false);
  const captureHeldRef = useCallback(
    (node: HTMLElement | null) => () => {
      if (node !== null && node.contains(document.activeElement))
        paneHeldFocus.current = true;
    },
    [],
  );
  // The text scroller is a capture node and the line anchor's scroller. One
  // identity-stable ref serves both, so a re-render never runs the capture's
  // cleanup, and a detached scroller is never readable.
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const scrollerCaptureRef = useCallback(
    (node: HTMLDivElement | null) => {
      scrollerRef.current = node;
      setArmNode(node);
      const capture = captureHeldRef(node);
      return () => {
        capture();
        scrollerRef.current = null;
        setArmNode(null);
      };
    },
    [captureHeldRef],
  );
  // A load or a refetch can take the toolbar away (a new selection, the file
  // emptied, a mode-only change left): only focus the pane held as that subtree
  // left lands on the replacing arm's body (the path-row controls over an
  // image), and focus on <body> or outside the pane never moves. Declared ahead
  // of the Preview rescue, whose landing persists across arms, so a swap that
  // drops both lands on the new body.
  const armLandingRef = useRef<HTMLDivElement | null>(null);
  const armRescueRef = useRef<HTMLElement | null>(null);
  const previewRescueRef = useRef<HTMLElement | null>(null);
  const prevSwapRef = useRef({ path: filePath, toolbar: showsToolbar });
  // No dependency array: it derives both rescue refs and consumes the record
  // every commit, after that commit's ref cleanups wrote it and before the
  // hooks below run (react-dom 19.3.1 commit order). The Preview rescue also
  // passes a same-file Raw/Preview toggle from <body>; another file's swap
  // passes only held focus. The toolbar rescue falls back to the controls,
  // since the image and typechange arms render no landing.
  const armHeldOn = useRef<string | null>(null);
  useLayoutEffect(() => {
    const held = paneHeldFocus.current;
    // An arm hold released as its editors closed: focus the closing editor
    // lost (its field leaves before the scroller's capture runs) lands as held
    // focus does. A live element, or one outside the pane, keeps it.
    const lost =
      armHeldOn.current === filePath &&
      !armEditing &&
      interactive &&
      focusIsLost();
    armHeldOn.current = armHeld ? filePath : null;
    const sameToolbarFile =
      showsToolbar &&
      prevSwapRef.current.toolbar &&
      prevSwapRef.current.path === filePath;
    armRescueRef.current =
      held || lost ? (armLandingRef.current ?? controlsRef.current) : null;
    previewRescueRef.current =
      held || sameToolbarFile ? controlsRef.current : null;
    prevSwapRef.current = { path: filePath, toolbar: showsToolbar };
    paneHeldFocus.current = false;
  });
  useFocusOnControlsSwap(showsToolbar, armRescueRef);
  useFocusOnControlsSwap(previewOn, previewRescueRef);
  // Bringing the toolbar back unmounts that body: only focus it held as it left
  // (read in its ref cleanup, which runs before removal) lands on the toolbar's
  // own landing, so a cold load or another file's swap never takes focus.
  const armHeldFocus = useRef(false);
  const armRef = useCallback((node: HTMLDivElement | null) => {
    armLandingRef.current = node;
    return () => {
      armHeldFocus.current =
        node !== null && node.contains(document.activeElement);
      armLandingRef.current = null;
    };
  }, []);
  const toolbarWasShown = useRef(showsToolbar);
  useLayoutEffect(() => {
    const was = toolbarWasShown.current;
    toolbarWasShown.current = showsToolbar;
    if (was || !showsToolbar) return;
    const owned = armHeldFocus.current;
    armHeldFocus.current = false;
    if (owned && focusIsLost())
      controlsRef.current?.focus({ preventScroll: true });
  }, [showsToolbar, controlsRef]);
  // False only inside a held or preparing diff-pane slot, which `inert` can't
  // shield from global hotkeys.
  const { interactive } = useDiffPaneHold();
  useHotkeyAction(
    "change-diff-language",
    () => setLangOpen(true),
    // In Preview the picker isn't mounted, so the action would open nothing.
    interactive && showsToolbar && !previewOn && Boolean(fileExt(filePath)),
  );
  // One scope per pane over its prose: the preview body or the anchor rows,
  // with the prose watch dropping folded threads and text-free documents.
  // The filter chord is find's only over a preview; in Raw view it stays the
  // file filter's. The root is never focusable (it would take every click into
  // the code), so a close lands on the path row's controls.
  const visitKey = useRepoVisitKey(repoPath ?? "");
  const paintedRecord = armRecordOf(forgePatch, contentRevs) ?? previewRev;
  const find = useFindScope({
    scopeKey: JSON.stringify([visitKey, filePath, previewShown, paintedRecord]),
    available:
      interactive &&
      armNode !== null &&
      (previewShown ? previewBody : rowsDrawAnchor),
    rowPad: "px-3",
    diffPane: true,
    filterChord: previewShown,
    landing: () => controlsRef.current,
    revealInScrollHost,
    watchProse: true,
  });
  const findPaneRef = find.paneRef;
  const shellRef = useCallback(
    (node: HTMLDivElement | null) => {
      paneRef(node);
      findPaneRef(node);
    },
    [paneRef, findPaneRef],
  );
  // Preview unmounts this pane's rows, so an editor open in them holds the
  // toggle with its reason, and the palette route refuses at fire time.
  function flipMdView(next: MarkdownDiffView) {
    if (next === mdView) return;
    if (armNode !== null && diffEditorOpen(armNode)) {
      toast.info(PREVIEW_COMPOSER_HELD);
      return;
    }
    setMdView(next);
  }
  useHotkeyAction(
    "toggle-markdown-preview",
    () => flipMdView(mdView === "raw" ? "preview" : "raw"),
    interactive && canPreview,
  );
  // Every whitespace flip this pane owns goes through here: an open line
  // composer on a diff the flip re-reads, in this pane or any other, would
  // unmount with its rebuilt view and lose its text.
  const setHideWhitespaceRaw = useSetHideWhitespace();
  function flipWhitespace(next: boolean) {
    if (whitespaceComposerOpen()) {
      toast.info(WHITESPACE_COMPOSER_HELD);
      return;
    }
    setHideWhitespaceRaw(next);
  }
  // Not gated on the toolbar: the whitespace-only, binary and empty arms
  // answer it too.
  useHotkeyAction(
    "toggle-hide-whitespace",
    () => flipWhitespace(!hideWhitespace),
    interactive && whitespaceControl,
  );
  const viewMode = useDiffViewMode(narrowPane);
  // The layout flip rebuilds the view too, so an open composer refuses it the
  // same way, probed at fire time (opening one re-renders nothing here).
  function flipMode() {
    if (lineComposerOpen()) {
      toast.info(LAYOUT_COMPOSER_HELD);
      return;
    }
    viewMode.write(viewMode.effective === "unified" ? "split" : "unified");
  }
  // Offered only while a diff is laid out (the toolbar arm, outside Preview),
  // so the flip shows where it is asked; the sheet also takes a pick on the
  // whitespace-only and stale arms. Never under the narrow pane's override.
  useHotkeyAction(
    "toggle-diff-view-mode",
    flipMode,
    interactive && showsToolbar && !previewOn && !narrowPane,
  );
  // The two arms below with a blank body: a pending read (a parked one says so
  // instead) and another key's retained data. Every other arm's own markup is
  // final. The children report their own gates: ImagePanes its reads and image
  // decodes, MarkdownDocPreview its file read, RenderedDiff its inputs and
  // first row.
  useReportPaneSettled(!(isPending && !isPaused) && !retainedOther);

  // A PR host's image arm draws the host's live pair whenever it has one. Only
  // while it has none does it keep the last pair it drew for this record and
  // path, so a wrong pair never outlives the right one's arrival. A
  // placeholder paint is the previous record's diff, so it keeps that one's.
  // A pair the host can't read drops the kept one: it isn't this diff's.
  const scope = forgePatch?.scope;
  const imageLive: ImageOn | undefined =
    forgePatch !== undefined &&
    hostImageRevs !== undefined &&
    forgePatch.source !== null
      ? {
          scope,
          path: filePath,
          oldPath: dataIsPlaceholder ? filePath : (data?.oldPath ?? filePath),
          revs: hostImageRevs,
          source: forgePatch.source,
        }
      : undefined;
  const [imageKept, setImageKept] = useState<ImageOn | null>(null);
  const keptValid =
    imageKept !== null &&
    forgePatch?.pairUnavailable !== true &&
    imageKept.path === filePath &&
    (dataIsPlaceholder === true || imageKept.scope === scope);
  const imageOn =
    keptValid && (dataIsPlaceholder || imageLive === undefined)
      ? imageKept
      : imageLive;
  if (
    imageLive !== undefined &&
    !dataIsPlaceholder &&
    data !== undefined &&
    !retainedOther &&
    imageMime(filePath) !== null
  ) {
    if (!sameImage(imageKept, imageLive)) setImageKept(imageLive);
  } else if (imageKept !== null && !keptValid && !dataIsPlaceholder)
    setImageKept(null);
  const imageRevs = forgePatch === undefined ? hostImageRevs : imageOn?.revs;
  const imagePatch =
    forgePatch === undefined ? undefined : { source: imageOn?.source ?? null };
  // SVG panes above the rows change the layout with no scroll or build, so
  // they hand the line back through the diff's own anchor.
  const lineKeeper = useRef<LineKeeper | null>(null);
  const keeper = forgePatch === undefined ? undefined : lineKeeper;
  // Panes leaving from above rows that stay can't run an effect of their own,
  // so their presence edge hands the line back here.
  const svgPanes =
    showsToolbar &&
    !previewOn &&
    Boolean(repoPath) &&
    imageRevs !== undefined &&
    filePath.toLowerCase().endsWith(".svg");
  // biome-ignore lint/correctness/useExhaustiveDependencies: it runs once per presence edge, which `svgPanes` names
  useLayoutEffect(() => {
    lineKeeper.current?.restore();
  }, [svgPanes]);

  // ~200px of unshrinkable text, so it shows only where the pane has the room;
  // the sr-only twin carries it at every width, and `aria-hidden` on the
  // visible copy keeps the two from announcing twice. Hidden in Preview, which
  // reads the full file rather than the truncated diff.
  const truncatedMeta = showsToolbar && data?.isTruncated && !previewOn && (
    <>
      <span aria-hidden className="hidden shrink-0 @2xl/diff-pane:inline">
        (truncated — diff too large)
      </span>
      <span className="sr-only">(truncated — diff too large)</span>
    </>
  );
  // Every arm renders this shell: the notice where retained data shows, then
  // the path row, then the arm's body. The row has one height in every arm,
  // so only a visible (degraded) notice coming or going moves the body on an
  // arm swap; its controls render only over a text diff (`showsToolbar`).
  const shell = (body: ReactNode, notice: ReactNode = null) => (
    <div
      ref={shellRef}
      className={DIFF_PANE_ROOT_CLASS}
      onKeyDown={find.onPaneKeyDown}
    >
      {notice !== null && (
        <span className="contents" ref={captureHeldRef}>
          {notice}
        </span>
      )}
      <DiffPathRow
        filePath={filePath}
        meta={truncatedMeta}
        controlsRef={controlsRef}
      >
        {canPreview && (
          <span className="contents" ref={captureHeldRef}>
            <MarkdownViewToggle
              view={mdView}
              onChange={flipMdView}
              heldReason={armEditing ? PREVIEW_COMPOSER_HELD : undefined}
            />
          </span>
        )}
        {/* The picker and the options sheet configure the raw diff, so they
            leave the cluster while Preview is up (the same swap this row
            already does for the working-tree selection actions). */}
        {showsToolbar && !previewOn && (
          <span className="contents" ref={captureHeldRef}>
            {/* The only variable-width control here (its label follows the
                language name), so it's the one that goes under @md — leaving
                the row a fixed floor. It follows the width alone: a narrowing
                collapses it (zero size, invisible, its margin taking back the
                row's gap) and closes its popup at that resize. Never
                display:none: Base UI anchors to the trigger, and a
                display:none one puts the popup at 0,0, as a palette open below
                @md would. Never `absolute` either: WebKit on macOS keeps the
                cluster's old width when a container query puts it back in
                flow.
                `empty:hidden` keeps the row's gap off an extensionless file,
                where the picker renders nothing. */}
            <span
              ref={langWrapRef}
              className="invisible -me-1.5 flex size-0 overflow-hidden empty:hidden @md/diff-pane:visible @md/diff-pane:me-0 @md/diff-pane:size-auto @md/diff-pane:overflow-visible"
            >
              <DiffLanguagePicker
                filePath={filePath}
                open={langOpen}
                onOpenChange={(open) => {
                  setLangOpen(open);
                  if (!open) returnFocusIfTriggerHidden();
                }}
              />
            </span>
          </span>
        )}
        {/* Mounted through both flip directions' arms (the whitespace-only
            arm, and the stale blank one a flip off passes through), so an open
            sheet and the focus inside it survive the settle. */}
        {!previewOn && (showsToolbar || whitespaceOnly || modeStale) && (
          <span className="contents" ref={captureHeldRef}>
            <DiffOptionsSheet
              splitDisabled={narrowPane}
              // The note shows on the whitespace-only arm, whose flip off
              // returns to the staging view. Gap: readViewDiff drops the plain
              // read's truncation and encoding, so an over-cap or undecodable
              // file keeps the note though its flip lands on a text fallback.
              stagingSide={whitespaceOnly ? stagingSide : undefined}
              whitespace={
                whitespaceControl ? { onToggle: flipWhitespace } : undefined
              }
            />
          </span>
        )}
      </DiffPathRow>
      {find.bar}
      <div ref={find.rootRef} className="contents">
        {body}
      </div>
    </div>
  );
  // Every arm but the text, image and typechange ones is a focus landing for a
  // toolbar swap: its body, a sibling of the row, never an ancestor of a
  // scroller (it would take every click into it, so those arms' bodies aren't
  // one). Each arm's body is keyed apart, since the text body reusing this node
  // would drop its tabIndex under held focus. `busy` marks a blank, loading body.
  const landing = (content: ReactNode, busy = false) => (
    <div
      key="arm-landing"
      ref={armRef}
      tabIndex={-1}
      aria-busy={busy || undefined}
      className="min-h-0 flex-1 outline-none"
    >
      {content}
    </div>
  );

  // A binary file's arms, read before the returns: the image arm's guard below,
  // and a typechange's stacked halves (on an image path too, for a host that
  // anchors the text half).
  const halves = data?.isBinary ? typechangeHalves(data.text, filePath) : null;
  const imageArm =
    data?.isBinary === true &&
    Boolean(repoPath) &&
    imageRevs !== undefined &&
    imageMime(filePath) !== null &&
    !(typechangeAnchors && halves !== null);
  // The body the returns below draw. Any change of it (an arm hold's release
  // included) lands focus the pane held as the old body left, on the new
  // body's landing or the path row's controls, as the toolbar edge does.
  const paneArm = paneArmOf({
    isPending,
    retainedOther,
    data,
    imageArm,
    typechange: halves !== null,
    whitespaceOnly,
    emptyDiff,
    headerOnly: headerOnly !== null,
  });
  useFocusOnControlsSwap(paneArm, armRescueRef);
  // One report stream for every arm, by value: the text arm's rows and a
  // typechange's text half report what they draw and mount, and every other
  // arm mounts no rows. It goes to the enclosing file slot as the pane's
  // painted report (painted-view.ts), published only while this pane is
  // mounted.
  const publish = usePaintedPublish();
  const latest = useRef<PaneReport | null>(null);
  const published = useRef<PaneReport | null>(null);
  const mounted = useRef(false);
  const dataTruncated = data?.isTruncated === true;
  // A report's patch is the text its rows build from (an arm with no rows
  // names its data's), and `truncated` is that text's own cut mark. Each
  // source says how its rows came in; the mark (and a half's own overrides)
  // derive from this render's read, so a replay never reuses a stale result.
  const fromRows: Record<RowsFrom, (rows: RowsReport) => PaneReport> = {
    read: (rows) => paneReportOf(rows, dataTruncated),
    // Rows still showing an earlier text (a deferred frame) claim no mark.
    rows: (rows) =>
      paneReportOf(rows, dataTruncated && rows.text === data?.text),
    // A typechange's text half builds from its own section of the read.
    half: (rows) =>
      paneReportOf(
        {
          ...rows,
          path: filePath,
          whitespaceHidden: data?.whitespaceHidden === true,
        },
        dataTruncated && rows.text === halves?.text,
      ),
  };
  const lastIn = useRef<{ rows: RowsReport; from: RowsFrom } | null>(null);
  const report = (rows: RowsReport, from: RowsFrom) => {
    lastIn.current = { rows, from };
    const built = fromRows[from](rows);
    const next: PaneReport = paintsOtherCommit
      ? { ...built, cut: "pending" }
      : built;
    latest.current = next;
    // Ahead of the mount gate: a first mount's and a re-show's rows report
    // before the mount effect runs.
    setRowsDrawAnchor(built.drawn.length > 0);
    if (!mounted.current || samePaneReport(published.current, next)) return;
    published.current = next;
    publish(next);
  };
  const rowsReport =
    !isPending &&
    !retainedOther &&
    data !== undefined &&
    (data.isBinary
      ? !imageArm && halves !== null
      : !whitespaceOnly && !emptyDiff && headerOnly === null && !previewShown);
  // A failed read with nothing to show paints no patch at all: pending too.
  const armCut = ((): PaintedCut | null => {
    if (previewShown) return "preview";
    return isPending || retainedOther || data === undefined ? "pending" : null;
  })();
  // Whether the rows arm's diff has reported since the arm came up: one that
  // never commits (a renderer throw on its first mount) mounts nothing, and
  // the pane says so as a pending paint.
  const rowsSeen = useRef(false);
  const noRows = (cut: PaintedCut | null): RowsReport => ({
    path: filePath,
    text: data?.text ?? "",
    cut,
    whitespaceHidden: data?.whitespaceHidden === true,
    anchors: [],
    drawn: [],
  });
  useLayoutEffect(() => {
    if (!rowsReport) {
      rowsSeen.current = false;
      report(noRows(armCut), "read");
    } else if (!rowsSeen.current) report(noRows("pending"), "read");
    // The rows report only when they change: re-run their last report, so a
    // `paintsOtherCommit` flip or a new read under unchanged rows still
    // reaches the host.
    else if (lastIn.current !== null)
      report(lastIn.current.rows, lastIn.current.from);
  });
  // Declared after the arm report, so a mount publishes that commit's report;
  // the pane's children report before it on every later commit.
  useLayoutEffect(() => {
    mounted.current = true;
    published.current = latest.current;
    publish(published.current);
    return () => {
      mounted.current = false;
      published.current = null;
      publish(null);
    };
  }, [publish]);
  const rowsIn = (rows: RowsReport) => {
    rowsSeen.current = true;
    report(rows, "rows");
  };
  const halfReport =
    data === undefined
      ? undefined
      : (half: RowsReport) => {
          rowsSeen.current = true;
          report(half, "half");
        };

  // Diffs load near-instantly from local git, so a skeleton only adds a flash
  // and a layout shift on the way to the real content: the body stays blank
  // under the path row until it's ready. A read parked offline would stay
  // blank forever, so it says why instead.
  if (isPending) {
    return shell(
      isPaused
        ? landing(
            <DiffPlaceholder message={offlinePendingMessage("this diff")} />,
          )
        : landing(null, true),
    );
  }
  // Every backend diff command echoes the requested path back verbatim, so a
  // mismatch means `data` is a stale placeholder from the previously selected
  // file's key. Re-scope this if the backend ever normalizes the path it returns.
  // A retained whitespace-only answer with the mode off (`modeStale`) lands
  // here too.
  if (retainedOther) return shell(landing(null, true));
  // Only a failure with nothing to show replaces the body: react-query keeps the
  // last good diff beside `isError`, and that stays up under a notice.
  if (!data) {
    return shell(
      landing(<DiffPlaceholder message="Could not load diff for this file" />),
    );
  }
  // The old side's whole-file reads follow the diff's own pairing. A placeholder
  // never lends its `oldPath`: it is another key's diff (another commit's, for
  // the same path), while the revs already name the new selection.
  const oldSidePath = dataIsPlaceholder ? filePath : (data.oldPath ?? filePath);
  // A kept pair reads its old side where it was paired, so a renamed image's
  // old side never re-keys under a placeholder.
  const imageOldPath = imageOn?.oldPath ?? oldSidePath;

  // Error + fetching (a reconnect's resumed read) is unsettled: no notice. A
  // settled error says it failed, with Retry; a park (alone, or over an error)
  // says offline, without one. The gate and the copy key on the same two arms,
  // so an unsettled error can never fall through to the offline sentence.
  const failed = refreshFailed({ isError, isPaused, isFetching });
  const notice = (
    <DegradedListNotice
      noun="this diff"
      degraded={failed || isPaused}
      message={
        // Held content is no loaded version of the live read: name it as the
        // earlier one an editor keeps.
        heldPaint !== null || rowsHeldBelow
          ? heldNoticeMessage(failed)
          : detailNoticeMessage({
              noun: "diff",
              isError: failed,
              // The live read's state, as the rest of the notice is.
              stale: livePlaceholder ?? false,
            })
      }
      onRetry={failed ? onRetry : undefined}
      className="shrink-0 border-b py-1.5"
    />
  );
  // The binary, image, empty and header-only arms draw retained data too, so
  // they carry the same notice as the text diff.
  if (data.isBinary) {
    // A host that anchors the typechange halves draws them on an image path
    // too: its text half carries that host's comments and composer.
    if (
      repoPath &&
      imageRevs &&
      imageMime(filePath) &&
      !(typechangeAnchors && halves !== null)
    ) {
      return shell(
        <div key="arm-image" className="min-h-0 flex-1">
          <ImageDiff
            key={imageOn?.scope}
            repoPath={repoPath}
            filePath={filePath}
            oldPath={imageOldPath}
            revs={imageRevs}
            forgePatch={imagePatch}
          />
        </div>,
        notice,
      );
    }
    // A file↔symlink typechange with one binary half stacks both halves in
    // git's order. The text half is read-only unless the host opts in: hosts
    // that group a binary pane's comments outside it would render an inline
    // anchor twice. A joined typechange is binary and no whitespace mode
    // re-reads it, so its wrappers read "layout".
    const halfAnchors = typechangeAnchors ? lineAnchors : undefined;
    const halfWidget = typechangeAnchors ? lineWidget : undefined;
    if (halves !== null) {
      const band = (
        <div
          key="band"
          className={cn(
            "flex flex-col items-center gap-1 py-3 text-muted-foreground",
            halves.binaryFirst ? "border-b" : "border-t",
          )}
        >
          <p className="flex items-center gap-1.5 text-xs">
            <FileIcon aria-hidden className="size-4" />
            {TYPECHANGE_BAND_LABEL[halves.binaryEnd]}
          </p>
          {repoPath !== undefined ? (
            <BinaryFileSummary
              repoPath={repoPath}
              filePath={filePath}
              text={data.text}
              worktreeNewSide={imageRevs?.new === null}
              anchorCommit={anchorCommit}
              held={dataIsPlaceholder === true}
              variant="band"
            />
          ) : null}
        </div>
      );
      const textHalf = (
        <GitDiffView
          key="text"
          filePath={filePath}
          oldPath={filePath}
          text={halves.text}
          repoPath={repoPath}
          lineAnchors={halfAnchors}
          renderAnchor={renderAnchor}
          lineWidget={halfWidget}
          keepScope={scope}
          dataIsPlaceholder={dataIsPlaceholder}
          armHeld={armHeld}
          onRowsHeld={setRowsHeldBelow}
          forceUnified={narrowPane}
          revealLanding={controlsRef}
          scrollerRef={scrollerRef}
          onRows={halfReport}
        />
      );
      return shell(
        <div
          key="arm-typechange"
          ref={scrollerCaptureRef}
          className="min-h-0 flex-1 overflow-auto"
        >
          {halves.binaryFirst ? [band, textHalf] : [textHalf, band]}
        </div>,
        notice,
      );
    }
    return shell(
      landing(
        <DiffPlaceholder
          message="Binary file — no text diff available"
          action={
            repoPath !== undefined ? (
              <BinaryFileSummary
                repoPath={repoPath}
                filePath={filePath}
                text={data.text}
                worktreeNewSide={imageRevs?.new === null}
                anchorCommit={anchorCommit}
                held={dataIsPlaceholder === true}
              />
            ) : undefined
          }
        />,
      ),
      notice,
    );
  }
  // Ahead of the empty and header-only arms, which under `-w` would say nothing
  // changed. The button lands focus on this body first, since a host with no
  // placeholder blanks the pane for the reload.
  if (whitespaceOnly) {
    const modeLine =
      headerOnly?.kind === "mode" ? modeChangeMessage(headerOnly) : null;
    return shell(
      landing(
        <DiffPlaceholder
          message={WHITESPACE_ONLY_MESSAGE}
          action={
            <div className="flex flex-col items-center gap-2">
              {headerOnly !== null && <HeaderOnlyDetail diff={headerOnly} />}
              {modeLine !== null && <p className="text-xs">{modeLine}</p>}
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  armLandingRef.current?.focus({ preventScroll: true });
                  flipWhitespace(false);
                }}
              >
                {SHOW_WHITESPACE_LABEL}
              </Button>
            </div>
          }
        />,
      ),
      notice,
    );
  }
  if (emptyDiff) {
    // An untracked empty file's --no-index diff is header-only, which the arm
    // below names; an empty answer for one still never reads as unchanged.
    return shell(
      landing(
        <DiffPlaceholder
          message={
            stagingSide === "untracked"
              ? headerOnlyMessage({ kind: "new-empty" })
              : "No changes to show"
          }
        />,
      ),
      notice,
    );
  }
  // Ahead of the preview arms, so a new empty Markdown file never opens Preview.
  if (headerOnly !== null) {
    return shell(
      landing(
        <DiffPlaceholder
          message={headerOnlyMessage(headerOnly)}
          action={<HeaderOnlyDetail diff={headerOnly} />}
        />,
      ),
      notice,
    );
  }

  // SVGs are text, but they're also images: show the rendered old/new
  // comparison above the code diff when revisions are available.
  const svgPreview = Boolean(
    repoPath && imageRevs && filePath.toLowerCase().endsWith(".svg"),
  );

  return shell(
    <Fragment key="arm-text">
      {/* Not gated on Preview, unlike the truncated label: the whole-file
          staging rule holds whichever view is up. */}
      {stagingSide !== undefined && data.undecodable && (
        <InfoNote className="shrink-0">
          {UNDECODABLE_NOTE_COPY[stagingSide]}
        </InfoNote>
      )}
      {whitespaceNote !== undefined && (
        <InfoNote className="shrink-0">{whitespaceNote}</InfoNote>
      )}
      <div ref={scrollerCaptureRef} className="min-h-0 flex-1 overflow-auto">
        {previewOn && repoPath && previewRevs ? (
          // Passed the raw revs, not the truncation-stripped pair below:
          // preview reads the file, not the diff, so it works on exactly the
          // truncated diffs content mode gives up on. Its own capture node,
          // since the scroller persists when only Preview leaves.
          <span className="contents" ref={captureHeldRef}>
            <MarkdownDocPreview
              repoPath={repoPath}
              filePath={filePath}
              oldPath={oldSidePath}
              revs={previewRevs}
              onBody={setPreviewBody}
            />
          </span>
        ) : (
          <>
            {svgPreview && repoPath && imageRevs && (
              <div className="border-b">
                <ImagePanes
                  key={imageOn?.scope}
                  repoPath={repoPath}
                  filePath={filePath}
                  oldPath={imageOldPath}
                  revs={imageRevs}
                  forgePatch={imagePatch}
                  lineKeeper={keeper}
                />
              </div>
            )}
            <GitDiffView
              filePath={filePath}
              oldPath={oldSidePath}
              text={data.text}
              repoPath={repoPath}
              // A truncated diff was cut by the byte cap and can't line up
              // with the full file text, and a placeholder one belongs to the
              // previous selection while the revs already name the new — neither
              // pairing can be whole-file highlighted.
              contentRevs={
                data.isTruncated || dataIsPlaceholder ? undefined : contentRevs
              }
              forgePatch={forgePatch}
              dataIsPlaceholder={dataIsPlaceholder}
              whitespaceHidden={data.whitespaceHidden === true}
              lineAnchors={lineAnchors}
              renderAnchor={renderAnchor}
              lineWidget={lineWidget}
              armHeld={armHeld}
              onRowsHeld={setRowsHeldBelow}
              forceUnified={narrowPane}
              revealLanding={controlsRef}
              scrollerRef={scrollerRef}
              rebuildsOnWhitespace={whitespaceControl}
              lineKeeper={keeper}
              onRows={rowsIn}
            />
          </>
        )}
        {/* Reads the reader's line before the SVG panes' presence edge lands. */}
        <SnapshotMark
          on={String(svgPanes)}
          read={() => lineKeeper.current?.read()}
        />
      </div>
    </Fragment>,
    notice,
  );
}

/** The body DiffContent's returns draw, in their order. */
function paneArmOf(a: {
  isPending: boolean;
  retainedOther: boolean;
  data: FileDiff | undefined;
  imageArm: boolean;
  typechange: boolean;
  whitespaceOnly: boolean;
  emptyDiff: boolean;
  headerOnly: boolean;
}): string {
  if (a.isPending) return "pending";
  if (a.retainedOther) return "retained";
  if (a.data === undefined) return "failed";
  if (a.data.isBinary) {
    if (a.imageArm) return "image";
    return a.typechange ? "typechange" : "binary";
  }
  if (a.whitespaceOnly) return "whitespace-only";
  if (a.emptyDiff) return "empty";
  return a.headerOnly ? "header-only" : "text";
}

/** The pair a PR host's image arm draws, with the record and path it was
 *  drawn for. */
interface ImageOn {
  scope: string | undefined;
  path: string;
  /** The old side's path in that pairing. */
  oldPath: string;
  revs: ImageRevs;
  source: DiffContentSource;
}

function sameImage(a: ImageOn | null, b: ImageOn): boolean {
  return (
    a !== null &&
    a.scope === b.scope &&
    a.path === b.path &&
    a.oldPath === b.oldPath &&
    a.revs.old === b.revs.old &&
    a.revs.new === b.revs.new &&
    contentSourceKey(a.source) === contentSourceKey(b.source)
  );
}

/** What a text-bearing arm paints from: the arm hold repaints it. */
interface ArmPaint {
  kind: RowsArm;
  data: FileDiff;
  /** The record the rows belong to (RenderedDiff's record scope); null: none,
   *  so no hold. */
  record: string | null;
  contentRevs: DiffContentRevs | undefined;
  forgePatch: ForgePatch | undefined;
  imageRevs: ImageRevs | undefined;
  previewRev: string | undefined;
  placeholder: boolean;
  anchorCommit: string | null | undefined;
  whitespaceNote: string | undefined;
  /** Placements only (see {@link DiffLineAnchor}), compared by value: a host
   *  re-minting an equal list moves nothing. */
  lineAnchors: DiffLineAnchor[] | undefined;
}
// Kept while an editor holds the rows, so nothing callable may be reachable
// from it (held-data.ts; `tsc -b` fails this line otherwise).
export type ArmPaintIsData = Assert<IsData<ArmPaint>>;

/** The degraded notice over held rows: failed or parked, the live read's
 *  status, beside the earlier version the editor keeps on screen. */
function heldNoticeMessage(failed: boolean): string {
  return failed
    ? "Couldn't refresh this diff — showing the earlier version while you're editing."
    : "You're offline — showing the earlier version while you're editing.";
}

/** The arms that draw rows an editor can open in. */
type RowsArm = "text" | "typechange";

/** The rows arm `data` paints, null for an arm with none. A typechange's
 *  text half takes editors only on a host that anchors it, and on such a host
 *  it is never the image arm. */
function rowsArmOf(
  data: FileDiff,
  filePath: string,
  opts: { whitespaceOnly: boolean; typechangeAnchors: boolean },
): RowsArm | null {
  if (data.isBinary)
    return opts.typechangeAnchors && typechangeHalves(data.text, filePath)
      ? "typechange"
      : null;
  if (opts.whitespaceOnly || data.text.trim() === "") return null;
  return classifyHeaderOnlyDiff(data.text) === null ? "text" : null;
}

/** The record RenderedDiff keys its rows to: the host's scope, else the
 *  revisions its content reads. */
function armRecordOf(
  forgePatch: ForgePatch | undefined,
  revs: DiffContentRevs | undefined,
): string | null {
  if (forgePatch?.scope !== undefined) return forgePatch.scope;
  return revs === undefined ? null : `${revs.oldRev}\0${revs.newRev}`;
}

function sameArmPaint(a: ArmPaint | null, b: ArmPaint | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.kind === b.kind &&
    a.data === b.data &&
    a.record === b.record &&
    a.contentRevs?.oldRev === b.contentRevs?.oldRev &&
    a.contentRevs?.newRev === b.contentRevs?.newRev &&
    (a.contentRevs === undefined) === (b.contentRevs === undefined) &&
    sameForgePatch(a.forgePatch, b.forgePatch) &&
    a.imageRevs?.old === b.imageRevs?.old &&
    a.imageRevs?.new === b.imageRevs?.new &&
    (a.imageRevs === undefined) === (b.imageRevs === undefined) &&
    a.previewRev === b.previewRev &&
    a.placeholder === b.placeholder &&
    a.anchorCommit === b.anchorCommit &&
    a.whitespaceNote === b.whitespaceNote &&
    sameAnchors(a.lineAnchors, b.lineAnchors)
  );
}

function sameForgePatch(
  a: ForgePatch | undefined,
  b: ForgePatch | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.scope === b.scope &&
    a.pairUnavailable === b.pairUnavailable &&
    (a.source === null || b.source === null
      ? a.source === b.source
      : contentSourceKey(a.source) === contentSourceKey(b.source))
  );
}

const TYPECHANGE_BAND_LABEL: Record<TypechangeHalves["binaryEnd"], string> = {
  added: "Binary file added",
  removed: "Binary file removed",
};

/** A rename or copy's two ends under its header-only message (the path row
 *  above names only the file, and shows no controls here), and the mode
 *  change when one rides along. Nothing for the other kinds. */
function HeaderOnlyDetail({ diff }: { diff: HeaderOnlyDiff }) {
  if (diff.kind !== "rename" && diff.kind !== "copy") return null;
  const mode = modeChangeMessage(diff);
  return (
    <div className="flex w-full max-w-md min-w-0 flex-col items-center gap-1 px-4 text-xs">
      {diff.oldPath !== undefined && (
        <HeaderOnlyPathRow label="From" path={diff.oldPath} />
      )}
      {diff.newPath !== undefined && (
        <HeaderOnlyPathRow label="To" path={diff.newPath} />
      )}
      {mode !== null && <p>{mode}</p>}
    </div>
  );
}

function HeaderOnlyPathRow({ label, path }: { label: string; path: string }) {
  return (
    <div className="flex max-w-full min-w-0 gap-1.5">
      <span className="shrink-0">{label}</span>
      <PathText path={path} className="font-mono" />
    </div>
  );
}
