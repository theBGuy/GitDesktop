// Where a new session runs when the user picked no place for it: as Settings says, and never
// by the default of a file that couldn't be read.
import { toast } from "sonner";
import type { Isolation } from "@/features/agent/contract";
import {
  newDraftKey,
  type StartChoices,
  useAgentStore,
} from "@/features/agent/store";
import {
  inRepo,
  isAgentShown,
  type pressHere,
} from "@/features/agent/store/actions";
import { type AppSettings, readAgentIsolation } from "@/lib/settings/api";
import { useSettingsFile } from "@/lib/settings/file-state";
import { boxAt, say, sayHold } from "./pending";

export const PLACE_UNREADABLE =
  "GitDesktop couldn't read your settings, so it doesn't know where sessions should run. Try again, or choose where this one runs.";
export const PLACE_LOST =
  "Your settings file was empty or damaged, so GitDesktop went back to its default settings. Choose where this session runs.";
const PLACE_CORRECTED = {
  container:
    "Your settings say that sessions run in a container. Check where this one runs, then start it.",
  host: "Your settings say that sessions run on this computer. Check where this one runs, then start it.",
} as const;

export const settingsPlace = (
  settings: Pick<AppSettings, "agentIsolation"> | undefined,
): "host" | "container" =>
  settings?.agentIsolation === "container" ? "container" : "host";

/** Whether Settings decides where it runs: no place is picked, and it edits. One that only
 *  reads runs on this computer whatever Settings says. */
export const followsSettings = ({
  access = "edit",
  isolation,
}: Partial<StartChoices> = {}): boolean =>
  access === "edit" && isolation === undefined;

/** Why nobody can say where Settings wants a session to run; null when somebody can. */
const reasonOf = ({
  isLost,
  isUnreadable,
}: ReturnType<typeof useSettingsFile.getState>): string | null => {
  if (isUnreadable) return PLACE_UNREADABLE;
  return isLost ? PLACE_LOST : null;
};
export const usePlaceUnknown = () => useSettingsFile(reasonOf);

/** The places being checked: a second press is part of the first. */
const checking = new Set<string>();

/** Reads settings.json again for a place that nobody picked, and says it when that isn't the
 *  place the form `shows`. True = it is, or the user picked one meanwhile. `refresh` reads
 *  the settings again for the whole page. */
export async function checkPlace(
  repoPath: string,
  shows: Isolation,
  refresh: () => Promise<unknown>,
): Promise<boolean> {
  const key = newDraftKey(repoPath);
  if (checking.has(key)) return false;
  checking.add(key);
  const { isUnreadable } = useSettingsFile.getState();
  try {
    const setting = await readAgentIsolation();
    const place = setting && settingsPlace({ agentIsolation: setting });
    // Also when the form says why, so that it shows the right place from then on. After a
    // file that couldn't be read, the page can stand on defaults in more than the place.
    if (place !== null && (isUnreadable || place !== shows)) await refresh();
    if (!followsSettings(useAgentStore.getState().drafts[key]?.start))
      return true;
    if (place === shows) return true;
    const why = place === null ? null : PLACE_CORRECTED[place];
    if (why !== null) say(key, why);
    const text = why ?? reasonOf(useSettingsFile.getState());
    if (why === null && text !== null) sayHold(key, text);
    const isSeen =
      isAgentShown(repoPath) && useAgentStore.getState().activeId === null;
    if (!isSeen && text !== null)
      toast.info(
        `${text} Nothing started${inRepo(repoPath)}, and your message is still there.`,
      );
    return false;
  } finally {
    checking.delete(key);
  }
}

/** Runs a start whose place nobody picked only in the place that settings.json names now.
 *  `press` = `pressHere`, for a run that opens its session; `changed` is said when the form
 *  is another one by then. */
export async function inPlace(
  repoPath: string,
  shows: Isolation,
  refresh: () => Promise<unknown>,
  { press, changed }: { press?: typeof pressHere; changed: string },
  run: (stillHere?: () => boolean) => Promise<boolean>,
): Promise<boolean> {
  const key = newDraftKey(repoPath);
  const draftNow = () => useAgentStore.getState().drafts[key];
  const before = draftNow();
  if (!followsSettings(before?.start)) return run();
  const stillHere = press?.();
  if (!(await checkPlace(repoPath, shows, refresh))) return false;
  if (draftNow() !== before) {
    say(key, changed);
    return false;
  }
  return run(stillHere);
}

/** The user looked at the place, so it needs no check any more. */
export function endCorrected(repoPath: string) {
  const key = newDraftKey(repoPath);
  const { notice } = boxAt(key);
  if (Object.values<string | null>(PLACE_CORRECTED).includes(notice))
    say(key, null);
}
