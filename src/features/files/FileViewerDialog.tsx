import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { LazyPanelFallback } from "@/components/lazy-panel-fallback";
import { PathText } from "@/components/path-text";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DegradedListNotice,
  useRetryFocusRescue,
} from "@/features/conversations/ConversationListPanel";
import {
  detailNoticeMessage,
  failedSinceLastSuccess,
  resolveDetailPane,
} from "@/features/conversations/remote-section-state";
import { closeDialogFindOnEscape } from "@/features/find/dialog-find-escape";
import { clipTitleFromText } from "@/lib/clip-title";
import { presentError } from "@/lib/error-summary";
import { useCommitParents } from "@/lib/git/queries";
import { isAppError } from "@/lib/tauri/invoke";
import { useViewedFile } from "./use-viewed-file";
import { childOfParentRev, spoken, versionLabel } from "./version-label";
import type { FileVersion } from "./view-offer";
import type { ViewedFile } from "./viewed-file";

// The diff library and its grammars come with it, so they stay off the start-up chunk.
const FileContents = lazy(() =>
  import("./FileContents").then((m) => ({ default: m.FileContents })),
);

/** An answer that a file deleted later leaves on screen. */
type KeepableFile = Extract<
  ViewedFile,
  { kind: "text" | "lfsPointer" | "image" }
>;

function isKeepable(file: ViewedFile): file is KeepableFile {
  return (
    file.kind === "text" || file.kind === "lfsPointer" || file.kind === "image"
  );
}

const OFFLINE = {
  title: "You're offline",
  detail: "This version is read online. It loads once you're back online.",
};

const UNREADABLE = "Couldn't read this file";
const READING_AGAIN = "Reading the file again…";

/** What the status line says of a pane without a file; null where the contents speak. */
function armWords(
  arm: ReturnType<typeof resolveDetailPane>,
  error: unknown,
  retrying: boolean,
): string | null {
  switch (arm) {
    case "skeleton":
      return "";
    case "offline":
      return spoken(OFFLINE.title, OFFLINE.detail);
    case "error":
      return retrying
        ? READING_AGAIN
        : spoken(UNREADABLE, presentError(error).summary);
    default:
      return null;
  }
}

/** A read's error while it reads again, when the query itself no longer names it. */
function useLastError(error: unknown): unknown {
  const [last, setLast] = useState(error);
  if (error !== null && error !== last) setLast(error);
  return error ?? last;
}

/** What stands in the body's middle when there is no file to draw. */
export function CenteredMessage({
  title,
  detail,
  children,
}: {
  title: ReactNode;
  detail?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center-safe gap-2 overflow-auto p-4 text-center">
      <p>{title}</p>
      {detail ? (
        <p className="max-w-md text-muted-foreground">{detail}</p>
      ) : null}
      {children ? (
        <div className="flex flex-wrap justify-center gap-1.5 pt-1">
          {children}
        </div>
      ) : null}
    </div>
  );
}

/** One whole file, read-only: `path` at `version`, whose name the title always carries. Render it
 *  only while a file is being viewed, so that every open starts fresh. */
