import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isAbsolutePath } from "@/lib/git/worktree-default-path";
import { isMoment } from "@/lib/outside-order";
import type {
  NotificationClick,
  NotificationTarget,
} from "@/lib/stores/notifications";
import { isRepoTab } from "@/lib/stores/ui";
import { invoke } from "@/lib/tauri/invoke";

/** Shows a notification through the app's own Windows sender. False when this build or
 *  system has none; rejects when Windows refused it. */
export const showOsNotification = (
  title: string,
  body?: string,
  click?: NotificationClick,
) =>
  invoke<boolean>("os_notification_show", {
    title,
    body: body ?? null,
    click: click ?? null,
  });

/** The clicks waiting in the backend, oldest first, each with the moment it was made;
 *  reading clears them. Each left the process and came back, so its `click` goes through
 *  {@link readOsClick}. One without a readable moment is skipped. */
export async function takeOsClicks(): Promise<
  { at: number; click: unknown }[]
> {
  const taken = await invoke<unknown>("os_notification_take_clicks");
  if (!Array.isArray(taken)) return [];
  return taken.flatMap((item: unknown) => {
    if (typeof item !== "object" || item === null) return [];
    const { clickedAt, click } = item as Record<string, unknown>;
    return isMoment(clickedAt) ? [{ at: clickedAt, click }] : [];
  });
}

/** Calls `cb` when a click starts waiting for {@link takeOsClicks}. */
export const onOsClickWaiting = (cb: () => void): Promise<UnlistenFn> =>
  listen("os-notification-click", cb);

const isText = (v: unknown, max: number, min = 1): v is string =>
  typeof v === "string" &&
  v.length >= min &&
  v.length <= max &&
  !/\p{Cc}/u.test(v);

const isPath = (v: unknown): v is string =>
  isText(v, 4_096) && isAbsolutePath(v, true);

/** A pull request's or review's descriptive string: may be empty. */
const isLabel = (v: unknown): v is string => isText(v, 300, 0);

const isId = (v: unknown): v is string => isText(v, 200);

const absentOr = <T>(
  v: unknown,
  check: (v: unknown) => v is T,
): v is T | undefined => v === undefined || check(v);

const isLens = (v: unknown): v is "origin" | "upstream" =>
  v === "origin" || v === "upstream";

type Fields = Record<string, unknown>;

/** `T` with every key present, an optional one's value possibly undefined. */
type EveryKey<T> = { [K in keyof Required<T>]: T[K] };

/** Total over the target types and their fields, so a target added without a reader, or a
 *  field its reader leaves out, fails to compile. Each answers a new object of checked
 *  fields, or null when any of them is wrong. */
const TARGET_READERS: {
  [T in NotificationTarget["type"]]: (
    t: Fields,
  ) => EveryKey<Extract<NotificationTarget, { type: T }>> | null;
} = {
  pr: ({ kind, ref, lens, upstreamProject, reviewId }) => {
    if (kind !== "remote" && kind !== "local") return null;
    if (!isId(ref) || (kind === "remote" && !/^[1-9]\d{0,9}$/.test(ref)))
      return null;
    if (
      !absentOr(lens, isLens) ||
      !absentOr(upstreamProject, isLabel) ||
      !absentOr(reviewId, isLabel)
    )
      return null;
    return { type: "pr", kind, ref, lens, upstreamProject, reviewId };
  },
  run: ({ runId }) =>
    typeof runId === "number" && Number.isSafeInteger(runId) && runId > 0
      ? { type: "run", runId }
      : null,
  "automation-result": ({ id }) =>
    isId(id) ? { type: "automation-result", id } : null,
  agent: ({ sessionId }) =>
    absentOr(sessionId, isId) ? { type: "agent", sessionId } : null,
  repo: ({ tab }) => (absentOr(tab, isRepoTab) ? { type: "repo", tab } : null),
};

function readTarget(x: unknown): NotificationTarget | null {
  if (typeof x !== "object" || x === null) return null;
  const t = x as Fields;
  return typeof t.type === "string" && Object.hasOwn(TARGET_READERS, t.type)
    ? TARGET_READERS[t.type as NotificationTarget["type"]](t)
    : null;
}

/** Reads back a click our Windows sender handed out. Any program running as the user can
 *  send one, so it is a new object of checked fields only, or null when any present field
 *  is wrong. Whether its folder may be opened is `openNotification`'s `knownOnly`. */
export function readOsClick(x: unknown): EveryKey<NotificationClick> | null {
  if (typeof x !== "object" || x === null) return null;
  const { id, kind, repoPath, repoName, repoId, target } = x as Fields;
  if (
    !isText(kind, 64) ||
    !isPath(repoPath) ||
    !isLabel(repoName) ||
    !absentOr(id, isId) ||
    !absentOr(repoId, isPath)
  )
    return null;
  const read = target === undefined ? undefined : readTarget(target);
  if (read === null) return null;
  return { id, kind, target: read, repoPath, repoName, repoId };
}
