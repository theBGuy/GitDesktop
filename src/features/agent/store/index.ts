import { useMemo } from "react";
import { create } from "zustand";
import { useRelativeNow } from "@/components/relative-time";
import { useAgentNumbers } from "@/features/agent/agentNumber";
import {
  relocateSessions,
  reopenSessions,
  watchSessions,
} from "@/features/agent/api";
import {
  boxAt,
  forgetBox,
  forgetReferences,
  patchBox,
  say,
} from "@/features/agent/composer/pending";
import type {
  Item,
  PageEvent,
  Prompt,
  SessionSummary,
  Snapshot,
  SummaryEvent,
  Turn,
} from "@/features/agent/contract";
import {
  forgetPicks,
  picksAfter,
  prunePicks,
} from "@/features/agent/requests/answers";
import { isRecent } from "@/features/agent/requests/use-card-sight";
import { typedText } from "@/features/agent/words/goal";
import { FLAGGED_CAME_BACK } from "@/features/agent/words/timeline";
import { useUiStore } from "@/lib/stores/ui";
import { knownAiShown, readAiShown } from "./ai-shown";
import { createChannels } from "./channels";
import {
  createDraftStorage,
  EMPTY_DRAFT,
  fillsBox,
  hasContent,
  isNewDraftKey,
  isSamePrompt,
  isShared,
  joinDrafts,
  mergeDrafts,
  newDraftKey,
  patchDraft,
  queuedDraftsOf,
  seedDraft,
  sideDraftKey,
  type TakenDraft,
  takeContent,
  withUnsent,
} from "./drafts";
import { groupsFor, needsYouCount, type SessionGroup } from "./groups";
import { createPendingChanges } from "./pending";
import { createSeen } from "./seen";
import {
  askedBy,
  dropSideRequest,
  forgetSide,
  openAsked,
  openSide,
  sideParentOf,
} from "./side";
import type {
  AgentState,
  ConfigurePatch,
  Draft,
  DraftContent,
  DraftKey,
  DraftSeed,
  Unsent,
} from "./types";
import { isAnsweredFor, wasRead } from "./unread";
import { useTidyDays } from "./use-tidy";
import { noteConversation } from "./watching";

export { sessionLabel } from "@/features/agent/words/copy";
export type { BusyKind } from "@/features/agent/words/status";
export { newDraftKey } from "./drafts";
export {
  canKeep,
  canSettle,
  canStop,
  discardReason,
  type EndHold,
  type EndReason,
  editsStartIn,
  endHold,
  endReason,
  type GroupKey,
  groupOf,
  groupsFor,
  heldFor,
  isAtRest,
  isReaderHold,
  isSnoozed,
  needsUser,
  needsYouCount,
  restingArms,
  type SessionGroup,
} from "./groups";
export type {
  AgentState,
  Arm,
  ConfigurePatch,
  Draft,
  DraftKey,
  DraftPatch,
  DraftSeed,
  ImportState,
  PickedWhen,
  StartChoices,
  Unsent,
  UnsentWhy,
} from "./types";
export { useTidyDays } from "./use-tidy";

const draftStorage = createDraftStorage({
  idOf: (key) => draftIdOf(key),
  // Not saved: that is what it comes from.
  joined: (key, draft) =>
    set((s) => ({
      drafts: draft ? { ...s.drafts, [key]: draft } : without(s.drafts, key),
    })),
});

/** A projection of what the backend owns: every part of it but an unsent draft can be
 *  dropped and rebuilt from the watch. */
export const useAgentStore = create<AgentState>()(() => ({
  summaries: {},
  listState: "loading",
  importState: null,
  schedules: [],
  schedulesUnreadable: false,
  activeId: null,
  opened: null,
  sideId: null,
  open: {},
  openErrors: {},
  busy: {},
  starting: {},
  drafts: draftStorage.load(Date.now()),
  answered: {},
  setActive,
  retryOpen: (id) => {
    set((s) => ({ openErrors: without(s.openErrors, id) }));
    channels.openNext();
  },
  setDraft: (key, patch) => {
    const draft = draftAt(key);
    putDraft(
      key,
      patchDraft(draft, typeof patch === "function" ? patch(draft) : patch),
    );
  },
}));
const { getState: get, setState: set } = useAgentStore;

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const { [key]: _, ...rest } = record;
  return rest;
}

