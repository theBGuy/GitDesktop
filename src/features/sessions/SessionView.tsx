import { Popover } from "@base-ui/react/popover";
import {
  CubeIcon,
  SparkleIcon,
  TerminalWindowIcon,
  TreeStructureIcon,
  UsersThreeIcon,
} from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { InfoNote } from "@/components/info-note";
import { usePanelPortalContainer } from "@/components/panel-portal";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { BranchDiffView } from "@/features/compare/BranchDiffView";
import { useRetryFocusRescue } from "@/features/conversations/ConversationListPanel";
import { failedSinceLastSuccess } from "@/features/conversations/remote-section-state";
import { DiffPlaceholder } from "@/features/diff/DiffPlaceholder";
import { PlanView } from "@/features/plan/PlanView";
import { usePlanStore } from "@/features/plan/store";
import { statusReadFailed } from "@/features/repository/StatusReadError";
import { ResearchView } from "@/features/research/ResearchView";
import { useResearchStore } from "@/features/research/store";
import { TerminalDock } from "@/features/terminal/TerminalDock";
import { formatUsd } from "@/lib/ai/cost";
import { openContainerShell } from "@/lib/ai/sandbox";
import { gitStatus } from "@/lib/git/api";
import { branchAheadCountOptions, repoKeys } from "@/lib/git/queries";
import { commitRev } from "@/lib/git/ref-name";
import type { RepoStatus } from "@/lib/git/types";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { usePrAuditByBranch } from "@/lib/pulls/audit";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import {
  ARIA_DISABLED_CLASS,
  heldButtonRender,
} from "@/lib/use-disabled-reason";
import { cn } from "@/lib/utils";
import { DOCKED_CONTENT_MIN_PX } from "./AgentPickers";
import { ContainerLaunchPanel } from "./ContainerLaunchPanel";
import { PrAuditChip } from "./PrAuditChip";
import { SessionActivation } from "./SessionActivation";
import { SessionConversation, TRANSCRIPT_MIN_PX } from "./SessionConversation";
import { SessionOpenMenu } from "./SessionOpenMenu";
import { StatusIndicator } from "./status";
import { type AgentSession, sessionHasWork, useSessionsStore } from "./store";
import { useSessionTerminal } from "./useSessionTerminal";
import { WorktreeChangesView } from "./WorktreeChangesView";
import { mergeSamePathEntries } from "./worktree-entries";

type Segment = "conversation" | "changes";

/** The Changes view's fixed part above its docked-content minimum at the
 *  narrowest pane, measured in Chromium (PR #834 round 9 renders): the diff
 *  views' header and file toolbar take 98 px, and the file rail's "Clear
 *  filter" empty state ends 166.5 px down, so 103 keeps both whole. */
const CHANGES_CHROME_PX = 103;

/** WorktreeChangesView's own status poll, whose key the read here shares. */
const STATUS_POLL_MS = 1500;

/** How often an idle session's commits are counted again: its terminal can add one that
 *  no turn reports. */
const COMMIT_COUNT_POLL_MS = 5000;

const CHECK_FAILED = "Couldn't check for uncommitted edits.";

/**
 * The agent "canvas". With no session selected it's the new-session activation
 * panel; with one selected it's a focused two-pane workspace — a header
 * (title, status, branch, Keep / Discard) over a segmented Conversation |
 * Changes view. Keyed by session id upstream so per-session view state resets.
 */
export function SessionView({ repoPath }: { repoPath: string }) {
  const sessions = useSessionsStore((s) => s.sessions);
  const activeId = useSessionsStore((s) => s.activeId);
  // The read-only plan canvas takes over the surface when a plan run for this
  // repo is selected (mutually exclusive with a selected session — see
  // agentSelect.ts). Plans and sessions both live in the Agent sidebar.
  const planActive = usePlanStore((s) => {
    const run = s.runs.find((r) => r.id === s.activePlanId);
    return Boolean(run && run.repoPath === repoPath);
  });
  // Research runs likewise take over the surface when one for this repo is
  // selected (mutually exclusive with sessions and plans — see agentSelect.ts).
  const researchActive = useResearchStore((s) => {
    const run = s.runs.find((r) => r.id === s.activeResearchId);
    return Boolean(run && run.repoPath === repoPath);
  });
  // activeId is global; only adopt it when the session belongs to this repo.
  const active =
    sessions.find((s) => s.id === activeId && s.repoPath === repoPath) ?? null;

  if (planActive) return <PlanView repoPath={repoPath} />;
  if (researchActive) return <ResearchView />;
  if (!active) return <SessionActivation repoPath={repoPath} />;
  return <SessionCanvas key={active.id} session={active} repoPath={repoPath} />;
}

