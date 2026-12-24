// A start from a commit that moves on: a pull request's head, or another session's newest
// one.
import { toast } from "sonner";
import {
  boxAt,
  say,
  startWaiting,
  stopWaiting,
  untilOff,
} from "@/features/agent/composer/pending";
import {
  pullOf,
  type StartPull,
  type StartSource,
  sourceOf,
} from "@/features/agent/composer/start-choices";
import { mergePicks } from "@/features/agent/composer/use-start";
import type { NewWorkspace } from "@/features/agent/contract";
import {
  type Draft,
  type DraftKey,
  newDraftKey,
  type StartChoices,
  useAgentStore,
} from "@/features/agent/store";
import {
  inRepo,
  isAgentShown,
  pressHere,
} from "@/features/agent/store/actions";
import { followDraft } from "@/features/agent/store/index";
import { presentError } from "@/lib/error-summary";
import { fetchPrHead } from "@/lib/git/api";
import { toastComposedError } from "@/lib/toast";
import { newestCommit } from "./start-from-plan";

const STOPPED = "Start stopped.";

/** The places that a start used, and took out of the draft. */
const usedUp = new WeakSet<NewWorkspace>();

/** The head's commit of now. Null = it couldn't be fetched, which is said after `failed`;
 *  undefined = its chip was taken off meanwhile. `begins` stands under the box for as
 *  long as it takes. */
async function fetchHead(
  repoPath: string,
  { number, ref, lens }: StartPull,
  { begins, failed }: { begins: string; failed: () => string },
): Promise<string | null | undefined> {
  const key = newDraftKey(repoPath);
  const fetches = () => boxAt(key).references.filter((one) => one.fetches);
  // The last one picked is the start.
  for (const { id } of fetches()) stopWaiting(key, "references", id);
  // The same number can be fetched twice, and mean two pull requests under two lenses.
  const id = `start:${crypto.randomUUID()}`;
  startWaiting(key, "references", { id, label: ref, lens, fetches: true });
  say(key, begins);
  try {
    // One that is off decides nothing any more, however it ends.
    return await Promise.race([
      fetchPrHead(repoPath, number, lens).then(({ commit }) => commit),
      untilOff(key, "references", id).then(() => undefined),
    ]);
  } catch (error) {
    toastComposedError({
      title: `${failed()} ${presentError(error).summary}`,
      errors: [error],
    });
    return null;
  } finally {
    stopWaiting(key, "references", id);
    if (boxAt(key).notice === begins && fetches().length === 0) say(key, null);
  }
}

/** What was said about something else meanwhile stays. Only a session that edits and
 *  starts now gets the place, so the line follows both picks for as long as it stands, and
 *  goes with the place. */
function sayFetched(key: DraftKey, ref: string, place: NewWorkspace) {
  const { notice } = boxAt(key);
  if (notice !== null && notice !== STOPPED) return;
  const { getState, subscribe } = useAgentStore;
  const text = () => {
    const { access = "edit", when } = getState().drafts[key]?.start ?? {};
    return access === "edit" && !when
      ? `${ref} is fetched. The session starts from its newest commit.`
      : `${ref} is fetched.`;
  };
  let said = text();
  say(key, said);
  const stop = subscribe(() => {
    if (boxAt(key).notice !== said) {
      stop();
      return;
    }
    if (getState().drafts[key]?.start?.workspace !== place) {
      stop();
      say(key, null);
      return;
    }
    said = text();
    say(key, said);
  });
}

const isSameMessage = (a: Draft | undefined, b: Draft | undefined): boolean =>
  a?.text === b?.text &&
  JSON.stringify(a?.context) === JSON.stringify(b?.context);

/** Takes the pull request picked in a repository's new-session form. */
export const startFromPull =
  (repoPath: string) =>
  async (pull: StartPull): Promise<void> => {
    const key = newDraftKey(repoPath);
    const { setDraft } = useAgentStore.getState();
    setDraft(key, ({ start }) => ({ start: { ...start, access: "edit" } }));
    const placeOf = () =>
      useAgentStore.getState().drafts[key]?.start?.workspace;
    const before = placeOf();
    const from = await fetchHead(repoPath, pull, {
      begins: `Fetching ${pull.ref}.`,
      failed: () =>
        `${pull.ref} couldn't be fetched, so the session won't start from it.`,
    });
    if (!from) return;
    // Another place picked meanwhile is the later word. One that is gone because the session
    // before this one took it is no pick.
    const place = placeOf();
    const wasUsed = place === undefined && before && usedUp.has(before);
    if (place !== before && !wasUsed) return;
    const workspace = { mode: "worktree" as const, from, pull };
    setDraft(key, ({ start }) => ({ start: { ...start, workspace } }));
    sayFetched(key, pull.ref, workspace);
  };