// ---------------------------------------------------------------- sessions

/** What the backend last reported, by id; the store holds it with `pending` applied. */
const reported = new Map<string, SessionSummary>();
const pending = createPendingChanges();

/** The selected session, and the side chat whose pane shows beside it. */
function onScreen(): string[] {
  const { activeId, sideId } = get();
  return [activeId, sideId].filter((id) => id !== null);
}

const channels = createChannels({
  onScreen,
  mayOpen: () => {
    // A watch drops every channel opened before it, so an open waits for one that runs.
    if (!attempted) void ensureWatching();
    return !watching;
  },
  opened: (id, snapshot) => {
    set((s) => ({ open: { ...s.open, [id]: snapshot } }));
    prunePicks(id, snapshot.requests);
  },
  started: (id) => seen.shown(id),
  event: (id, next, event) => {
    const before = get().open[id];
    set((s) => {
      const state = s.open[id];
      return state ? { open: { ...s.open, [id]: next(state) } } : s;
    });
    picksAfter(id, event, get().open[id]?.requests ?? []);
    // Ahead of its summary: what comes back next would be written over the other one's draft.
    if (before?.heldElsewhere && get().open[id]?.heldElsewhere === false)
      takeOverDrafts(id);
    if (event.kind === "itemUpserted" && event.item.type === "steer")
      steerMoved(id, event.turnId, event.item);
    if (event.kind === "turnEnded") turnEnded(id, event, before);
    seen.event(id, event);
  },
  failed: (id, error) =>
    set((s) => ({
      open: without(s.open, id),
      openErrors: { ...s.openErrors, [id]: error },
    })),
  hasFailed: (id) => id in get().openErrors,
  closed: (id) => set((s) => ({ open: without(s.open, id) })),
});

const seen = createSeen(get, (id, seenSeq, write) => {
  const change = startChange(id, { seenSeq });
  // Nobody asked for the mark, so a refusal has no one to tell.
  void write().then(change.succeed, change.fail);
});

function show(id: string) {
  const summary = reported.get(id);
  if (!summary) return;
  set((s) => ({ summaries: { ...s.summaries, [id]: pending.apply(summary) } }));
}

/** Shows a `configure` patch at once, until its answer decides. */
export function startChange(id: string, patch: ConfigurePatch) {
  const token = pending.add(id, patch);
  show(id);
  return {
    succeed: () => {
      const summary = pending.succeed(id, token, reported.get(id));
      if (!summary) return;
      reported.set(id, summary);
      show(id);
    },
    fail: () => {
      pending.fail(id, token);
      show(id);
    },
  };
}

/** Answers whether another window may have written the session's draft until now. */
function report(summary: SessionSummary): boolean {
  const before = reported.get(summary.id);
  reported.set(summary.id, summary);
  pending.overtake(summary.id);
  return (before?.heldElsewhere ?? true) && !summary.heldElsewhere;
}

function numberSessions() {
  const oldestFirst = [...reported.values()].sort(
    (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1),
  );
  // It takes the whole list every time (see its `pendingIds`).
  useAgentNumbers.getState().ensure(oldestFirst.map(({ id }) => id));
}

function receive(event: SummaryEvent) {
  switch (event.kind) {
    case "all": {
      const ids = new Set(event.summaries.map(({ id }) => id));
      for (const id of [...reported.keys()]) if (!ids.has(id)) forget(id);
      const summaries: Record<string, SessionSummary> = {};
      const released = event.summaries.filter(report);
      for (const summary of event.summaries)
        summaries[summary.id] = pending.apply(summary);
      set({ summaries, listState: "ready", listError: undefined });
      for (const { id } of released) takeOverDrafts(id);
      for (const { id, unread } of event.summaries) seen.reported(id, unread);
      numberSessions();
      return;
    }
    case "upserted": {
      const { summary } = event;
      const before = reported.get(summary.id);
      const isReleased = report(summary);
      show(summary.id);
      if (isReleased) takeOverDrafts(summary.id);
      // Whatever this page holds of a session another window drove came with no live
      // events, an open that is still running included.
      if (before?.heldElsewhere && !summary.heldElsewhere) {
        set((s) => ({ openErrors: without(s.openErrors, summary.id) }));
        channels.reopen(summary.id);
      }
      seen.reported(summary.id, summary.unread);
      if (!before) numberSessions();
      return;
    }
    case "removed":
      forget(event.id);
      return;
    case "import": {
      const { kind: _, ...importState } = event;
      set({ importState });
      return;
    }
    case "schedules": {
      const { schedules, unreadable } = event;
      set({ schedules, schedulesUnreadable: unreadable });
    }
  }
}

