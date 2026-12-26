// What the page does with schedules. The list itself comes with the watch, whole after
// every change, so nothing here writes to it.
import { toast } from "sonner";
import { create } from "zustand";
import { changeSchedule, createSchedule } from "@/features/agent/api";
import { boxAt, say } from "@/features/agent/composer/pending";
import {
  firstRun,
  isPassed,
  mergePicks,
  stricter,
  whenOf,
} from "@/features/agent/composer/start-choices";
import type { Schedule, ScheduleOp } from "@/features/agent/contract";
import {
  nameOfText,
  SCHEDULE_HOLD,
  SCHEDULES_IN_DOUBT,
  scheduledText,
} from "@/features/agent/words/schedule";
import { presentError } from "@/lib/error-summary";
import { loadSettings } from "@/lib/settings/api";
import { type SettingsDoubt, settingsDoubt } from "@/lib/settings/trust";
import { useUiStore } from "@/lib/stores/ui";
import { toastComposedError, toastError } from "@/lib/toast";
import { inRepo, isAgentShown } from "./actions";
import { hasContent, newDraftKey, promptOf } from "./drafts";
import { followDraft, takeDraft, useAgentStore } from "./index";
import type { PickedWhen, StartChoices } from "./types";

const { getState: get } = useAgentStore;

type Write = "create" | ScheduleOp["op"];
/** What is on its way to the engine: the drafts by key, the runs by schedule, and the
 *  other changes by `changeKey`. */
const useWrites = create<Record<string, Write>>()(() => ({}));
const isRunning = (id: string) => id in useWrites.getState();
export const useWrite = (id: string): Write | undefined =>
  useWrites((s) => s[id]);
/** "Run now" answers only once its session began, and the engine takes a change meanwhile,
 *  so a schedule has two slots. */
const changeKey = (id: string) => `${id}/change`;
export const useChange = (id: string) =>
  useWrites((s) => s[changeKey(id)]) as
    | Exclude<ScheduleOp["op"], "runNow">
    | undefined;

async function whileWriting(
  id: string,
  kind: Write,
  write: () => Promise<unknown>,
) {
  useWrites.setState({ [id]: kind });
  try {
    await write();
  } finally {
    useWrites.setState(({ [id]: _, ...others }) => others, true);
  }
}

/** A repository's schedules, the newest first: that one was just made in the form above
 *  them, and none changes its place when its next time does. */
export function useSchedules(repoPath: string): Schedule[] {
  const schedules = useAgentStore((s) => s.schedules);
  return schedules
    .filter(({ input }) => input.repoPath === repoPath)
    .sort((a, b) => b.createdAt - a.createdAt);
}

/** The line that says when a new schedule starts, for as long as it stands under a box. */
let scheduled: { key: string; id: string; line: string } | null = null;

export function endScheduledLine() {
  if (!scheduled) return;
  const { key, line } = scheduled;
  scheduled = null;
  if (boxAt(key).notice === line) say(key, null);
}
useAgentStore.subscribe(({ schedules }, before) => {
  if (!scheduled || schedules === before.schedules) return;
  const find = (all: Schedule[]) => all.find(({ id }) => id === scheduled?.id);
  const [was, is] = [find(before.schedules), find(schedules)];
  // It says a time, so it goes with that too: a pause, another time, a run that began.
  const isOver = was && (!is || was.nextAt !== is.nextAt);
  if (is?.paused || isOver) endScheduledLine();
});

/** Makes a schedule of what is in the repository's box, which stays there until the engine
 *  has it. `written` is what is sent in place of what was typed. */
export async function schedule(
  repoPath: string,
  { when: _, compareWith: __, ...choices }: StartChoices,
  picked: PickedWhen,
  written?: string,
): Promise<boolean> {
  const key = newDraftKey(repoPath);
  const draft = get().drafts[key];
  const when = whenOf(picked);
  const now = Date.now();
  if (!draft || !hasContent(draft) || when === null || isRunning(key))
    return false;
  // The page looks at the clock only now and then.
  if (isPassed(when, now)) {
    say(key, SCHEDULE_HOLD.passed);
    return false;
  }
  const home = followDraft(key);
  const text = written ?? draft.text;
  const isAsPressed = () => {
    const at = get().drafts[home()];
    return (
      at !== undefined &&
      JSON.stringify(promptOf(at)) === JSON.stringify(promptOf(draft))
    );
  };
  const isSeen = () => isAgentShown(repoPath) && get().activeId === null;
  let id = "";
  let doubt: SettingsDoubt | null = null;
  try {
    await whileWriting(key, "create", async () => {
      id = await createSchedule({
        when,
        input: {
          ...choices,
          repoPath,
          prompt: { ...promptOf(draft), text },
          links: [],
        },
      });
      // While the box is still held, so that nothing typed meanwhile gets the answer's line.
      doubt = settingsDoubt(await loadSettings().catch(() => null));
    });
  } catch (error) {
    if (isSeen()) toastError(error);
    else
      toastComposedError({
        title: [
          `“${nameOfText(text)}” couldn't be scheduled.`,
          ...(isAsPressed()
            ? [`It is still in the box for a new session${inRepo(repoPath)}.`]
            : []),
          presentError(error).summary,
        ].join(" "),
        errors: [error],
      });
    return false;
  }
  if (isAsPressed()) takeDraft(home());
  get().setDraft(home(), ({ start }) => {
    if (!start) return {};
    // A time picked meanwhile is for the next one. "Never asks" is picked for each anew.
    const isDone = start.when === picked;
    return {
      start: stricter(isDone ? mergePicks(start, { when: undefined }) : start),
    };
  });
  // The list, which has it too, can come after the answer.
  const words = scheduledText(doubt ? undefined : firstRun(when, now), now);
  if (isSeen()) {
    say(home(), words);
    scheduled = { key: home(), id, line: words };
  } else {
    // Under the form the list says that itself.
    const paused = doubt ? ` ${SCHEDULES_IN_DOUBT[doubt]}` : "";
    toast.info(`“${nameOfText(text)}”: ${words}${paused}`);
  }
  return true;
}

/** Changes a schedule, one change at a time, or runs it. */
export async function changeOne(
  { id, input }: Schedule,
  op: ScheduleOp["op"],
): Promise<boolean> {
  const slot = op === "runNow" ? id : changeKey(id);
  if (isRunning(slot)) return false;
  try {
    await whileWriting(slot, op, () => changeSchedule(id, { op }));
    if (op === "runNow")
      toast.info(
        `Started “${nameOfText(input.prompt.text)}” in the background.`,
      );
    return true;
  } catch (error) {
    toastError(error);
    return false;
  }
}

/** The list that waits for the focus. It takes it once it is on screen. */
export const useListRequest = create<{ list: { repoPath: string } | null }>(
  () => ({ list: null }),
);
export const endListRequest = () => useListRequest.setState({ list: null });
useAgentStore.subscribe(({ activeId }) => {
  if (activeId !== null && useListRequest.getState().list) endListRequest();
});
useUiStore.subscribe(({ repoPath, repoTab, view }) => {
  const { list } = useListRequest.getState();
  if (!list) return;
  if (repoPath !== list.repoPath || repoTab !== "agent" || view !== "repo")
    endListRequest();
});

/** Shows the open repository's schedules, below its new-session form. */
export function showSchedules(repoPath: string) {
  get().setActive(null);
  useListRequest.setState({ list: { repoPath } });
}
