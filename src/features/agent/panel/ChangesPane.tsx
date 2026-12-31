import { type UseQueryResult, useQueryClient } from "@tanstack/react-query";
import {
  type FocusEvent,
  type ReactNode,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { landFocus } from "@/components/confirm-swap-focus";
import {
  DetailRail,
  DetailRailFilterStatus,
  DetailRailRow,
} from "@/components/detail-rail";
import { DiffStat } from "@/components/diff-stat";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { FileRowPath, FileTreeRows } from "@/components/file-tree-rows";
import { InfoNote } from "@/components/info-note";
import { ListRowSkeletons } from "@/components/list-row-skeleton";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  FILE_FILTER_SURFACES,
  useFileListFilter,
} from "@/components/use-file-list-filter";
import {
  useFileListOrder,
  useFileListTree,
  useFoldHidden,
} from "@/components/use-file-list-tree";
import type { SessionSummary } from "@/features/agent/contract";
import { endHold, isReaderHold, useAgentStore } from "@/features/agent/store";
import { resume } from "@/features/agent/store/actions";
import type { DraftComment } from "@/features/agent/store/types";
import { useCutOff } from "@/features/agent/store/use-cut-off";
import { cutOffText, rowStatus } from "@/features/agent/words/status";
import { END_HOLD_REASON } from "@/features/agent/words/timeline";
import {
  DegradedListNotice,
  useRetryFocusRescue,
} from "@/features/conversations/ConversationListPanel";
import {
  detailNoticeMessage,
  failedSinceLastSuccess,
  resolveDetailPane,
} from "@/features/conversations/remote-section-state";
import { DiffPlaceholder } from "@/features/diff/DiffPlaceholder";
import { DiffSurface } from "@/features/diff/DiffSurfaceLazy";
import {
  FileSlots,
  keyedPaneView,
  placeholderPaneView,
  type SlotRead,
  useFileSlots,
  usePaintedView,
  useSlotRead,
} from "@/features/diff/file-slot";
import type { PaintedView } from "@/features/diff/painted-view";
import { presentError } from "@/lib/error-summary";
import { useFocusHandoff } from "@/lib/focus-handoff";
import { focusIsLost } from "@/lib/focus-lost";
import { patchLines } from "@/lib/git/diff-split";
import { FULL_OID_RE } from "@/lib/git/oid";
import {
  fileAtRevOptions,
  useObjectsPresent,
  useRangeFileDiff,
  useRangeFiles,
} from "@/lib/git/queries";
import type { ChangeKind, FileDiff, RangeFile } from "@/lib/git/types";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { useContainerWidth } from "@/lib/use-container-width";
import { useLatestRef } from "@/lib/use-latest-ref";
import { useOpenFile } from "@/lib/use-open-file";
import { cn, PLACEHOLDER_FADE } from "@/lib/utils";
import { cardsIn, landOnCard, noteStop, PANE_ATTR } from "./CommentCard";
import { CommentsMenu } from "./CommentsMenu";
import {
  addComment,
  commentId,
  draftComments,
  NO_COMMENTS,
  removeComment,
  replaceComment,
  type Side,
  versionOf,
} from "./comments";
import { type FileLookup, FileLookupDialog, FileMenu } from "./FileMenu";
import { sendToRail, useFilterChord } from "./filter-chord";
import { LinePicker, type LinePickerHandle } from "./LinePicker";
import { DIFF_BOX_ATTR, drawnRows, excerptOf, shownDiffBox } from "./lines";
import { LineNote, ListedNotes, StrayNotes } from "./NoteViews";
import {
  anchorsOf,
  isSameList,
  type NoteActions,
  notesOn,
  oldPathOf,
  rowOf,
  strayNotes,
} from "./notes";
import { ScopeBar } from "./ScopeBar";
import type { PanelTarget } from "./SidePanel";
import { StackedFiles } from "./StackedFiles";
import {
  type AutomaticScope,
  changesDir,
  effectiveScope,
  hasLiveFolder,
  heldTurn,
  latestTurn,
  NO_VIEW_TEXT,
  offeredScopes,
  pathInFolder,
  type RangeView,
  type Scope,
  type ScopeOffer,
  SHOW_SESSION,
  scopeKey,
  scopeOfTurn,
  type TurnMark,
  type View,
  viewFor,
} from "./scopes";
import {
  closeEditor,
  editComment,
  type FrozenView,
  freezeText,
  freezeView,
  giveBackEditor,
  type OpenEditor,
  openEditor,
  type PickedLines,
  panelSession,
  pickFile,
  pickScope,
  reopenEditor,
  setEditorsAside,
  takeEditorFocus,
  unaddedEditors,
  usePanelSession,
} from "./store";
import {
  commentsOff,
  pollOf,
  useFolderGone,
  useFolderStatus,
  useIsLeaving,
  useReadPace,
  useTimedRead,
  useTurnMarks,
  useUncommittedCount,
} from "./use-changes";

/** From this width the list stands beside the diff; below it, above. */
const SIDE_LIST_MIN_PX = 760;

const KIND_WORD: Record<ChangeKind, string | null> = {
  added: "new",
  untracked: "new",
  modified: null,
  deleted: "deleted",
  renamed: "renamed",
  copied: "copied",
  typechange: "type changed",
  conflicted: "conflict",
};

const emptyText = (scope: Scope, live: boolean) => {
  if (scope === "session") return "No changes yet.";
  if (scope === "uncommitted") return "Everything is committed.";
  return live && scope === "turn"
    ? "No changes yet this turn."
    : "This turn changed no files.";
};