/** A session that is gone takes everything the page kept about it along. The composer
 *  shows next: opening a neighbour would mark it as seen. */
function forget(id: string) {
  const repoPath = reported.get(id)?.repoPath;
  reported.delete(id);
  pending.drop(id);
  seen.forget(id);
  if (repoPath !== undefined && remembered.get(repoPath) === id)
    remembered.delete(repoPath);
  // First, so nothing opens it again.
  if (get().sideId === id) set({ sideId: null });
  if (get().activeId === id) {
    takeOffSide();
    set({ activeId: null, opened: null });
  }
  forgetSide(id);
  forgetPicks(id);
  filledAt.delete(id);
  channels.close(id);
  // The stored copies go even when another window wrote them.
  const queued = queuedDraftsOf(id);
  const keys = [...Object.keys(get().drafts), ...draftStorage.keys()];
  const edits = keys.filter((one) => one.startsWith(queued));
  for (const key of [id, sideDraftKey(id), ...edits]) {
    // A file still on its way there would make a draft again.
    forgetBox(key);
    putDraft(key, null);
    draftStorage.save(key, undefined);
    stagingIds.delete(key);
  }
  set((s) => ({
    summaries: without(s.summaries, id),
    openErrors: without(s.openErrors, id),
    busy: without(s.busy, id),
    answered: without(s.answered, id),
  }));
}

// ---------------------------------------------------------------- the watch

/** The attempt that runs, or the one that worked; another one's messages are dropped. */
let current: object | null = null;
let watching = false;
let attempted = false;
let watched: Promise<void> | null = null;

/** Starts the watch, once per page. Callers share a running attempt; after a failure the
 *  next call tries again. Never rejects: it resolves once `listState` is `ready` or
 *  `failed`. The first watch imports older sessions and continues interrupted ones, so
 *  with the AI features hidden nothing starts, whoever asks. */
export function ensureWatching(): Promise<void> {
  if (watched) return watched;
  const attempt = watch();
  // One that failed before it had to wait is over already.
  if (current !== null) watched = attempt;
  return attempt;
}

async function watch() {
  const attempt = {};
  current = attempt;
  watching = true;
  const end = (failure?: { error: unknown }) => {
    current = null;
    watched = null;
    watching = false;
    if (!failure) return;
    attempted = true;
    set({ listState: "failed", listError: failure.error });
    channels.openNext();
  };
  let isShown = knownAiShown();
  if (isShown === undefined) {
    try {
      isShown = await readAiShown();
    } catch (error) {
      if (current === attempt) end({ error });
      return;
    }
    if (current !== attempt) return;
  }
  if (!isShown) {
    end();
    return;
  }
  attempted = true;
  set({ listState: "loading", listError: undefined });
  let gotAll: (() => void) | undefined;
  const all = new Promise<void>((resolve) => {
    gotAll = resolve;
  });
  try {
    await watchSessions((event) => {
      if (current !== attempt) return;
      receive(event);
      if (event.kind === "all") gotAll?.();
    });
  } catch (error) {
    if (current === attempt) end({ error });
    return;
  }
  watching = false;
  // The backend dropped every channel opened before this watch.
  channels.reopenAll();
  channels.openNext();
  await all;
}

/** Opens the engine again after `shutdownSessions`. The watch and every channel of this
 *  page ended with it, so a page that watched starts anew; what it shows stays. */
export async function reopenAgentSessions(): Promise<void> {
  await reopenSessions();
  if (!attempted) return;
  current = null;
  watched = null;
  await ensureWatching();
}

// ---------------------------------------------------------------- selection

/** What each repository shows, for the way back to it. */
const remembered = new Map<string, string>();
/** Ticks on every selection and repository switch, one that ends where it began
 *  included. */
let selections = 0;

/** What to select for `id`. A side chat, and what another agent was asked, shows beside the
 *  session it was started from, so it is asked for there: every way to it (a notification,
 *  a link) comes through here. */