export function FileViewerDialog({
  repoPath,
  path,
  version,
  hasHistory = true,
  open,
  onOpenChange,
}: {
  repoPath: string;
  path: string;
  version: FileVersion;
  /** False for a file git has no history of: Blame and File history are left out. Default true. */
  hasHistory?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): ReactNode {
  const { rev, olderRev, source } = version;
  const view = useViewedFile({ repoPath, path, rev, olderRev, source }, open);
  const current = view.data;
  const name = path.split("/").pop() || path;

  // The last of the working file that was read, kept for when the file is deleted. It counts for
  // the target it was read for alone. An answer from the cache doesn't count, since the file can
  // have gone before this opening, and it is still only that after a read that failed. Anything else
  // read of the working file since, a binary file say, is what was last there, so nothing is kept.
  const target = JSON.stringify([repoPath, path, rev, olderRev, source]);
  const [kept, setKept] = useState<{
    target: string;
    file: KeepableFile;
  } | null>(null);
  if (
    rev === null &&
    view.isFetchedAfterMount &&
    !view.isError &&
    current &&
    current.kind !== "absent" &&
    !current.shown.older
  ) {
    if (!isKeepable(current)) {
      if (kept !== null) setKept(null);
    } else if (kept?.file !== current || kept.target !== target)
      setKept({ target, file: current });
  }
  const older =
    current && current.kind !== "absent" && current.shown.older
      ? current.shown.rev
      : null;
  const missing = current?.kind === "absent" || older !== null;
  const gone =
    rev === null && missing && kept?.target === target ? kept.file : null;

  // The older version is asked for as the parent of a commit, and named by its own id once known.
  const parents = useCommitParents(
    repoPath,
    older === null ? null : childOfParentRev(older),
  );
  const olderId = parents.data?.[0]?.hash ?? older;
  const shownRev = (() => {
    switch (true) {
      case gone !== null || !current || current.kind === "absent":
        return rev;
      case older !== null:
        return olderId;
      default:
        return current.shown.rev;
    }
  })();
  const label = versionLabel(shownRev);

  // The read polls: a failure holds through each refetch, and only a first read draws the wait.
  const failed = failedSinceLastSuccess(view);
  const lastError = useLastError(view.error);
  const pane = resolveDetailPane({
    pending: view.isPending && !failed,
    error: failed,
    hasData: view.data !== undefined,
    paused: view.isPaused,
    fetching: false,
  });
  // A refusal answers the same however often it is asked.
  const refused = isAppError(lastError) && lastError.kind === "invalidArgument";
  const { hostRef, retryRef } = useRetryFocusRescue(
    pane === "error" && failed && !refused,
  );
  const popupRef = useRef<HTMLDivElement | null>(null);
  const focusHost = useRef<HTMLDivElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  // Stable: a new callback would empty the ref in the commit that mounts the rows, whose own effect
  // asks it whether focus is here.
  const attachHost = useCallback(
    (node: HTMLDivElement | null) => {
      hostRef(node);
      focusHost.current = node;
    },
    [hostRef],
  );
  // An arm that takes the focused control with it would drop focus to the page. Change-only, so a
  // mount never takes focus.
  const arm = pane === "content-degraded" ? "content" : pane;
  const viewFrame = `${arm}:${target}`;
  const lastViewFrame = useRef(viewFrame);
  useLayoutEffect(() => {
    if (lastViewFrame.current === viewFrame) return;
    lastViewFrame.current = viewFrame;
    if (document.activeElement === document.body)
      focusHost.current?.focus({ preventScroll: true });
  }, [viewFrame]);

  // When the notice's Retry goes, after a refresh that worked or with the connection, the notice
  // keeps the focus on itself, where no key scrolls. Its effect runs first, being a child's.
  const notice = useRef<HTMLDivElement | null>(null);
  const hadFailed = useRef(failed);
  useLayoutEffect(() => {
    const had = hadFailed.current;
    hadFailed.current = failed;
    if (had && !failed && notice.current?.contains(document.activeElement))
      (scrollerRef.current ?? focusHost.current)?.focus({
        preventScroll: true,
      });
  }, [failed]);

  /** The target a press of Retry is reading again. */
  const [retried, setRetried] = useState<string | null>(null);
  const retry = () => {
    setRetried(target);
    void view.refetch().then(() => setRetried(null));
  };
  const retrying = retried === target;

  /** What the status line says; `seq` makes it speak the same words again. */
  const [said, setSaid] = useState({ text: "", seq: 0 });
  const say = useCallback(
    (text: string) => setSaid(({ seq }) => ({ text, seq: seq + 1 })),
    [],
  );
  const words = armWords(pane, lastError, retrying);
  // Once each: a hidden tab's effects run again when it is shown.
  const told = useRef<string | null>(null);
  useEffect(() => {
    if (told.current === words) return;
    told.current = words;
    if (words !== null) say(words);
  }, [words, say]);

  const shell = (content: ReactNode) => (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* ph-no-capture: file name, path and full contents, a picture's too. */}
      <DialogContent
        ref={popupRef}
        className="ph-no-capture flex h-[80vh] flex-col sm:max-w-[min(72rem,calc(100%-2rem))]"
        initialFocus={() => scrollerRef.current ?? focusHost.current}
        onKeyDown={closeDialogFindOnEscape}
      >
        <DialogHeader>
          <DialogTitle className="flex min-w-0 pr-8">
            <span className="min-w-0 truncate" onMouseEnter={clipTitleFromText}>
              <bdi>{name}</bdi>
            </span>
            <span
              className="max-w-1/2 shrink-0 truncate whitespace-pre"
              onMouseEnter={clipTitleFromText}
            >
              {` @ ${label}`}
            </span>
          </DialogTitle>
          <DialogDescription>
            <PathText path={path} className="font-mono" />
          </DialogDescription>
        </DialogHeader>
        <div
          ref={attachHost}
          tabIndex={-1}
          className="flex min-h-0 flex-1 flex-col border outline-none"
        >
          <p role="status" className="sr-only">
            <span key={said.seq}>{said.text}</span>
          </p>
          <div ref={notice} className="contents">
            <DegradedListNotice
              noun="this file"
              degraded={pane === "content-degraded"}
              message={detailNoticeMessage({
                noun: "file",
                isError: failed,
                stale: false,
              })}
              onRetry={failed ? () => void view.refetch() : undefined}
              className="shrink-0 border-b px-3 py-1.5"
            />
          </div>
          {content}
        </div>
      </DialogContent>
    </Dialog>
  );

  if (pane === "skeleton") return shell(<LazyPanelFallback name={name} />);
  if (pane === "offline")
    return shell(
      <CenteredMessage title={OFFLINE.title} detail={OFFLINE.detail} />,
    );
  if (pane === "error" || current === undefined) {
    return shell(
      <CenteredMessage
        title={UNREADABLE}
        detail={retrying ? READING_AGAIN : presentError(lastError).summary}
      >
        {refused ? null : (
          <Button
            ref={retryRef}
            type="button"
            variant="outline"
            size="sm"
            onClick={retry}
          >
            Retry
          </Button>
        )}
      </CenteredMessage>,
    );
  }
  return shell(
    <Suspense fallback={<LazyPanelFallback name={name} />}>
      <FileContents
        key={target}
        repoPath={repoPath}
        path={path}
        name={name}
        version={version}
        view={gone ?? current}
        current={current}
        gone={gone !== null}
        label={label}
        olderId={olderId}
        hasHistory={hasHistory}
        open={open}
        onOpenChange={onOpenChange}
        popupRef={popupRef}
        hostRef={focusHost}
        scrollerRef={scrollerRef}
        onSay={say}
      />
    </Suspense>,
  );
}