function SessionCanvas({
  session,
  repoPath,
}: {
  session: AgentSession;
  repoPath: string;
}) {
  const busyId = useSessionsStore((s) => s.busyId);
  const keep = useSessionsStore((s) => s.keep);
  const resume = useSessionsStore((s) => s.resume);
  const discard = useSessionsStore((s) => s.discard);
  const discardUnasked = useSessionsStore((s) => s.discardUnasked);
  const deleteSession = useSessionsStore((s) => s.deleteSession);
  const [segment, setSegment] = useState<Segment>("conversation");
  const [squash, setSquash] = useState(true);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmKeepEnsemble, setConfirmKeepEnsemble] = useState(false);
  const [conversationFloor, setConversationFloor] = useState<number | null>(
    null,
  );
  // The header's Terminal control (the toggle, or the container's launch
  // trigger once its shell is gone), which takes focus the dock held when it
  // closed or went away.
  const terminalToggleRef = useRef<HTMLButtonElement>(null);
  const dockAreaRef = useRef<HTMLDivElement>(null);
  // Set by a Stop pressed with focus in the dock, consumed once the dock has
  // unmounted: its root leaving the DOM drops that focus to the page.
  const stopFocusPending = useRef(false);
  // Whether this canvas is on screen: false once another session replaced it or
  // its tab hid.
  const shownRef = useRef(false);
  useLayoutEffect(() => {
    shownRef.current = true;
    return () => {
      shownRef.current = false;
    };
  }, []);
  // A Discard whose work check is still out.
  const discardCheckPending = useRef(false);
  const openLocalPrCreate = useUiStore((s) => s.openLocalPrCreate);
  const portalContainer = usePanelPortalContainer();
  // Integrated terminal state + actions (dock visibility, launch, the container
  // port popover) live in their own hook.
  const {
    isContainer,
    terminalOpen,
    setTerminalOpen,
    launch,
    launchPopoverOpen,
    setLaunchPopoverOpen,
    launchTerminal,
    restartTerminal,
    stopTerminal,
    toggleTerminal,
  } = useSessionTerminal(session);
  const focusTerminalControl = () =>
    terminalToggleRef.current?.focus({ preventScroll: true });
  // Read before the stop: once the shell's record drops, the dock unmounts.
  const stopFromDock = () => {
    const dock = dockAreaRef.current?.querySelector("[data-terminal-dock]");
    stopFocusPending.current =
      launch !== null && dock?.contains(document.activeElement) === true;
    stopTerminal();
  };
  useLayoutEffect(() => {
    if (launch !== null || !stopFocusPending.current) return;
    stopFocusPending.current = false;
    focusTerminalControl();
  });

  const kept = session.kept;
  const hasCommits = kept || session.headHash !== session.base;
  const commitCount = session.turns.filter((t) => t.commitHash).length;
  // The branch's own count, since a checkpoint can hold several commits and a squash can
  // fold several checkpoints; the turns' stands in until it answers, except a lone one,
  // which proves nothing. Read in the repository: on Windows a git process in the
  // session's folder can block its removal.
  const branchCommits = useQuery({
    ...branchAheadCountOptions(
      session.repoPath,
      commitRev(session.base),
      session.branch,
    ),
    enabled:
      commitCount > 0 && !kept && !session.running && busyId !== session.id,
    refetchInterval: COMMIT_COUNT_POLL_MS,
  }).data;
  const squashCount =
    branchCommits ?? (commitCount > 1 ? commitCount : undefined);
  const offersSquash =
    commitCount > 0 && (squashCount === undefined || squashCount > 1);
  // Keep never folds commits the box didn't offer to fold.
  const keepSquash = squash && offersSquash;
  // PR/merge audit for this branch (local + GitHub) — surfaced beside the branch
  // so you can confirm the work landed before deleting it. Remote PRs are only
  // fetched for a kept session; a working one has no PR yet.
  const prAudit = usePrAuditByBranch(session.repoPath, kept).get(
    session.branch,
  );
  // Best-of-N: this session's ensemble arms (incl. itself), their combined live
  // cost (the running-aggregate half of the cost guardrail), and how many idle
  // arms a "keep this" would discard.
  const keepWinner = useSessionsStore((s) => s.keepWinner);
  const allSessions = useSessionsStore((s) => s.sessions);
  const ensemble = useMemo(
    () =>
      session.ensembleId
        ? allSessions.filter((x) => x.ensembleId === session.ensembleId)
        : [],
    [allSessions, session.ensembleId],
  );
  const ensembleCost = useMemo(
    () =>
      ensemble.reduce(
        (sum, s) => sum + s.turns.reduce((a, t) => a + (t.costUsd ?? 0), 0),
        0,
      ),
    [ensemble],
  );
  const idleSiblings = ensemble.filter(
    (x) => x.id !== session.id && !x.kept && !x.running,
  ).length;
  // Actions are disabled while the agent runs or a keep/resume/discard is mid-flight.
  const blocked = session.running || busyId === session.id;
  // Keep can answer with a refusal, so its button keeps focus while it checks.
  const keepHeld = busyId === session.id && hasCommits;
  const title = session.turns[0]?.prompt.trim() || "Agent session";

  const doKeep = () => {
    if (blocked || kept || !hasCommits) return;
    // Best-of-N: keeping a winner should clear the losers. Confirm, since
    // discarding the other arms deletes their branches (and let you keep more
    // than one if you really want).
    if (ensemble.length > 1 && idleSiblings > 0) {
      setConfirmKeepEnsemble(true);
      return;
    }
    keep(session.id, keepSquash);
  };
  // Whether a Discard's late answer still applies: this session is shown and idle.
  const canStillDiscard = () => {
    const { sessions, activeId, busyId: busy } = useSessionsStore.getState();
    const live = sessions.find((s) => s.id === session.id);
    if (!shownRef.current || activeId !== session.id) return false;
    return live && !live.running && !live.kept && busy !== session.id;
  };
  // Discarding deletes the worktree AND branch, so it asks unless a fresh check
  // proves the session empty: edits can sit in the worktree with no commit. It asks
  // too when git won't remove an empty one unforced (a submodule inside, a lock).
  const doDiscard = () => {
    if (blocked || kept) return;
    if (hasCommits) {
      setConfirmDiscard(true);
      return;
    }
    if (discardCheckPending.current) return;
    discardCheckPending.current = true;
    void sessionHasWork(session.id).then(async (hasWork) => {
      discardCheckPending.current = false;
      if (!canStillDiscard()) return;
      if (hasWork) setConfirmDiscard(true);
      else if ((await discardUnasked(session.id)) && canStillDiscard())
        setConfirmDiscard(true);
    });
  };
  const doResume = () => {
    if (!blocked && kept) resume(session.id);
  };
  const doDelete = () => {
    if (!blocked && kept) setConfirmDelete(true);
  };
  // Promote a kept session: open a local PR from its (finalized) branch. Gated on
  // `kept` so the branch is squashed/settled before it's proposed for merge.
  const doCreatePr = () => {
    if (!blocked && kept) openLocalPrCreate({ defaultHead: session.branch });
  };
  // The floor belongs to the mounted conversation, and its remount re-measures
  // it (the reply draft does not survive the flip), so a kept floor would size
  // the dock from the departed conversation for the first commit back.
  const showSegment = (next: Segment) => {
    if (next !== "conversation") setConversationFloor(null);
    setSegment(next);
  };
  const toggleView = () =>
    showSegment(segment === "conversation" ? "changes" : "conversation");

  useHotkeyAction(
    "agent-keep-session",
    doKeep,
    !blocked && !kept && hasCommits,
  );
  useHotkeyAction("agent-discard-session", doDiscard, !blocked && !kept);
  useHotkeyAction("agent-resume-session", doResume, !blocked && kept);
  useHotkeyAction("agent-delete-session", doDelete, !blocked && kept);
  useHotkeyAction("agent-create-pr", doCreatePr, !blocked && kept);
  useHotkeyAction("agent-toggle-view", toggleView);
  useHotkeyAction("agent-toggle-terminal", toggleTerminal);

  return (
    <div className="flex h-full flex-col">
      <div className="shrink-0 border-b">
        <div className="flex items-start gap-3 px-3 pt-2.5">
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-xs font-medium" title={title}>
              {title}
            </h2>
            <div className="mt-1 flex items-center gap-2 text-[11px]">
              <StatusIndicator session={session} />
              <span className="text-muted-foreground" aria-hidden>
                ·
              </span>
              <span
                className="truncate font-mono text-muted-foreground"
                title={session.branch}
              >
                {session.branch}
              </span>
              <span className="text-muted-foreground" aria-hidden>
                ·
              </span>
              <IsolationChip
                isolation={session.isolation}
                agent={session.agent}
              />
              {prAudit && (
                <>
                  <span className="text-muted-foreground" aria-hidden>
                    ·
                  </span>
                  <PrAuditChip audit={prAudit} />
                </>
              )}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {kept ? (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={blocked}
                  onClick={doDelete}
                >
                  Delete
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={blocked}
                  onClick={doCreatePr}
                >
                  Create PR
                </Button>
                <Button size="sm" disabled={blocked} onClick={doResume}>
                  Resume
                </Button>
              </>
            ) : (
              <>
                <SessionOpenMenu
                  worktreePath={session.worktreePath}
                  isolation={session.isolation}
                />
                {offersSquash && (
                  <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground select-none">
                    <Checkbox
                      checked={squash}
                      onCheckedChange={(v) => setSquash(v === true)}
                    />
                    {squashCount === undefined
                      ? "Squash"
                      : `Squash ${squashCount}`}
                  </label>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={blocked}
                  onClick={doDiscard}
                >
                  Discard
                </Button>
                <Button
                  size="sm"
                  disabled={blocked || !hasCommits}
                  focusableWhenDisabled={keepHeld}
                  render={heldButtonRender(keepHeld)}
                  className={ARIA_DISABLED_CLASS}
                  onClick={doKeep}
                >
                  Keep
                </Button>
              </>
            )}
          </div>
        </div>
        {ensemble.length > 1 && (
          <div className="flex items-center gap-2 border-t bg-muted/30 px-3 py-1.5 text-[11px] text-muted-foreground">
            <UsersThreeIcon className="size-3.5 shrink-0" />
            <span>
              Best of {ensemble.length}
              {ensembleCost > 0 && ` · ${formatUsd(ensembleCost)} so far`}
              {!kept && idleSiblings > 0 && " · Keep discards the other arms"}
            </span>
          </div>
        )}
        <div className="flex items-center justify-between gap-2 px-3 py-2.5">
          <Tabs
            value={segment}
            onValueChange={(v) => showSegment(v as Segment)}
          >
            <TabsList>
              <TabsTrigger value="conversation">Conversation</TabsTrigger>
              <TabsTrigger value="changes">
                Changes
                {(hasCommits || session.running) && (
                  <>
                    <span
                      className="ml-1.5 size-1.5 rounded-full bg-current"
                      aria-hidden
                    />
                    <span className="sr-only">
                      {session.running
                        ? " (agent is making changes)"
                        : " (changes ready to review)"}
                    </span>
                  </>
                )}
              </TabsTrigger>
            </TabsList>
          </Tabs>
          {isContainer && !launch ? (
            // A container terminal needs ports chosen before it spins up — the
            // Terminal button opens a popover (same flow as the old Test button)
            // to pick them, then mounts the in-app shell in the dock.
            <Popover.Root
              open={launchPopoverOpen}
              onOpenChange={setLaunchPopoverOpen}
            >
              <Popover.Trigger
                ref={terminalToggleRef}
                render={
                  <Button
                    size="xs"
                    variant={launchPopoverOpen ? "secondary" : "ghost"}
                  />
                }
                title="Open a terminal in the session's container"
              >
                <TerminalWindowIcon className="size-3.5" />
                Terminal
              </Popover.Trigger>
              <Popover.Portal container={portalContainer}>
                <Popover.Positioner
                  align="end"
                  sideOffset={6}
                  className="isolate z-50"
                >
                  <Popover.Popup className="w-80 bg-popover p-3 text-popover-foreground shadow-md ring-1 ring-foreground/10">
                    <p className="mb-2 text-xs font-medium">
                      Open container terminal
                    </p>
                    {/* Remount on open so it re-checks whether one is up. */}
                    {launchPopoverOpen && (
                      <ContainerLaunchPanel
                        worktreePath={session.worktreePath}
                        onStart={launchTerminal}
                        onReconnect={() => launchTerminal([])}
                        // Dev-only escape hatch: the in-app PTY needs a release
                        // build on Windows, so in dev keep the (working) external
                        // shell reachable. Tree-shaken from release builds.
                        onOpenExternal={
                          import.meta.env.DEV
                            ? (ports) => {
                                openContainerShell(
                                  session.worktreePath,
                                  ports,
                                ).catch(toastError);
                                setLaunchPopoverOpen(false);
                              }
                            : undefined
                        }
                      />
                    )}
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>
          ) : (
            <Button
              ref={terminalToggleRef}
              size="xs"
              variant={terminalOpen ? "secondary" : "ghost"}
              onClick={toggleTerminal}
              title="Toggle the terminal"
            >
              <TerminalWindowIcon className="size-3.5" />
              Terminal
            </Button>
          )}
        </div>
      </div>

      {/* The box the column and the dock share: the dock measures it. */}
      <div ref={dockAreaRef} className="flex min-h-0 flex-1 flex-col">
        {/* Clipped under Changes, so a diff view taller than its box never
            paints over or blocks the dock. */}
        <div
          className={cn(
            "flex min-h-0 flex-1 flex-col",
            segment === "changes" && "overflow-hidden",
          )}
        >
          {segment === "conversation" ? (
            <SessionConversation
              session={session}
              repoPath={repoPath}
              onFloorChange={setConversationFloor}
            />
          ) : (
            <SessionChanges session={session} />
          )}
        </div>

        {/* Under Changes the conversation is unmounted, so the dock leaves only
            the Changes view's minimum: its fixed part plus the docked content's
            minimum. The dragged height is the dock's own state. */}
        <TerminalDock
          session={session}
          open={terminalOpen}
          onOpenChange={setTerminalOpen}
          launch={launch}
          onRestart={restartTerminal}
          onStop={stopFromDock}
          reserve={
            segment === "conversation"
              ? (conversationFloor ?? TRANSCRIPT_MIN_PX)
              : CHANGES_CHROME_PX + DOCKED_CONTENT_MIN_PX
          }
          onCloseFocus={focusTerminalControl}
        />
      </div>

      <ConfirmDialog
        open={confirmDiscard}
        onCancel={() => setConfirmDiscard(false)}
        title="Discard this session?"
        body={
          <>
            The agent's work on{" "}
            <span className="font-mono">{session.branch}</span> will be
            permanently deleted — its worktree and branch are removed. This
            can't be undone.
          </>
        }
        confirmLabel="Discard"
        confirmVariant="destructive"
        onConfirm={() => {
          setConfirmDiscard(false);
          discard(session.id);
        }}
      />

      <ConfirmDialog
        open={confirmDelete}
        onCancel={() => setConfirmDelete(false)}
        title="Delete this session?"
        body={
          <>
            This removes the session and its conversation from the app. The work
            stays on branch <span className="font-mono">{session.branch}</span>{" "}
            — delete that from Branches if you no longer need it.
          </>
        }
        confirmLabel="Delete"
        confirmVariant="destructive"
        onConfirm={() => {
          setConfirmDelete(false);
          deleteSession(session.id);
        }}
      />

      {/* Best-of-N: keeping a winner offers to discard the other arms (the losers).
          "Keep only" leaves them if you want to keep more than one. */}
      <Dialog open={confirmKeepEnsemble} onOpenChange={setConfirmKeepEnsemble}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Keep this arm and discard the rest?</DialogTitle>
            <DialogDescription>
              Keeping on branch{" "}
              <span className="font-mono">{session.branch}</span>. This is one
              of {ensemble.length} best-of-N arms — discarding the other{" "}
              {idleSiblings} permanently deletes their worktrees and branches.
              This can't be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setConfirmKeepEnsemble(false)}
            >
              Cancel
            </Button>
            <Button
              variant="outline"
              onClick={() => {
                setConfirmKeepEnsemble(false);
                keep(session.id, keepSquash);
              }}
            >
              Keep only
            </Button>
            <Button
              onClick={() => {
                setConfirmKeepEnsemble(false);
                keepWinner(session.id, keepSquash);
              }}
            >
              Keep & discard {idleSiblings}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * How this session is sandboxed, in the canvas header beside the branch. Isolation
 * is fixed at creation and can now be overridden per session (the composer's Options
 * → Isolation row), so two Active sessions in the same repo can differ — the mode
 * has to be readable after the fact, not only at start. Mirrors the PrAuditChip
 * idiom: icon + text (never color alone), muted, with the caveat in the title. The
 * host caveat is per-agent: only Codex brings its own OS-enforced sandbox there.
 */
function IsolationChip({
  isolation,
  agent,
}: {
  isolation: AgentSession["isolation"];
  agent: AgentSession["agent"];
}) {
  const container = isolation === "container";
  const Icon = container ? CubeIcon : TreeStructureIcon;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 text-muted-foreground"
      title={
        container
          ? "Runs in an ephemeral container — file writes are confined by the kernel."
          : agent === "codex"
            ? "Runs on the host in a throwaway worktree — Codex keeps its own OS-enforced sandbox."
            : "Runs on the host in a throwaway worktree — file writes are confined by convention, not the kernel."
      }
    >
      <Icon weight="bold" className="size-3" />
      {container ? "Container" : "Worktree"}
    </span>
  );
}

export function SessionChanges({ session }: { session: AgentSession }) {
  const live = session.running && !session.kept;
  // No status read and no working-tree poll starts by itself while an idle session is
  // being kept or discarded: Windows can't delete a folder a git child is using. The
  // committed diff's reads and an error view's Retry still run.
  const discarding = useSessionsStore((s) => s.busyId === session.id) && !live;
  const readsStatus = !live && !session.kept && !discarding;
  // Edits left beside commits: the committed diff stays the default, and a strip
  // offers the uncommitted ones. Both states hold the turn and head they are true
  // for, so neither outlives a new turn, a checkpoint or a session switch.
  const queryClient = useQueryClient();
  const leftoversKey = `${session.id} ${session.turns.length} ${session.headHash}`;
  // `ok`: a read since the turn's end succeeded. `errors`: the read's failure count then.
  const [check, setCheck] = useState<{
    key: string;
    ok: boolean;
    errors: number;
  } | null>(null);
  const [uncommittedKey, setUncommittedKey] = useState<string | null>(null);
  // The head a status shows on the session's own branch, once past the base: off that
  // branch the committed diff wouldn't hold its commits.
  const movedHead = (status: RepoStatus | undefined) =>
    status?.branch.name === session.branch && status.branch.oid !== session.base
      ? status.branch.oid
      : null;
  // An idle session can still hold edits (a refused checkpoint, a restart mid-turn)
  // or commits the agent made itself, so its worktree is read here;
  // WorktreeChangesView, while it shows, polls the same key, so this read then doesn't.
  const read = useQuery({
    queryKey: ["session-worktree-status", session.worktreePath] as const,
    queryFn: () => gitStatus(session.worktreePath),
    enabled: readsStatus,
    refetchInterval: (query) =>
      uncommittedKey === null &&
      (session.headHash !== session.base || movedHead(query.state.data))
        ? STATUS_POLL_MS
        : false,
    // The key may hold a running turn's last poll, which proves nothing now.
    staleTime: 0,
    refetchOnWindowFocus: false,
    networkMode: "always",
  });
  const checkSettled = check?.key === leftoversKey;
  const checked = checkSettled && check.ok;
  // After the effect's own read, a poll's or a Retry's success counts as checked too.
  if (
    checkSettled &&
    readsStatus &&
    read.isSuccess &&
    (!check.ok || check.errors !== read.errorUpdateCount)
  )
    setCheck({ key: leftoversKey, ok: true, errors: read.errorUpdateCount });
  // After a restart mid-turn the agent's own commits show only in the read's head.
  // Beside edits they count once the strip can offer those, or nothing would show them.
  // A failed poll keeps the last checked answer.
  const answer = read.isError && !checked ? undefined : read.data;
  const readHead = answer?.branch.oid;
  const headMoved =
    movedHead(answer) !== null && (answer?.entries.length === 0 || checked);
  // The head the committed diff shows: the session's terminal can move it with no
  // checkpoint, back to the base too.
  const shownTip =
    ((checked || headMoved) && answer?.branch.name === session.branch
      ? answer.branch.oid
      : null) ?? session.headHash;
  const hasCommits =
    session.kept || session.headHash !== session.base || headMoved;
  const canHoldLeftovers = hasCommits && !session.kept && !live;
  const { refetch } = read;
  // Only a read started after the turn's end counts, for "No changes yet" as for the
  // strip: one in flight is dropped here, before useQuery's own effect could join it.
  // Keyed on the turns too, all a checkpoint refused after a Stop changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `session.turns` is a trigger, not read
  useLayoutEffect(() => {
    if (!readsStatus) return;
    void queryClient.cancelQueries({
      queryKey: ["session-worktree-status", session.worktreePath],
      exact: true,
    });
  }, [
    readsStatus,
    leftoversKey,
    session.turns,
    session.worktreePath,
    queryClient,
  ]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `session.turns` and the path are triggers, not read
  useEffect(() => {
    if (!readsStatus) return;
    let current = true;
    void refetch({ cancelRefetch: false }).then((r) => {
      if (current)
        setCheck({
          key: leftoversKey,
          ok: r.isSuccess,
          errors: r.errorUpdateCount,
        });
    });
    return () => {
      current = false;
    };
  }, [readsStatus, leftoversKey, session.turns, session.worktreePath, refetch]);
  // Counted as WorktreeChangesView counts its files.
  const leftovers =
    canHoldLeftovers && checked
      ? mergeSamePathEntries(read.data?.entries ?? []).filter(
          (e) => e.unstaged || e.staged,
        ).length
      : 0;
  const showUncommitted = uncommittedKey === leftoversKey && leftovers > 0;
  // Dropped, not just ignored: edits that come back later start on the committed diff.
  if (uncommittedKey !== null && !showUncommitted) setUncommittedKey(null);
  const stripShown = leftovers > 0 && !discarding;
  // One failed poll leaves the last good answer standing; a second one in a row says so,
  // beside the strip too. The uncommitted view shows its own failure line.
  const checkFailed =
    canHoldLeftovers &&
    !discarding &&
    !showUncommitted &&
    checkSettled &&
    (!check.ok || read.errorUpdateCount - check.errors > 1) &&
    failedSinceLastSuccess(read);
  // While a turn is running, reflect the worktree's uncommitted changes live so
  // you can watch the agent work before the checkpoint commit lands. (A kept
  // session has no worktree, so it always shows the committed diff.)
  let arm: "worktree" | "placeholder" | "diff" = "diff";
  if (live) arm = "worktree";
  else if (!hasCommits) {
    if (statusReadFailed(read) || read.isError || read.data?.entries.length)
      arm = "worktree";
    // A clean tree with no readable head, or off the session's branch, is not
    // provably unchanged.
    else
      arm =
        !read.data || (readHead && read.data.branch.name === session.branch)
          ? "placeholder"
          : "worktree";
  } else if (showUncommitted) arm = "worktree";
  // Diff `base..branch` (not the cached headHash, which goes stale after a Keep
  // squashes the checkpoints). A kept session has no worktree, but its branch +
  // commits live in the shared object database, so read it from the main repo.
  const diffRepo = session.kept ? session.repoPath : session.worktreePath;
  const diffBase = commitRev(session.base);
  // Those reads name the branch and never poll, so a commit that lands late has to
  // re-run them. One started before it is dropped here, ahead of useQuery's effects:
  // a mount, and a refetch over no data, would otherwise join it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `shownTip` is a trigger, not read
  useLayoutEffect(() => {
    void queryClient.cancelQueries({
      queryKey: repoKeys.compare(diffRepo, diffBase, session.branch),
    });
  }, [diffRepo, diffBase, session.branch, shownTip, queryClient]);
  // Only a diff already on screen: one that mounts reads fresh by itself.
  const diffShown = arm === "diff";
  const shownHead = useRef<string | null>(null);
  useEffect(() => {
    const pair = `${diffRepo} ${diffBase} ${session.branch} `;
    const shown = diffShown ? pair + shownTip : null;
    const before = shownHead.current;
    shownHead.current = shown;
    if (!shown || shown === before || !before?.startsWith(pair)) return;
    void queryClient.invalidateQueries({
      queryKey: repoKeys.compare(diffRepo, diffBase, session.branch),
    });
  }, [diffShown, diffRepo, diffBase, session.branch, shownTip, queryClient]);
  // The arms are different views in one slot: the landing span takes focus only
  // when focus sat inside the leaving arm's wrapper as that wrapper detached
  // and is now on <body>. Keyed per arm so the wrapper detaches with its view;
  // a rail's own field hand-over runs first.
  const worktreeRescue = useRetryFocusRescue(arm === "worktree");
  const placeholderRescue = useRetryFocusRescue(arm === "placeholder");
  const diffRescue = useRetryFocusRescue(arm === "diff");
  const stripRescue = useRetryFocusRescue(stripShown);
  const checkRescue = useRetryFocusRescue(checkFailed);
  // A place to continue from, not a control: like the other panes' landing
  // hosts it is named for a screen reader and draws no focus ring.
  const landing = (
    <span
      ref={(node) => {
        worktreeRescue.hostRef(node);
        placeholderRescue.hostRef(node);
        diffRescue.hostRef(node);
        stripRescue.hostRef(node);
        checkRescue.hostRef(node);
      }}
      role="group"
      aria-label="Changes"
      tabIndex={-1}
      className="outline-none"
    />
  );
  const leftoversText =
    leftovers === 1
      ? "1 file has uncommitted edits."
      : `${leftovers} files have uncommitted edits.`;
  const announcement = [
    stripShown ? leftoversText : null,
    checkFailed ? CHECK_FAILED : null,
  ]
    .filter(Boolean)
    .join(" ");
  const toggleUncommitted = () =>
    setUncommittedKey(showUncommitted ? null : leftoversKey);
  useHotkeyAction("agent-toggle-uncommitted", toggleUncommitted, stripShown);
  // Outside the keyed arms, so the button keeps focus across the swap it starts. The
  // status region is mounted before its text arrives, or it may never announce.
  const strip = (
    <>
      <span role="status" className="sr-only">
        {announcement}
      </span>
      {stripShown ? (
        <div ref={stripRescue.retryRef} className="shrink-0">
          <InfoNote
            action={
              <Button size="xs" variant="outline" onClick={toggleUncommitted}>
                {showUncommitted ? "Show committed changes" : "Show them"}
              </Button>
            }
          >
            {leftoversText}
          </InfoNote>
        </div>
      ) : null}
      {checkFailed ? (
        <div ref={checkRescue.retryRef} className="shrink-0">
          <InfoNote
            action={
              <Button
                size="xs"
                variant="outline"
                onClick={() => void refetch()}
              >
                Retry
              </Button>
            }
          >
            {CHECK_FAILED}
          </InfoNote>
        </div>
      ) : null}
    </>
  );
  if (arm === "worktree") {
    return (
      <>
        {landing}
        {strip}
        <div key={arm} ref={worktreeRescue.retryRef} className="min-h-0 flex-1">
          <WorktreeChangesView
            repoPath={session.worktreePath}
            idle={!live}
            paused={discarding}
          />
        </div>
      </>
    );
  }
  if (arm === "placeholder") {
    return (
      <>
        {landing}
        {strip}
        <div key={arm} ref={placeholderRescue.retryRef} className="contents">
          <DiffPlaceholder
            icon={SparkleIcon}
            message={
              read.isFetching || !read.data
                ? "Checking the session's worktree…"
                : "No changes yet. Send the agent a task in Conversation."
            }
          />
        </div>
      </>
    );
  }
  return (
    <>
      {landing}
      {strip}
      <div key={arm} ref={diffRescue.retryRef} className="min-h-0 flex-1">
        <BranchDiffView
          repoPath={diffRepo}
          base={session.base}
          baseRev={diffBase}
          compare={session.branch}
          filterSurface="session"
        />
      </div>
    </>
  );
}