function leadTo(id: string | null): string | null {
  const { summaries } = get();
  const summary = id === null ? undefined : summaries[id];
  const parentId = summary ? sideParentOf(summary, summaries) : null;
  if (!summary || parentId === null) {
    dropSideRequest();
    return id;
  }
  if (askedBy(summary) === null) openSide(parentId, summary.id);
  else openAsked(parentId, summary.id);
  return parentId;
}

function setActive(target: string | null) {
  selections++;
  const id = leadTo(target);
  const { repoPath } = useUiStore.getState();
  // A session just created has no summary yet: it belongs to the open repository.
  const home =
    id === null ? repoPath : (reported.get(id)?.repoPath ?? repoPath);
  if (home !== null) {
    if (id === null) remembered.delete(home);
    else remembered.set(home, id);
  }
  if (home !== repoPath) return;
  activate(id);
  channels.openNext();
}

/** Puts `id` on screen; opening it is up to the caller. */
function activate(id: string | null) {
  const before = get().activeId;
  // Its pane goes with the session it belongs to, but only once the page is drawn again.
  if (before !== id) takeOffSide();
  if (before !== null) seen.release(before);
  if (id !== null) {
    // A row can be marked as unread without being selected.
    seen.release(id);
    channels.stay(id);
  }
  if (before !== id) {
    set((s) => ({
      activeId: id,
      opened:
        id === null ? null : { id, at: Date.now(), summary: s.summaries[id] },
      openErrors: id === null ? s.openErrors : without(s.openErrors, id),
    }));
    if (before !== null) channels.leave(before);
  }
  if (id !== null && channels.isOpen(id)) seen.shown(id);
}

/** Selects in a repository that may not be the open one. */
export function selectIn(repoPath: string, target: string | null) {
  if (useUiStore.getState().repoPath === repoPath) {
    setActive(target);
    return;
  }
  const id = leadTo(target);
  if (id === null) remembered.delete(repoPath);
  else remembered.set(repoPath, id);
}

function takeOffSide() {
  const { sideId } = get();
  if (sideId === null) return;
  set({ sideId: null });
  seen.release(sideId);
  channels.leave(sideId);
}

/** A side chat's pane shows it beside the selected session: it is opened, streams and
 *  counts as looked at, like that one. Called from a layout effect, whose cleanup is the
 *  answer. */
export function showSide(id: string): () => void {
  if (get().sideId !== id) takeOffSide();
  seen.release(id);
  channels.stay(id);
  set((s) => ({ sideId: id, openErrors: without(s.openErrors, id) }));
  channels.openNext();
  if (channels.isOpen(id)) seen.shown(id);
  return () => {
    if (get().sideId === id) takeOffSide();
  };
}

/** The Agent screen says whether the selected session's conversation can be seen: behind a
 *  panel, nothing of it is. Called from a layout effect, whose cleanup is the answer. */
export function showConversation(id: string, isInView: boolean): () => void {
  noteConversation(isInView ? id : null);
  seen.shown(id);
  return () => noteConversation(null);
}

const lookAgain = () => onScreen().forEach(seen.shown);

/** Captured at a press: answers whether the user is still where they were, so what the
 *  press made may be selected. */
export function captureSelection(): () => boolean {
  const at = selections;
  const { repoPath } = useUiStore.getState();
  return () => selections === at && useUiStore.getState().repoPath === repoPath;
}

useUiStore.subscribe((ui, before) => {
  if (ui.repoPath !== before.repoPath) {
    selections++;
    const id = ui.repoPath && remembered.get(ui.repoPath);
    activate(id && reported.has(id) ? id : null);
    // Later in this task: a landing that selects a session of its own right after the
    // switch must not open this one first.
    queueMicrotask(channels.openNext);
  } else if (ui.repoTab !== before.repoTab || ui.view !== before.view) {
    lookAgain();
  }
});
window.addEventListener("focus", lookAgain);

/** "Mark as unread": the session on screen isn't marked as seen again until it is left
 *  or selected. */
export const holdUnread = (id: string) => seen.suppress(id);

/** "Mark as read" ends that hold, so later news is marked by itself again. */
export const allowSeen = (id: string) => seen.release(id);

// ---------------------------------------------------------------- drafts