/** Targets this page acted on: one object is one press, whatever remounts since. */
const acted = new WeakSet<PanelTarget>();

/** A press's file, waiting for the list of the scope it asked for. */
interface Wanted {
  scope: string;
  path: string;
}

/** What the panel's body keeps for this tab, since a picker holds the automatic scope. */
interface ScopeProps {
  automatic: AutomaticScope;
  /** The scope and file lines are picked in, while the picker is open. */
  picking: string | null;
  onPicking: (picking: string | null) => void;
}

// The detail-pane retention scan reads the pane's Retry rescue as the component's only
// direct `useRetryFocusRescue(` call.
function useListLeaveRescue(listShown: boolean) {
  return useRetryFocusRescue(listShown);
}

/** What the session changed: a scope, its files, and one file's diff with the comments for
 *  the next message. */
export function ChangesPane({
  sessionId,
  target,
  ...scopeProps
}: ScopeProps & {
  sessionId: string;
  target?: PanelTarget;
}) {
  const summary = useAgentStore((s) => s.summaries[sessionId]);
  const failedOpen = useAgentStore((s) => sessionId in s.openErrors);
  const turns = useTurnMarks(sessionId);
  const cutOff = useCutOff(sessionId);
  if (!summary) return null;
  const { mode } = summary.workspace;
  let message: string | null = null;
  if (mode !== "worktree" && mode !== "checkout")
    message = NO_VIEW_TEXT.readOnly;
  // What is missing from the folder would read as deleted by the agent.
  else if (cutOff) message = cutOffText(cutOff, summary);
  else if (!turns && failedOpen) message = "This session couldn't be opened.";
  if (message !== null)
    return (
      <div className="min-h-0 flex-1 px-6 text-center">
        <DiffPlaceholder message={message} />
      </div>
    );
  if (!turns)
    return (
      <div className="min-h-0 flex-1">
        <ListRowSkeletons rows={3} lines={1} name="changed files" />
      </div>
    );
  return (
    <RangePane
      summary={summary}
      turns={turns}
      target={target}
      {...scopeProps}
    />
  );
}

function ResumeButton({ summary }: { summary: SessionSummary }) {
  const { id: sessionId } = summary;
  const busy = useAgentStore((s) => s.busy[sessionId]);
  const ending = useAgentStore((s) => endHold(s, sessionId));
  // Whoever only reads in the folder is in nobody's way.
  const isFree = ending === null || isReaderHold(ending);
  const why = isFree ? undefined : END_HOLD_REASON[ending].long;
  return (
    <DisabledReasonButton
      size="xs"
      variant="outline"
      // The note's muted colour would make it look held.
      className="text-foreground"
      disabled={busy !== undefined || !isFree}
      reason={busy ? `${rowStatus(summary, { busy }).note}…` : why}
      onClick={() => void resume(sessionId)}
    >
      Resume
    </DisabledReasonButton>
  );
}