type Run = (
  choices: StartChoices,
  /** Whether the user is still where they pressed. */
  stillHere?: () => boolean,
) => Promise<boolean>;

/** Runs a start from a commit. One that worked uses the place up. */
async function runFrom(
  key: DraftKey,
  choices: StartChoices,
  from: string,
  run: Run,
  stillHere: () => boolean,
): Promise<boolean> {
  const home = followDraft(key);
  const workspace = { mode: "worktree" as const, from };
  if (!(await run({ ...choices, workspace }, stillHere))) return false;
  const { drafts, setDraft } = useAgentStore.getState();
  const start = drafts[home()]?.start;
  // The same one picked again is for the next session.
  if (start?.workspace === choices.workspace) {
    usedUp.add(choices.workspace);
    setDraft(home(), { start: mergePicks(start, { workspace: undefined }) });
  }
  return true;
}

/** The boxes whose start still reads a session's newest commit: a second press is part of
 *  the first. */
const reading = new Set<DraftKey>();

/** The session can have gone on since the pick. When its branch went with it, git still has
 *  the picked commit. */
async function runFromSession(
  repoPath: string,
  choices: StartChoices,
  source: StartSource,
  run: Run,
  isRow: boolean,
  pressed?: () => boolean,
): Promise<boolean> {
  const { workspace } = choices;
  const key = newDraftKey(repoPath);
  if (workspace.mode !== "worktree" || reading.has(key)) return false;
  const draftNow = () => useAgentStore.getState().drafts[key];
  const before = draftNow();
  const stillHere = pressed ?? pressHere();
  reading.add(key);
  const from = await newestCommit(repoPath, source)
    .catch(() => workspace.from)
    .finally(() => reading.delete(key));
  if (draftNow() !== before) {
    say(
      key,
      `You changed this before it started. Press ${isRow ? "Send again" : "Start again"}.`,
    );
    return false;
  }
  return runFrom(key, choices, from, run, stillHere);
}

/** Runs a start. One from a pull request first fetches its head again: that can have moved
 *  since the pick, and nothing keeps a fetched commit from git's cleanup. A start that
 *  worked uses the pull request up. */
export async function withNewestHead(
  repoPath: string,
  choices: StartChoices,
  run: Run,
  {
    rowId,
    pressed,
  }: {
    /** The text above the box that is sent. Absent = what is in the box. */
    rowId?: string;
    /** `pressHere`'s answer, from a caller that waited since the press. */
    pressed?: () => boolean;
  } = {},
): Promise<boolean> {
  const pull = pullOf(choices.workspace);
  const source = sourceOf(choices.workspace);
  if (source)
    return runFromSession(
      repoPath,
      choices,
      source,
      run,
      rowId !== undefined,
      pressed,
    );
  if (!pull) return run(choices, pressed);
  const key = newDraftKey(repoPath);
  const draftNow = () => useAgentStore.getState().drafts[key];
  const before = draftNow();
  const stillHere = pressed ?? pressHere();
  // Also for a user who left and came back.
  const isSeen = () =>
    isAgentShown(repoPath) && useAgentStore.getState().activeId === null;
  const isThere = () => {
    const now = draftNow();
    return rowId === undefined
      ? isSameMessage(now, before)
      : now?.unsent?.some(({ id }) => id === rowId);
  };
  /** Where the message is, or nothing when that place holds it no more. */
  const whereIsIt = () => {
    const at = rowId === undefined ? "in" : "above";
    return isThere()
      ? [
          `Your message is still ${at} the box for a new session${inRepo(repoPath)}.`,
        ]
      : [];
  };
  const from = await fetchHead(repoPath, pull, {
    begins: `Fetching the newest commit of ${pull.ref}. The session starts after that.`,
    failed: () =>
      [
        `${pull.ref} couldn't be fetched, so no session started.`,
        ...(isSeen() ? [] : whereIsIt()),
      ].join(" "),
  });
  if (from === undefined) {
    say(key, STOPPED);
    if (!isSeen())
      toast.info(
        [`The start from ${pull.ref} stopped.`, ...whereIsIt()].join(" "),
      );
  }
  if (!from) return false;
  if (draftNow() !== before) {
    const press = rowId === undefined ? "Start again" : "Send again";
    say(
      key,
      // A text that was taken off took its button along, and a time picked meanwhile makes
      // it another one.
      (rowId === undefined || isThere()) && !draftNow()?.start?.when
        ? `You changed this while ${pull.ref} was fetched. Press ${press}.`
        : `You changed this while ${pull.ref} was fetched, so it didn't start.`,
    );
    if (!isSeen())
      toast.info(
        [
          `You changed the new session while ${pull.ref} was fetched, so it didn't start.`,
          ...whereIsIt(),
        ].join(" "),
      );
    return false;
  }
  return runFrom(key, choices, from, run, stillHere);
}