/** Survives the removal of an empty draft, so one given back can join a newer one. */
const stagingIds = new Map<DraftKey, string>();

/** The id a draft's files are staged under, whether or not there is a draft yet. Only a
 *  repository that moves can change it, so `attach` reads it again after its upload. */
export function draftIdOf(key: DraftKey): string {
  const known = get().drafts[key]?.id ?? stagingIds.get(key);
  if (known) return known;
  const id = crypto.randomUUID();
  stagingIds.set(key, id);
  return id;
}

const draftAt = (key: DraftKey): Draft =>
  get().drafts[key] ?? { ...EMPTY_DRAFT, id: draftIdOf(key) };

function putDraft(key: DraftKey, draft: Draft | null) {
  const before = get().drafts[key];
  if (!draft && !before) return;
  stagingIds.set(key, draft?.id ?? before.id);
  set((s) => ({
    drafts: draft ? { ...s.drafts, [key]: draft } : without(s.drafts, key),
  }));
  draftStorage.save(key, draft ?? undefined);
}

window.addEventListener("pagehide", draftStorage.leave);

/** The drafts nobody has touched since this page read them. */
const untouched = new Map<DraftKey, Draft>();
const readers = new Set<(key: DraftKey, draft: Draft | null) => void>();

/** Runs after a draft was read again. */
export const onDraftRead = (
  reader: (key: DraftKey, draft: Draft | null) => void,
) => {
  readers.add(reader);
};

/** Whether this window changed the draft since it read it. */
const isWrittenHere = (key: DraftKey) => {
  const draft = get().drafts[key];
  return draft !== undefined && untouched.get(key) !== draft;
};

/** Takes over what another window did to a draft. What was written in this one stays, with
 *  the other one's texts beside it. */
function readDraftAgain(key: DraftKey) {
  const mine = get().drafts[key];
  const isAsStored =
    mine !== undefined && !isShared(key) && draftStorage.isStoredAs(key, mine);
  const theirs = draftStorage.readAgain(key, Date.now());
  if (theirs === undefined) return;
  // What this window stored and another one deleted was sent there.
  if (isWrittenHere(key) && !(theirs === null && isAsStored)) {
    if (theirs) putDraft(key, joinDrafts(theirs, draftAt(key)));
  } else if (theirs) {
    untouched.set(key, theirs);
    // Not saved: the entry says it already.
    set((s) => ({ drafts: { ...s.drafts, [key]: theirs } }));
  } else set((s) => ({ drafts: without(s.drafts, key) }));
  for (const reader of readers) reader(key, get().drafts[key] ?? null);
}

/** Another window let go of a session: what it left in its box, in the one for its next
 *  side chat and in changed messages of its queue, which have no release of their own. */
function takeOverDrafts(id: string) {
  const queued = queuedDraftsOf(id);
  const keys = [...Object.keys(get().drafts), ...draftStorage.keys()];
  const edits = keys.filter((one) => one.startsWith(queued));
  for (const key of new Set([id, sideDraftKey(id), ...edits]))
    readDraftAgain(key);
}

for (const [key, draft] of Object.entries(get().drafts))
  untouched.set(key, draft);
window.addEventListener("focus", () => {
  const { repoPath } = useUiStore.getState();
  if (repoPath === null) return;
  readShared(newDraftKey(repoPath));
});

/** Both windows can write it at once, so theirs waits until nothing here is in its way, or
 *  until this one is written. A copy of their box is kept as that box is now. */
function readShared(key: DraftKey) {
  if (!isWrittenHere(key)) {
    readDraftAgain(key);
    return;
  }
  if (get().drafts[key].unsent?.some(({ copyOf }) => copyOf)) joinShared(key);
}

function joinShared(key: DraftKey) {
  const mine = get().drafts[key];
  const next = draftStorage.join(key, mine);
  if (next !== mine) putDraft(key, next ?? null);
}

/** Empties the box for a start or a send; null when there is nothing in it. */
export function takeDraft(key: DraftKey): TakenDraft | null {
  const draft = get().drafts[key];
  if (!draft || !hasContent(draft)) return null;
  const { taken, rest } = takeContent(draft);
  putDraft(key, rest);
  return taken;
}

/** Takes the text alone, for an answer that can carry nothing else: files, comments and
 *  context stay for the next message. */