function RangePane({
  summary,
  turns,
  target,
  automatic,
  picking,
  onPicking,
}: ScopeProps & {
  summary: SessionSummary;
  turns: TurnMark[];
  target?: PanelTarget;
}) {
  const { id: sessionId, repoPath, workspace, kept, phase } = summary;
  const session = usePanelSession(sessionId);
  const { pick, files: pickedFiles, editors, frozen } = session;
  const comments =
    useAgentStore((s) => s.drafts[sessionId]?.comments) ?? NO_COMMENTS;
  const leaving = useIsLeaving(sessionId);
  const live = phase !== "idle";
  const base = pollOf(phase);
  const off = commentsOff(summary);

  // ---------------------------------------------------------- what is compared
  const [readFailed, setReadFailed] = useState(false);
  const isWorktree = workspace.mode === "worktree";
  const folderGone =
    useFolderGone(workspace.path, isWorktree && !kept && readFailed) &&
    isWorktree &&
    !kept;
  const place = { repoPath, workspace, kept, folderGone };
  const wantedScope = effectiveScope(
    { ...place, turns },
    pick,
    automatic.scope,
  );
  const held = heldTurn(wantedScope, turns, automatic);
  const folder = changesDir(place);
  const headless = viewFor(
    { ...place, turns: held.turns, head: undefined },
    held.scope,
  );
  const needsHead = headless.kind === "range" && headless.from === null;
  const atRest = !live && isWorktree && hasLiveFolder(place);
  const status = useFolderStatus(folder, {
    enabled: hasLiveFolder(place) && (needsHead || atRest) && !leaving,
    base,
  });
  const latest = latestTurn(turns);
  const uncommitted = useUncommittedCount(status, {
    atRest: atRest && !leaving,
    moment: JSON.stringify([latest?.id, latest?.outcome, latest?.checkpoint]),
  });
  const head = status.data && (status.data.branch.oid ?? null);
  // What there is to show now. An open editor keeps what was shown as it opened.
  const newest = viewFor({ ...place, turns: held.turns, head }, held.scope);
  const now = newest.kind === "range" ? newest : null;
  const pace = useReadPace(now && now.to === null ? base : false);
  const files = useRangeFiles(
    now?.dir ?? folder,
    now?.from ?? null,
    now?.to ?? null,
    { enabled: now !== null && !leaving, poll: pace.poll },
  );
  useTimedRead(files.isFetching, pace);
  // Held through the polls that follow a failure, so nothing it shows blinks.
  const failed = failedSinceLastSuccess(files);
  const statusFailed =
    newest.kind !== "waiting" && failedSinceLastSuccess(status);
  const listError = useLastError(files.error);
  const statusError = useLastError(status.error);
  const failedNow = (now !== null && failed) || statusFailed;
  if (failedNow !== readFailed) setReadFailed(failedNow);
  const own = files.data !== undefined && !files.isPlaceholderData;
  const ends = [now?.from, now?.to].filter(
    (end) => end && FULL_OID_RE.test(end),
  );
  const objects = useObjectsPresent(
    failed && now && now.to !== null && !leaving ? now.dir : null,
    ends as string[],
  );

  const view = frozen?.view ?? newest;
  const range = view.kind === "range" ? view : null;
  const dir = range?.dir ?? folder;
  const from = range?.from ?? null;
  const to = range?.to ?? null;
  const entity = `${from}..${to ?? ""}`;
  const list = frozen?.files ?? files.data;
  const stale = !frozen && files.isPlaceholderData;
  const settled = frozen !== undefined || (now !== null && own);
  const scope = frozen
    ? heldTurn(frozen.scope, turns, frozen).scope
    : held.scope;

  // ---------------------------------------------------------- the list
  // A held "This turn" is still the same scope to its picks.
  const listScope = frozen?.scope ?? wantedScope;
  const key = scopeKey(listScope);
  const choose = (path: string) => {
    pickFile(sessionId, listScope, path);
    // An empty editor that closed let the view go on to this scope.
    if (frozen && !panelSession(sessionId).frozen)
      pickFile(sessionId, wantedScope, path);
  };
  const orderedFiles = useFileListOrder(list ?? NO_FILES);
  const pickedFile = Object.hasOwn(pickedFiles, key) ? pickedFiles[key] : null;
  const surface = FILE_FILTER_SURFACES.session;
  const foldHidden = useFoldHidden("worktree", surface.scope, entity);
  const filter = useFileListFilter({
    ...surface,
    files: orderedFiles,
    settled,
    picked:
      pickedFile === null
        ? null
        : (rowOf(orderedFiles, pickedFile)?.path ?? null),
    onPick: choose,
    defaultHidden: foldHidden,
  });
  const tree = useFileListTree({
    filter,
    kind: "worktree",
    entity,
    onPick: choose,
  });
  const openPath = filter.openPath;
  // The first file is only shown until another comes before it: what is worked on is picked.
  const holdFile = () => {
    if (openPath !== null) pickFile(sessionId, wantedScope, openPath);
  };
  const deferredPath = useDeferredValue(openPath);
  const diffTarget = deferredPath
    ? keyedPaneView(dir, entity, deferredPath, deferredPath)
    : placeholderPaneView(entity);
  const diffSlots = useFileSlots(diffTarget);
  const painted = usePaintedView(diffSlots);
  const [measureRef, width] = useContainerWidth<HTMLDivElement>();
  const beside = width !== null && width >= SIDE_LIST_MIN_PX;
  const [fieldShown, setFieldShown] = useState(false);

  // ---------------------------------------------------------- focus and arms
  const focusHost = useRef<HTMLDivElement | null>(null);
  const scopeButton = useRef<HTMLButtonElement>(null);
  const filterButton = useRef<HTMLButtonElement>(null);
  const lineButton = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const picker = useRef<LinePickerHandle>(null);
  const pane = resolveDetailPane({
    pending: files.isPending && !failed,
    error: failed,
    hasData: files.data !== undefined,
    paused: files.isPaused,
    fetching: false,
  });
  const { hostRef, retryRef } = useRetryFocusRescue(pane === "error" && failed);
  const listShown = range !== null && orderedFiles.length > 0;
  const { hostRef: listHostRef, retryRef: listArmRef } =
    useListLeaveRescue(listShown);
  // Stable, or each render would take the root away from its children's effects.
  const rootRef = useCallback(
    (node: HTMLDivElement | null) => {
      hostRef(node);
      listHostRef(node);
      focusHost.current = node;
    },
    [hostRef, listHostRef],
  );
  const bodyRef = useCallback(
    (node: HTMLDivElement | null) => {
      measureRef(node);
      const leaves = listArmRef(node);
      return () => {
        measureRef(null);
        leaves();
      };
    },
    [measureRef, listArmRef],
  );
  const arm = pane === "content-degraded" ? "content" : pane;
  const viewFrame = `${arm}:${entity}`;
  const lastViewFrame = useRef(viewFrame);
  // Whether focus is in this pane, or was in what a commit just took out of it: React's
  // own events stay silent for a removal. A turn changes the view by itself, and focus on
  // the page is where the user put it.
  const hadFocus = useRef(false);
  const onFocus = () => {
    hadFocus.current = true;
  };
  const onBlur = (e: FocusEvent<HTMLElement>) => {
    if (!e.currentTarget.contains(document.activeElement))
      hadFocus.current = false;
  };
  useLayoutEffect(() => {
    if (lastViewFrame.current === viewFrame) return;
    lastViewFrame.current = viewFrame;
    if (hadFocus.current && document.activeElement === document.body)
      focusHost.current?.focus({ preventScroll: true });
  }, [viewFrame]);
  const landOnDiff = () =>
    landFocus(
      shownDiffBox(focusHost.current)?.querySelector(
        '[role="group"][tabindex]',
      ),
    ) || landFocus(focusHost.current);

  // ---------------------------------------------------------- presses from elsewhere
  const [wanted, setWanted] = useState<Wanted | null>(null);
  const [missing, setMissing] = useState<string | null>(null);
  // It has come in since.
  if (missing !== null && settled && rowOf(orderedFiles, missing))
    setMissing(null);
  const jump = useFocusHandoff<string>();
  const show = (next: Scope) => {
    setMissing(null);
    setWanted(null);
    onPicking(null);
    setEditorsAside(sessionId);
    pickScope(sessionId, next);
  };
  const openFile = (path: string) => {
    setMissing(null);
    setWanted(null);
    choose(path);
  };
  const jumpTo = (path: string, noteId: string) => {
    const row = settled ? rowOf(orderedFiles, path) : undefined;
    jump.arm(noteId);
    if (row) openFile(row.path);
    else {
      show("session");
      setWanted({ scope: "session", path });
    }
    reopenEditor(sessionId, noteId);
  };
  /** An edited comment is drawn as its editor. */
  const noteIdOf = (comment: DraftComment) =>
    editors.find((one) => one.target === comment)?.id ?? commentId(comment);
  // A target is one press: it is read once, then the picks it made stand on their own.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `target` is the press, the rest is how things are at it
  useEffect(() => {
    if (!target || acted.has(target)) return;
    acted.add(target);
    const { comment, turnId } = target;
    if (comment) {
      jumpTo(comment.path, noteIdOf(comment));
      return;
    }
    let next = wantedScope;
    if (turnId !== undefined && turns.some(({ id }) => id === turnId)) {
      next = scopeOfTurn(turns, turnId);
      show(next);
    }
    if (target.path !== undefined)
      setWanted({
        scope: scopeKey(next),
        path: pathInFolder(target.path, [workspace.path, repoPath]),
      });
  }, [target]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: decided once the wanted scope's own list is in
  useEffect(() => {
    if (!wanted || wanted.scope !== key) return;
    const known = settled || view.kind === "none";
    if (!known) return;
    setWanted(null);
    const row = settled ? rowOf(orderedFiles, wanted.path) : undefined;
    if (row) choose(row.path);
    else setMissing(wanted.path);
  }, [wanted, key, settled, view.kind]);
  // A comment's card or editor mounts with its row, some commits after the press.
  useLayoutEffect(() => {
    if (jump.pending()) return;
    jump.commit(
      () => true,
      (id, claim) => {
        if (claim && !landFocus(noteStop(focusHost.current, id))) jump.arm(id);
      },
    );
  });

  // ---------------------------------------------------------- comments
  const paintedNow = useLatestRef(painted);
  /** Each file's own text as it was last drawn from. */
  const read = useRef(new Map<string, FileDiff>());
  const openNotes = editors.filter((one) => one.open);
  /** Keeps the view as it is drawn now, and the shown file's rows with `rows`. */
  const freeze = (rows: boolean) => {
    if (!panelSession(sessionId).frozen && range && list && settled)
      freezeView(sessionId, {
        scope: listScope,
        latest: latestTurn(held.turns)?.id,
        view: range,
        files: list,
      });
    const report = paintedNow.current;
    const data = report && read.current.get(report.path);
    if (rows && data && report.cut !== "pending")
      freezeText(
        sessionId,
        report.path,
        data.text === report.patch ? data : { ...data, text: report.patch },
      );
  };
  // One that was brought back stands in what its file shows once that is drawn.
  useLayoutEffect(() => {
    if (openNotes.length === 0) return;
    const drawn = painted && rowOf(orderedFiles, painted.path);
    freeze(
      openNotes.some(
        ({ lines }) => drawn && rowOf(orderedFiles, lines.path) === drawn,
      ),
    );
  });
  const pickKey = `${key} ${openPath}`;
  const isPicking = picking === pickKey;
  // It closes with its file or scope.
  const pickIsStale = picking !== null && !isPicking;
  useLayoutEffect(() => {
    if (pickIsStale) onPicking(null);
  }, [pickIsStale, onPicking]);

  const startEditor = (
    side: Side,
    first: number,
    last: number,
    via: OpenEditor["via"],
  ) => {
    const report = paintedNow.current;
    if (!report || off !== null) return;
    const [line, endLine] = [Math.min(first, last), Math.max(first, last)];
    const rows = drawnRows(shownDiffBox(focusHost.current));
    const lines: PickedLines = {
      path: report.path,
      side,
      line,
      ...(endLine > line && { endLine }),
      excerpt: excerptOf(rows, side, line, endLine),
      version: versionOf(report.patch, side),
    };
    freeze(true);
    const id = openEditor(sessionId, lines, via);
    // One that is on screen already mounts no more, so it can't take the focus itself.
    if (landFocus(noteStop(focusHost.current, id))) takeEditorFocus(id);
  };
  /** `comment` = what is left of it, when the draft has that. */
  const endEditor = ({ id, via }: OpenEditor, comment: DraftComment | null) => {
    closeEditor(sessionId, id);
    // The view goes on from here, and the file stays open in it.
    holdFile();
    if (via === "keys" && picker.current) picker.current.focus();
    else if (comment && draftComments(sessionId).includes(comment))
      landOnCard(commentId(comment));
    else landOnDiff();
  };
  const saveEditor = (editor: OpenEditor) => {
    const { target: edited, lines } = editor;
    const text = editor.text.trim();
    if (edited?.text.trim() === text) return endEditor(editor, edited);
    const next: DraftComment = { ...(edited ?? lines), text };
    if (!edited || !replaceComment(sessionId, edited, next))
      addComment(sessionId, next);
    endEditor(editor, next);
  };
  const remove = (comment: DraftComment, card?: HTMLElement | null) => {
    if (card !== undefined) {
      const cards = cardsIn(focusHost.current);
      const next = card && cards[cards.indexOf(card) + 1];
      if (!landFocus(next?.querySelector("button"))) landOnDiff();
    }
    const at = removeComment(sessionId, comment);
    if (at === -1) return;
    toastRemoved(() => {
      if (!draftComments(sessionId).includes(comment))
        addComment(sessionId, comment, at);
    });
  };
  const forget = (editor: OpenEditor) => {
    closeEditor(sessionId, editor.id);
    holdFile();
    toastRemoved(() => giveBackEditor(sessionId, editor));
  };
  const noteActions: NoteActions = {
    sessionId,
    off,
    onEdit: (comment) => editComment(sessionId, comment),
    onRemove: remove,
    onSave: saveEditor,
    onDrop: (editor) => endEditor(editor, editor.target),
  };

  const linesHeld = off ?? heldLines(painted, openPath);
  const unadded = unaddedEditors(editors, comments);
  const canPickLines = listShown && openPath !== null;
  const togglePicker = () => {
    holdFile();
    onPicking(isPicking ? null : pickKey);
  };

  useHotkeyAction("agent-scope-turn", () => show("turn"));
  useHotkeyAction("agent-scope-session", () => show("session"));
  const beforeUncommitted = useRef<Scope>(automatic.scope);
  useHotkeyAction(
    "agent-toggle-uncommitted",
    () => {
      if (scope === "uncommitted") {
        show(beforeUncommitted.current);
        return;
      }
      beforeUncommitted.current = scope;
      show("uncommitted");
    },
    offeredScopes(place).includes("uncommitted"),
  );
  useHotkeyAction(
    "agent-comment-lines",
    togglePicker,
    canPickLines && linesHeld === null,
  );
  const openInEditor = useOpenFile();
  const canOpen = hasLiveFolder(place);
  const openRow = openPath === null ? undefined : rowOf(orderedFiles, openPath);
  useHotkeyAction(
    "agent-open-changed-file",
    () => openRow && range && openInEditor(range.dir, openRow.path),
    canOpen && listShown && !!openRow && openRow.kind !== "deleted",
  );

  const [lookup, setLookup] = useState<FileLookup | null>(null);
  const lookupClosed = useFocusHandoff<true>();
  // The dialog gives focus back to its row, which can be gone by now.
  useLayoutEffect(() => {
    if (lookup !== null) return;
    lookupClosed.commit(
      () => true,
      () => {
        if (focusIsLost()) landFocus(focusHost.current);
      },
    );
  }, [lookup, lookupClosed]);

  const isFieldShown = fieldShown || filter.rail.text !== "";
  const showField = () => {
    if (isFieldShown) field.current?.focus();
    else setFieldShown(true);
  };
  const onFilterChord = useFilterChord(
    listShown
      ? (e) => {
          if (beside) sendToRail(focusHost.current, e);
          else showField();
        }
      : null,
  );

  // ---------------------------------------------------------- drawing
  const scopeBar = (
    <ScopeBar
      scope={scope}
      place={place}
      turns={turns}
      onPick={show}
      scopeRef={scopeButton}
      live={live && !frozen && range !== null && to === null}
      comments={
        comments.length + unadded.length > 0 ? (
          <CommentsMenu
            comments={comments}
            editors={editors}
            unadded={unadded}
            inView={(path) =>
              settled ? rowOf(orderedFiles, path) !== undefined : null
            }
            onJump={jumpTo}
            onRemove={remove}
            onForget={forget}
          />
        ) : null
      }
      filter={
        listShown && !beside
          ? {
              shown: isFieldShown,
              active: filter.rail.active,
              onToggle: () => {
                if (fieldShown && filter.rail.text === "") setFieldShown(false);
                else showField();
              },
              ref: filterButton,
            }
          : undefined
      }
      lines={
        canPickLines
          ? {
              held: linesHeld,
              pressed: isPicking,
              ref: lineButton,
              onPress: togglePicker,
            }
          : undefined
      }
      files={listShown ? orderedFiles : undefined}
      stale={stale}
    />
  );
  // The button that showed the field is where focus is; the field takes it.
  const fieldWasShown = useRef(fieldShown);
  useLayoutEffect(() => {
    if (fieldWasShown.current === fieldShown) return;
    fieldWasShown.current = fieldShown;
    if (fieldShown) field.current?.focus();
  }, [fieldShown]);

  const missingText =
    missing === null ? null : `${missing} isn't changed in this view.`;
  const stripShown = uncommitted > 0 && !leaving && to !== null;
  const stripText =
    uncommitted === 1
      ? "1 file has uncommitted edits."
      : `${uncommitted} files have uncommitted edits.`;
  const blank = (!frozen && pane === "error") || range === null;
  const shell = (content: ReactNode) => (
    <div
      ref={rootRef}
      {...{ [PANE_ATTR]: "" }}
      role="group"
      aria-label="Changes"
      tabIndex={-1}
      onFocus={onFocus}
      onBlur={onBlur}
      onKeyDown={onFilterChord}
      className="flex min-h-0 flex-1 flex-col outline-none"
    >
      {lookup ? (
        <FileLookupDialog
          lookup={lookup}
          onClose={() => {
            lookupClosed.arm(true);
            setLookup(null);
          }}
        />
      ) : null}
      <DetailRailFilterStatus filter={filter.rail} blank={blank} />
      <span role="status" className="sr-only">
        {missingText}
      </span>
      <span role="status" className="sr-only">
        {stripShown ? stripText : null}
      </span>
      {scopeBar}
      {missingText === null ? null : (
        <p
          aria-hidden
          className="shrink-0 border-b px-3 py-1 text-[11px] wrap-anywhere text-muted-foreground"
        >
          {missingText}
        </p>
      )}
      {frozen ? (
        <NewerChanges
          frozen={frozen}
          newest={newest}
          files={own ? files.data : undefined}
          turnId={latest?.id}
          path={leaving ? null : openPath}
          onShow={() => {
            holdFile();
            setEditorsAside(sessionId);
            scopeButton.current?.focus();
          }}
        />
      ) : null}
      {folderGone ? (
        <InfoNote
          className="shrink-0"
          action={<ResumeButton summary={summary} />}
        >
          This session's folder is gone. Resume rebuilds it from its branch.
        </InfoNote>
      ) : null}
      {stripShown ? (
        <InfoNote
          className="shrink-0"
          action={
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => {
                show("uncommitted");
                scopeButton.current?.focus();
              }}
            >
              Show uncommitted edits
            </Button>
          }
        >
          {stripText}
        </InfoNote>
      ) : null}
      {scope === "uncommitted" && workspace.mode === "checkout" ? (
        <p className="shrink-0 border-b px-3 py-1 text-[11px] text-muted-foreground">
          Everything uncommitted in this folder, your own edits included.
        </p>
      ) : null}
      {settled || view.kind === "none" ? (
        <StrayNotes
          notes={strayNotes(orderedFiles, editors)}
          actions={noteActions}
        />
      ) : null}
      {content}
    </div>
  );
  const offer = (one: ScopeOffer) => (
    <Button
      type="button"
      size="sm"
      variant="outline"
      onClick={() => {
        show(one.scope);
        scopeButton.current?.focus();
      }}
    >
      {one.label}
    </Button>
  );
  const sentence = (message: string, action?: ReactNode) => (
    <div className="min-h-0 flex-1 px-6 text-center">
      <DiffPlaceholder message={message} action={action} />
    </div>
  );

  if (view.kind === "none")
    return shell(
      sentence(
        NO_VIEW_TEXT[view.why],
        view.offer ? offer(view.offer) : undefined,
      ),
    );
  if (from === null && statusFailed)
    return shell(
      sentence(
        "Couldn't read the changes.",
        <ReadFailure
          error={statusError}
          onRetry={() => void status.refetch()}
        />,
      ),
    );
  // A placeholder list is another range's, so an empty one says nothing about this one.
  if (
    view.kind === "waiting" ||
    (!frozen && pane === "skeleton") ||
    (!frozen && pane === "offline") ||
    (stale && list?.length === 0)
  ) {
    return shell(
      <>
        <ListRowSkeletons rows={3} lines={1} name="changed files" />
        <div aria-busy className="min-h-0 flex-1" />
      </>,
    );
  }
  if ((!frozen && pane === "error") || !list) {
    if (objects.data === false && scope !== "session")
      return shell(
        sentence("This turn's own commit is gone.", offer(SHOW_SESSION)),
      );
    return shell(
      sentence(
        "Couldn't read the changes.",
        failed ? (
          <div className="flex flex-col items-center gap-2">
            <p className="max-w-md px-3 text-center text-xs wrap-anywhere">
              {presentError(listError).summary}
            </p>
            <Button
              ref={retryRef}
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void files.refetch()}
            >
              Retry
            </Button>
          </div>
        ) : undefined,
      ),
    );
  }
  const notice = (
    <DegradedListNotice
      noun="this file list"
      degraded={pane === "content-degraded"}
      message={detailNoticeMessage({
        noun: "file list",
        isError: failed,
        stale: files.isPlaceholderData,
      })}
      onRetry={failed ? () => void files.refetch() : undefined}
      className="shrink-0 border-b py-1"
    />
  );
  if (list.length === 0) {
    return shell(
      <>
        {notice}
        <div className="min-h-0 flex-1 px-6 text-center">
          <DiffPlaceholder
            message={emptyText(scope, live)}
            action={live && scope === "turn" ? offer(SHOW_SESSION) : undefined}
          />
        </div>
      </>,
    );
  }

  /** Where a file's text is read, an editor's file only to see what is newer. */
  const sourceOf = (path: string) => {
    const isHeld = frozen && Object.hasOwn(frozen.texts, path);
    // A folder that is gone answers nothing.
    if (frozen && !isHeld && dir === folder)
      return { source: frozen.view, enabled: true };
    const isListed = files.data?.some((file) => file.path === path) ?? false;
    return { source: now ?? view, enabled: own && now !== null && isListed };
  };
  const diffDim = !diffSlots.holding && (stale || diffSlots.read.placeholder);
  const rows = (
    <FileMenu
      view={view}
      files={orderedFiles}
      canOpen={canOpen}
      onKeyDown={tree.onKeyDown}
      onLookUp={setLookup}
    >
      <FileTreeRows
        tree={tree}
        renderFile={(file, slot) => {
          const open = openPath === file.path;
          const word = KIND_WORD[file.kind];
          return (
            <button
              type="button"
              data-path={file.path}
              aria-current={open || undefined}
              className={cn(
                "flex h-6.5 w-full items-center gap-2 px-3 text-left text-[11px] outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
                open
                  ? "bg-accent text-accent-foreground forced-colors:outline-2 forced-colors:-outline-offset-2 forced-colors:outline-solid"
                  : "hover:bg-muted/60",
              )}
              style={slot.style}
              onClick={() => openFile(file.path)}
            >
              <FileRowPath
                path={file.path}
                tree={slot.tree}
                className="flex-1 font-mono"
              />
              {word === null ? null : (
                <span
                  className={cn("shrink-0", !open && "text-muted-foreground")}
                >
                  {word}
                </span>
              )}
              <DiffStat
                added={file.added}
                deleted={file.deleted}
                isBinary={file.isBinary}
                binaryKind={file.binaryKind}
                // Its colors fall below 4.5:1 on the accent; the signs carry the meaning.
                className={cn(open && "text-inherit [&>span]:text-inherit")}
              />
            </button>
          );
        }}
      />
    </FileMenu>
  );
  return shell(
    <div
      key="list"
      ref={bodyRef}
      className="flex min-h-0 flex-1 flex-col"
      aria-busy={stale}
    >
      {notice}
      <DetailRailRow>
        <div
          className={cn(
            "relative flex min-h-0 min-w-0 flex-1",
            !beside && "flex-col overflow-y-auto",
          )}
        >
          {beside ? (
            <DetailRail
              key="rail"
              ariaLabel="Changed files"
              className={cn(PLACEHOLDER_FADE, stale && "opacity-80")}
              filter={tree.rail}
            >
              <ScrollArea className="min-h-0 flex-1 overflow-hidden">
                {rows}
              </ScrollArea>
            </DetailRail>
          ) : (
            <StackedFiles
              key="stack"
              filter={tree.rail}
              fieldRef={field}
              fieldShown={fieldShown}
              onHideField={() => {
                setFieldShown(false);
                filterButton.current?.focus();
              }}
              fallback={() => scopeButton.current}
              stale={stale}
            >
              {rows}
            </StackedFiles>
          )}
          <main
            key="diff"
            aria-busy={diffDim || diffSlots.holding || diffSlots.read.loading}
            className="flex min-h-40 min-w-0 flex-1 flex-col"
          >
            <ListedNotes
              path={openPath}
              oldPath={
                openPath === null
                  ? undefined
                  : oldPathOf(orderedFiles, openPath)
              }
              comments={comments}
              editors={editors}
              painted={painted}
              actions={noteActions}
            />
            <div
              className={cn(
                "min-h-40 flex-1",
                PLACEHOLDER_FADE,
                diffDim && "opacity-80",
              )}
            >
              <FileSlots slots={diffSlots} target={diffTarget}>
                {(slot) => {
                  if (slot.kind === "file") {
                    const { source, enabled } = sourceOf(slot.file);
                    return (
                      <RangeFileSlot
                        view={dir === folder ? view : source}
                        source={source}
                        frozen={frozen && heldText(frozen, slot.file)}
                        path={slot.file}
                        oldPath={oldPathOf(list, slot.file)}
                        onRead={(diff) => {
                          if (diff) read.current.set(slot.file, diff);
                          else read.current.delete(slot.file);
                        }}
                        file={list.find(({ path }) => path === slot.file)}
                        enabled={enabled && !leaving}
                        base={base}
                        listFailed={failed}
                        comments={comments}
                        editors={editors}
                        actions={noteActions}
                        onLines={(side, first, last) =>
                          startEditor(side, first, last, "mouse")
                        }
                        reportRead={diffSlots.reportRead}
                      />
                    );
                  }
                  return openPath === null ? (
                    <DiffPlaceholder message="Select a file to see its changes" />
                  ) : null;
                }}
              </FileSlots>
            </div>
            {isPicking && (linesHeld === null || linesHeld === LOADING) ? (
              <LinePicker
                key={picking}
                ref={picker}
                root={() => focusHost.current}
                onPick={(side, first, last) =>
                  startEditor(side, first, last, "keys")
                }
                onLeave={() => {
                  onPicking(null);
                  lineButton.current?.focus();
                }}
              />
            ) : null}
          </main>
        </div>
      </DetailRailRow>
    </div>,
  );
}