export function takeText(key: DraftKey): TakenDraft | null {
  const draft = get().drafts[key];
  if (!draft?.text.trim()) return null;
  const { id, text, seedText } = draft;
  putDraft(key, patchDraft({ ...draft, seedText: undefined }, { text: "" }));
  return { id, text, seedText, attachments: [], comments: [], context: [] };
}

/** Whether a draft at `key` has nowhere to go: its session was removed. */
export const isDraftGone = (key: DraftKey) =>
  get().listState === "ready" && !isNewDraftKey(key) && !reported.has(key);

type RowOf = Pick<Unsent, "why" | "written" | "goal" | "lost" | "steer">;

/** Gives back what was taken out of a box, above it: a press that is on its way there would
 *  send it. `turnEnded` alone puts one into the box unasked, after the user chose to edit a
 *  flagged message. */
export function returnDraft(key: DraftKey, taken: TakenDraft, row: RowOf) {
  if (isDraftGone(key)) return;
  putDraft(key, withUnsent(draftAt(key), taken, { ...row, draftId: taken.id }));
}

type Steer = Extract<Item, { type: "steer" }>;

/** The messages sent into a turn that already came back: one that the user removed since stays
 *  away. */
const cameBack = new Set<string>();
/** When a box was last filled without a press on it, and with what. */
const filledAt = new Map<DraftKey, { at: number; content: DraftContent }>();

/** Whether a press on the box can still be meant for what was there before it filled by
 *  itself. Once the user changed what was put there, it is meant for that. */
export function isJustFilled(key: DraftKey): boolean {
  const filled = filledAt.get(key);
  const draft = get().drafts[key];
  return (
    filled !== undefined &&
    draft !== undefined &&
    isRecent(filled.at) &&
    // Spaces count here.
    draft.text === filled.content.text &&
    isSamePrompt(draft, filled.content)
  );
}

/** A message that went out, as the box takes it: without what the engine added to it. */
export const asTyped = (prompt: Prompt): DraftContent => ({
  text: typedText(prompt),
  attachments: prompt.attachments,
  comments: prompt.comments,
  context: prompt.context.filter(
    ({ type }) => type !== "digest" && type !== "goal",
  ),
});

const isInBox = (id: string, prompt: Prompt): boolean =>
  isSamePrompt(draftAt(id), asTyped(prompt));

/** Whether the box shows the session's own draft, with nothing in it or on its way there. */
function isBoxFree(id: string): boolean {
  const { recalling, editing, aim, files, references } = boxAt(id);
  return (
    !hasContent(draftAt(id)) &&
    !recalling &&
    editing === null &&
    aim === null &&
    files.length === 0 &&
    references.length === 0
  );
}

/** A message that its agent never read comes back above the box, once; read after all, it leaves
 *  again. One that the user took back waits for the end of the turn. A window that only watches
 *  changes no draft here either. */
function steerMoved(id: string, turnId: string, item: Steer) {
  const { open, drafts } = get();
  if (item.state === "read") {
    wasRead(item.id);
    cameBack.delete(item.id);
  }
  if (open[id]?.heldElsewhere) return;
  if (item.state === "read") {
    const row = drafts[id]?.unsent?.find(({ steer }) => steer?.id === item.id);
    if (row) takeUnsent(id, row.id);
  }
  const turn = open[id]?.turns.find((one) => one.id === turnId);
  if (item.state === "returned" && !cameBack.has(item.id) && turn)
    returnSteer(id, turn, item);
}

/** Whether the queue holds what became of this steer. A message the user rewrote there keeps the
 *  id. That one still stands for a steer nobody read, but not for the words an agent had read and
 *  the user took back. */
export const isInQueue = (
  queue: Snapshot["queue"],
  turnId: string,
  { id, state, prompt }: Steer,
): boolean =>
  queue.some(
    (one) =>
      `${turnId}/${one.id}` === id &&
      (state !== "takenBack" ||
        isSamePrompt(asTyped(one.prompt), asTyped(prompt))),
  );

/** Puts a steer of `turn` above the box, unless it is there, waits in the queue, or its own
 *  send gives it back. Put off for that send, it goes there whatever the box holds: the words in
 *  the box can be that send's own, which leave it once it has worked. */