const NO_FILES: RangeFile[] = [];

const toastRemoved = (onUndo: () => void) =>
  toast("Comment removed", { action: { label: "Undo", onClick: onUndo } });

/** A read's error while it reads again, when the query itself no longer names it. */
function useLastError(error: unknown): unknown {
  const [last, setLast] = useState(error);
  if (error !== null && error !== last) setLast(error);
  return error ?? last;
}

function ReadFailure({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry: () => void;
}) {
  return (
    <div className="flex flex-col items-center gap-2">
      <p className="max-w-md px-3 text-center text-xs wrap-anywhere">
        {presentError(error).summary}
      </p>
      <Button type="button" variant="outline" size="sm" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

/** It passes by itself, so an open picker waits for it. */
const LOADING = "The diff is still loading.";

/** Why no line of the open file can be picked now. */
function heldLines(
  painted: PaintedView | null,
  openPath: string | null,
): string | null {
  if (!painted || painted.path !== openPath || painted.cut === "pending")
    return LOADING;
  if (painted.cut === "mega-line") return "Show the diff first.";
  if (painted.cut === "preview") return "Show it as Raw first.";
  const lines = patchLines(painted.patch);
  return lines.old.size + lines.new.size === 0
    ? "This file has no lines to comment on."
    : null;
}

/** The library's own widget only reports which lines were picked: it holds one editor and
 *  drops it with the file. */
function ReportLines({
  onReport,
  onClose,
}: {
  onReport: () => void;
  onClose: () => void;
}) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per press
  useLayoutEffect(() => {
    onReport();
    onClose();
  }, []);
  return null;
}

/** False for a file that was only renamed: its diff then names no text, and the list's
 *  counts tell whether it changed. */
const hasText = (patch: string) => /^(?:index |@@ )/m.test(patch);

/** The text a frozen view holds of `path`. Own entries only: a file named
 *  "constructor" must not read an inherited member. */
const heldText = ({ texts }: FrozenView, path: string) =>
  Object.hasOwn(texts, path) ? texts[path] : undefined;

/** Says that the frozen view is behind, and lets it go on. */
function NewerChanges({
  frozen,
  newest,
  files,
  turnId,
  path,
  onShow,
}: {
  frozen: FrozenView;
  newest: View;
  /** The newest view's own list; undefined until it is read. */
  files: RangeFile[] | undefined;
  /** The latest turn. */
  turnId: string | undefined;
  /** The open file. */
  path: string | null;
  onShow: () => void;
}) {
  const text = path === null ? undefined : heldText(frozen, path);
  const { dir, from, to } = newest.kind === "range" ? newest : frozen.view;
  const isListed = files?.some((file) => file.path === path) ?? false;
  // The slot's own read polls; this one only looks at its answer.
  const diff = useRangeFileDiff(dir, from, to, path ?? "", {
    enabled: text !== undefined && isListed,
    poll: false,
  });
  const newer = diff.isPlaceholderData ? undefined : diff.data;
  // A turn that only just started has nothing to show yet.
  const isBlank = files?.length === 0 && turnId !== frozen.latest;
  const isBehind =
    newest.kind === "none" ||
    (files !== undefined && !isBlank && !isSameList(frozen.files, files)) ||
    (text !== undefined &&
      newer !== undefined &&
      hasText(newer.text) &&
      versionOf(newer.text, "new") !== versionOf(text.text, "new"));
  const words = "Newer changes are waiting for your comment.";
  return (
    <>
      <span role="status" className="sr-only">
        {isBehind ? words : null}
      </span>
      {isBehind ? (
        <InfoNote
          className="shrink-0"
          action={
            <Button type="button" size="xs" variant="outline" onClick={onShow}>
              Show newer changes
            </Button>
          }
        >
          {words}
        </InfoNote>
      ) : null}
    </>
  );
}

/** Whole files are drawn around frozen rows only while they are the ones the rows are
 *  from. */
const GUARDED = { source: "local" } as const;

/** One file's diff in the pane's slot, on its own read. */
function RangeFileSlot({
  view: { dir, from, to },
  source,
  frozen,
  path,
  oldPath,
  onRead,
  file,
  enabled,
  base,
  listFailed,
  comments,
  editors,
  actions,
  onLines,
  reportRead,
}: {
  /** What the drawn text compares. */
  view: RangeView;
  /** What is read. */
  source: RangeView;
  /** The text an open editor stands in. */
  frozen?: FileDiff;
  path: string;
  /** The name a renamed file had. */
  oldPath?: string;
  /** What is drawn; undefined while that is another range's. */
  onRead: (diff: FileDiff | undefined) => void;
  /** Its row; undefined once the list dropped it under a held slot. */
  file: RangeFile | undefined;
  enabled: boolean;
  base: number;
  listFailed: boolean;
  comments: readonly DraftComment[];
  editors: readonly OpenEditor[];
  actions: NoteActions;
  onLines: (side: Side, first: number, last: number) => void;
  reportRead: (read: SlotRead) => void;
}) {
  const pace = useReadPace(source.to === null ? base : false);
  const newest = useRangeFileDiff(source.dir, source.from, source.to, path, {
    enabled: enabled && file !== undefined,
    poll: pace.poll,
  });
  useTimedRead(newest.isFetching, pace);
  const { refetch } = newest;
  const diff = frozen
    ? ({
        data: frozen,
        isPending: false,
        isError: false,
        isPaused: false,
        isFetching: false,
        isPlaceholderData: false,
        refetch,
      } as UseQueryResult<FileDiff>)
    : newest;
  useSlotRead(reportRead, diff);
  // Its poll stops on an error, and the list's doesn't.
  const listHadFailed = useRef(listFailed);
  useEffect(() => {
    const recovered = listHadFailed.current && !listFailed;
    listHadFailed.current = listFailed;
    if (recovered) void refetch();
  }, [listFailed, refetch]);

  const text = diff.data?.text;
  const own = diff.isPlaceholderData ? undefined : diff.data;
  useLayoutEffect(() => onRead(own));
  // The lines around the hunks come from the whole file, which nothing else reads again.
  const queryClient = useQueryClient();
  const version = own && to === null ? versionOf(own.text, "new") : undefined;
  const drawnVersion = useRef(version);
  useEffect(() => {
    const before = drawnVersion.current;
    drawnVersion.current = version ?? before;
    if (before === undefined || version === undefined || before === version)
      return;
    const { queryKey } = fileAtRevOptions(dir, null, path);
    void queryClient.invalidateQueries({ queryKey });
  }, [version, dir, path, queryClient]);
  const notes = notesOn(path, comments, editors, oldPath);

  const isNew =
    file?.kind === "added" || file?.kind === "untracked" || from === "";
  return (
    <div {...{ [DIFF_BOX_ATTR]: path }} className="h-full">
      <DiffSurface
        filePath={path}
        diff={diff}
        repoPath={dir}
        contentRevs={{
          oldRev: isNew ? undefined : (from ?? undefined),
          newRev: file?.kind === "deleted" ? undefined : to,
        }}
        imageRevs={{ old: from || "HEAD", new: to }}
        forgePatch={frozen && GUARDED}
        lineAnchors={text === undefined ? [] : anchorsOf(notes, text)}
        renderAnchor={({ items }) => {
          const shown = notes.filter(({ id }) => items.includes(id));
          return shown.length === 0 ? null : (
            <div className="space-y-1.5 font-mono">
              {shown.map((note) => (
                <LineNote key={note.id} note={note} actions={actions} />
              ))}
            </div>
          );
        }}
        lineWidget={{
          enabled: actions.off === null,
          render: ({ side, line, fromLine, onClose }) => (
            <ReportLines
              onReport={() => onLines(side, fromLine ?? line, line)}
              onClose={onClose}
            />
          ),
        }}
        revealInScrollHost
      />
    </div>
  );
}