function returnSteer(id: string, turn: Turn, item: Steer) {
  const { open, drafts } = get();
  if (drafts[id]?.unsent?.some(({ steer }) => steer?.id === item.id)) return;
  if (isInQueue(open[id].queue, turn.id, item)) return;
  const giveBack = () => returnMessage(id, turn, item);
  if (isAnsweredFor(id, item, giveBack)) return;
  if (item.state === "returned" || !isInBox(id, item.prompt)) giveBack();
}

/** The one place that fills a box without a press on it: the user chose to edit a flagged
 *  message. Not before its turn has ended: until then a message that is sent waits in the
 *  queue, which the failed turn then pauses. The turn's own message goes there, else the
 *  newest steer; the rest stays above, and so does all when the box is taken. A window that
 *  only watches leaves the draft, which both share, to the one that drives. */
function turnEnded(
  id: string,
  event: Extract<PageEvent, { kind: "turnEnded" }>,
  before: Snapshot | undefined,
) {
  // Nothing comes back from a turn without one of these, and a session can hold many items.
  if (event.withheld !== "flagged" && !event.takenBack) return;
  const isIt = (one: Turn) => one.id === event.turnId;
  const session = get().open[id];
  if (!session || session.heldElsewhere) return;
  const { turns } = session;
  const turn = turns.find(isIt);
  const was = before?.turns.find(isIt);
  if (!turn || !was || was.outcome !== undefined) return;
  // A turn of Claude's own has the mark and no words: what it answered are steers.
  const isOwn = event.takenBack === true && hasContent(asTyped(turn.prompt));
  if (isOwn && !isInBox(id, turn.prompt)) returnMessage(id, turn);
  const steers = takenBackIn(turns, turn.id);
  for (const { of, item } of steers) returnSteer(id, of, item);
  const ids = isOwn ? [turn.id] : steers.map(({ item }) => item.id);
  const row = get().drafts[id]?.unsent?.findLast(
    ({ steer }) => steer && ids.includes(steer.id),
  );
  if (!row || !isBoxFree(id)) return;
  editUnsent(id, row.id);
  patchBox(id, { warned: null });
  say(id, FLAGGED_CAME_BACK);
  filledAt.set(id, { at: Date.now(), content: draftAt(id) });
}

/** The steers taken back that this turn read, whichever turn they stand in. */
const takenBackIn = (turns: Turn[], turnId: string) =>
  turns.flatMap((of) =>
    of.items.flatMap((item) =>
      item.type === "steer" &&
      item.state === "takenBack" &&
      (item.readIn ?? of.id) === turnId
        ? [{ of, item }]
        : [],
    ),
  );

/** The row above the box of a message that came back, made again when it isn't there: it came
 *  back while its session wasn't open, or the user removed it. One that was in the box since has
 *  lost its id and is known by what it says. Without `item` it is the turn's own message.
 *  Null = the box holds it. */
export function rowOfReturned(
  id: string,
  turnId: string,
  item?: Steer,
): string | null {
  const find = (isIt: (row: Unsent) => boolean) =>
    get().drafts[id]?.unsent?.find(isIt)?.id;
  const hasId = ({ steer }: Unsent) => steer?.id === (item?.id ?? turnId);
  const there = find(hasId);
  if (there !== undefined) return there;
  const turn = get().open[id]?.turns.find((one) => one.id === turnId);
  if (!turn) return null;
  const { prompt } = item ?? turn;
  if (isInBox(id, prompt)) return null;
  const typed = asTyped(prompt);
  const same = find((row) => isSamePrompt(row, typed));
  if (same !== undefined) return same;
  returnMessage(id, turn, item);
  return find(hasId) ?? null;
}

/** Puts a steer, or without one the turn's own message, above the box. Its files are the
 *  session's already, whatever draft it is sent from. */
function returnMessage(id: string, turn: Turn, item?: Steer) {
  if (item) cameBack.add(item.id);
  const isUnread = item?.state === "returned";
  const isStopped =
    get().open[id]?.phase === "stopping" || turn.outcome === "stopped";
  const unread = isStopped ? "stopped" : "unread";
  returnDraft(
    id,
    { id: draftIdOf(id), ...asTyped((item ?? turn).prompt) },
    {
      why: isUnread ? unread : "flagged",
      steer: { id: (item ?? turn).id, agent: turn.agent },
    },
  );
}

/** Moves what is in the box above it. */
export function setAside(key: DraftKey, row: RowOf) {
  const taken = takeDraft(key);
  if (taken) returnDraft(key, taken, row);
}

/** The same for its text alone: the files, comments and context stay. */
export function setTextAside(key: DraftKey, row: RowOf) {
  const taken = takeText(key);
  if (taken) returnDraft(key, taken, row);
}

/** Takes a text off those above the box; null when it is gone. */
export function takeUnsent(key: DraftKey, id: string): Unsent | null {
  const draft = draftAt(key);
  const row = draft.unsent?.find((one) => one.id === id);
  if (!row) return null;
  const left = draft.unsent?.filter((one) => one !== row);
  putDraft(key, patchDraft(draft, { unsent: left?.length ? left : undefined }));
  return row;
}

/** Puts one of them into the box; what was there takes its place above it. */
export function editUnsent(key: DraftKey, id: string) {
  const row = takeUnsent(key, id);
  if (!row) return;
  setAside(key, { why: "replaced" });
  const { draftId, text, attachments, comments, context } = row;
  putDraft(key, {
    ...draftAt(key),
    // Its files are staged under it.
    id: draftId,
    seedText: undefined,
    text,
    attachments,
    comments,
    context,
  });
}

/** The repositories that moved, in order. */
const moves: { from: DraftKey; to: DraftKey }[] = [];

/** Captured before a wait: answers where the draft that was at `key` is by then. */
export function followDraft(key: DraftKey): () => DraftKey {
  const since = moves.length;
  return () =>
    moves
      .slice(since)
      .reduce((at, { from, to }) => (at === from ? to : at), key);
}

export function seedNewDraft(repoPath: string, seed: DraftSeed) {
  const key = newDraftKey(repoPath);
  const draft = draftAt(key);
  // What was picked for the work before, and what was said about it, ends with that.
  if (fillsBox(draft, seed)) forgetReferences(key);
  putDraft(key, patchDraft(seedDraft(draft, seed), {}));
}

/** A repository moved: its unsent draft, its selection and its sessions follow. Answers
 *  the sessions that still name the old folder; the backend gives no reason. */
export function relocateRepo(from: string, to: string): Promise<string[]> {
  const [fromKey, toKey] = [newDraftKey(from), newDraftKey(to)];
  moves.push({ from: fromKey, to: toKey });
  // What another window wrote there comes along.
  draftStorage.flush();
  joinShared(fromKey);
  joinShared(toKey);
  const { [fromKey]: moved, [toKey]: there } = get().drafts;
  if (moved) putDraft(toKey, there ? mergeDrafts(moved, there) : moved);
  putDraft(fromKey, null);
  stagingIds.delete(fromKey);
  const id = remembered.get(from);
  if (id !== undefined) {
    remembered.delete(from);
    if (!remembered.has(to)) remembered.set(to, id);
  }
  return relocateSessions(from, to);
}

// ---------------------------------------------------------------- answered requests

/** Remembers that a request was answered from here until its session closes it. Answers
 *  how to forget that again when the answer reached nobody. */
export function noteAnswered(id: string, requestId: string): () => void {
  const isOpen = (one: string) =>
    get().open[id]?.requests.some((request) => request.id === one);
  const change = (next: (before: string[]) => string[]) =>
    set((s) => ({
      answered: { ...s.answered, [id]: next(s.answered[id] ?? []) },
    }));
  change((before) => [...before.filter(isOpen), requestId]);
  return () => change((before) => before.filter((one) => one !== requestId));
}

// ---------------------------------------------------------------- hooks

/** The draft, or one frozen empty draft when there is none. */
export function useDraft(key: DraftKey): Draft {
  return useAgentStore((s) => s.drafts[key] ?? EMPTY_DRAFT);
}

export function useSessionGroups(repoPath: string): SessionGroup[] {
  const summaries = useAgentStore((s) => s.summaries);
  const now = useRelativeNow();
  const daysOf = useTidyDays();
  return useMemo(
    () => groupsFor(summaries, repoPath, now, daysOf),
    [summaries, repoPath, now, daysOf],
  );
}

/** How many sessions wait for the user. Counts what is there: the app starts the watch. */
export function useNeedsYouCount(repoPath: string): number {
  const now = useRelativeNow();
  return useAgentStore((s) => needsYouCount(s.summaries, repoPath, now));
}
