import { toast } from "sonner";
import { create } from "zustand";
import type { RemoteLens } from "@/lib/git/types";
import { sameOpenCheckout } from "@/lib/git/worktree-default-path";
import { memoizedStoreLoader } from "@/lib/plugin-store";
import { type RepoTab, useUiStore } from "@/lib/stores/ui";

/** Semantic tone for a notification's glyph — paired with an icon + word in the
 *  UI so state never rides on color alone (WCAG AA). */
export type NotificationTone =
  "success" | "warning" | "danger" | "info" | "merged" | "neutral";

/** Every event kind an emitter may push. Closed on the WRITE side only, so a
 *  typo'd kind fails to compile instead of rendering a fallback glyph forever;
 *  {@link AppNotification.kind} stays `string` because a hydrated row can carry a
 *  kind minted by an older build. */
export type NotificationKind =
  | "review-ready"
  | "review-posted"
  | "review-failed"
  | "review-requested"
  | "checks-passed"
  | "checks-failed"
  | "ci-run"
  | "pr-opened"
  | "pr-merged"
  | "pr-closed"
  | "pr-create-failed"
  | "pr-approved"
  | "pr-changes-requested"
  | "pr-review"
  | "pr-comment"
  | "agent-done"
  | "agent-needs-you"
  | "research-done"
  | "plan-done";

/** The kinds minted by AI producers. The activity dock's render filter and the
 *  OS-ping gates both read this set, so a new AI producer can't drift out of the
 *  Hide-AI story. `review-requested` is deliberately absent — it is a forge event
 *  (a human asked you to review), not AI output. Widened to `string` on read
 *  because {@link AppNotification.kind} is untrusted: an unlisted kind shows.
 *  Kind never implies source: `review-ready`/`review-failed` are minted by BOTH the
 *  manual-review store and the automation runner under different sources, so every
 *  emit site declares its source explicitly. */
export const AI_NOTIFICATION_KINDS: ReadonlySet<string> =
  new Set<NotificationKind>([
    "review-ready",
    "review-posted",
    "review-failed",
    "agent-done",
    "agent-needs-you",
    "research-done",
    "plan-done",
  ]);

/** How clicking a notification routes. Data only — the surface maps it to the UI
 *  store's atomic navigation actions, so this module stays free of view logic. */
export type NotificationTarget =
  | {
      type: "pr";
      kind: "remote" | "local";
      ref: string;
      /** The origin|upstream lens the event happened under — a fork's two lenses
       *  surface DIFFERENT pull requests at the same `ref`, so without it the
       *  click-through lands on whichever lens the repo currently sits on.
       *  Absent on rows persisted before this field existed; a consumer narrows
       *  the hydrated value rather than trusting it. */
      lens?: RemoteLens;
      /** The upstream pull request's project, "owner/name": an AI review gives it from
       *  its start, the emit gate fills it otherwise. Absent when unread, without an
       *  `upstream` remote and on older rows. Narrowed on read, as `lens` is. */
      upstreamProject?: string;
      /** The review the event is about (a GitHub `PRR_` node id), so the landing
       *  view can scroll to that review's card. Absent for non-review events and
       *  off GitHub. */
      reviewId?: string;
    }
  | { type: "run"; runId: number }
  | {
      type: "automation-result";
      /** Persisted AutomationRunResult id — opens the app-root result dialog. */
      id: string;
    }
  | {
      type: "agent";
      /** The session to open. Absent on the rows of older versions, which open the tab;
       *  a hydrated row is untrusted, so a reader checks that it is a string. */
      sessionId?: string;
    }
  | {
      type: "repo";
      /** The tab to land on; absent leaves the user's current tab. Narrowed with
       *  `isRepoTab` on read, since a hydrated row is untrusted. */
      tab?: RepoTab;
    };

/** One terminal, notification-worthy event. Cross-repo: `repoName` is shown on
 *  the row and the target navigates (switching repos when needed). */
export interface AppNotification {
  id: string;
  /** Event kind — drives the glyph in the surface (see `notificationGlyph`).
   *  Deliberately `string`, not {@link NotificationKind}: hydrated rows are
   *  untrusted and an older build's kind must still render. */
  kind: string;
  tone: NotificationTone;
  title: string;
  subtitle?: string;
  /** Full text behind a one-line `subtitle` (a failure's whole reason): the row's
   *  hover title and its button's accessible description. The persisted row can be
   *  its only durable copy. Absent on rows persisted before this field existed. */
  detail?: string;
  /** Epoch ms. */
  ts: number;
  read: boolean;
  repoPath: string;
  repoName: string;
  /** The repo's worktree-stable identity key (its common git dir). A pull request
   *  review, automated ones included, reads it as the work begins; else it is what git
   *  answered at emit time, an enclosing repository's answer refused while another
   *  identity was still known, else the last one known. An automation result's row
   *  carries the memoized key its result is saved under. `repoPath` is one CHECKOUT, so
   *  a removed worktree leaves it dangling; this key survives that and lets a click
   *  resolve some live checkout of the same repository. Absent on rows emitted before
   *  the field existed, and omitted when nothing named an identity (the raw path would
   *  read as one that matches nothing) or git named a new one for a folder whose root
   *  couldn't be read. */
  repoId?: string;
  /** Author login for events that know one (e.g. a newly-opened PR) — shown with
   *  a small avatar on the row. Optional: most events have no author in scope. */
  authorLogin?: string;
  /** The author's real avatar URL when the emit site carries one (GitLab/Bitbucket
   *  supply one directly). When absent the avatar resolves from the login against
   *  {@link authorGhHost}, or falls back to initials when neither is known. */
  authorAvatarUrl?: string;
  /** The GitHub host of THIS notification's repo, captured at emit time (e.g.
   *  "github.com"), so a login-derived / bot avatar resolves against the row's own
   *  repo host — never the active repo's, since the inbox is global. Unset for
   *  non-GitHub providers, where a login isn't avatar-derivable. */
  authorGhHost?: string;
  target?: NotificationTarget;
  /** Inline action rendered on the row (e.g. Re-run). MEMORY-ONLY: never
   *  persisted — stripped before every disk write and on hydrate — so a
   *  restart degrades the row to navigate-only rather than a dead button. */
  action?: { label: string; run: () => void };
  /** Collapses accidental double-fires of the same transition (a re-render or a
   *  poll seam) within a short window — NOT persisted-across-restart dedup. */
  dedupeKey?: string;
}

/** What opening a notification needs, whether the click lands on its inbox row or
 *  on the OS notification, whose own payload carries this: the in-app channel can
 *  be off while the OS one is on, so there may be no row to look up. */
export interface NotificationClick {
  /** The inbox row's id; absent when no row was delivered. */
  id?: string;
  kind: string;
  target?: NotificationTarget;
  repoPath: string;
  repoName: string;
  /** See {@link AppNotification.repoId}. */
  repoId?: string;
}

/** Keep the history bounded — oldest drop out (even if unread; the count is a
 *  "recent activity" window, not an audit log). */
const CAP = 50;
const STORE_KEY = "items";
/** A repeated identical event inside this window is treated as a double-fire. */
export const DEDUPE_WINDOW_MS = 8_000;

/** The valid tones — used to coerce a corrupt/older on-disk `tone` to a safe
 *  default so the glyph never renders uncolored. */
const TONES: ReadonlySet<string> = new Set<NotificationTone>([
  "success",
  "warning",
  "danger",
  "info",
  "merged",
  "neutral",
]);

// ---- Persistence (tauri-store; survives restart) ---------------------------
// A single global list (the inbox spans repos), unlike the per-repo local-PR
// store. autoSave flushes on a ~100ms debounce, which is fine here: a lost
// notification on a hard crash is acceptable, and there is no cross-write race
// (one window owns its own inbox; a second window keeps its own copy — an
// accepted v1 limit, matching the settings store's cross-window caveat).
const getStore = memoizedStoreLoader("notifications.json");

/** Shape-guard a value read back from disk — external/older files must never
 *  crash hydration; a malformed entry is simply dropped. */
function isValidNotification(x: unknown): x is AppNotification {
  if (typeof x !== "object" || x === null) return false;
  const n = x as Record<string, unknown>;
  return (
    typeof n.id === "string" &&
    typeof n.kind === "string" &&
    typeof n.title === "string" &&
    typeof n.ts === "number" &&
    typeof n.read === "boolean" &&
    typeof n.repoPath === "string" &&
    typeof n.repoName === "string" &&
    // Optional string fields: absent entries stay valid (old files keep
    // loading); present ones must be strings. `subtitle` renders as a React
    // child, so a non-string here would crash the row.
    (n.subtitle === undefined || typeof n.subtitle === "string") &&
    (n.detail === undefined || typeof n.detail === "string") &&
    (n.repoId === undefined || typeof n.repoId === "string") &&
    (n.authorLogin === undefined || typeof n.authorLogin === "string") &&
    (n.authorAvatarUrl === undefined ||
      typeof n.authorAvatarUrl === "string") &&
    (n.authorGhHost === undefined || typeof n.authorGhHost === "string")
  );
}

async function persist(items: AppNotification[]): Promise<void> {
  try {
    const store = await getStore();
    // Strip the in-memory `action` closure before it ever hits disk: JSON would
    // silently drop the function but keep the object (and its `label`), leaving a
    // dead button on reload. Memory-only by contract.
    await store.set(
      STORE_KEY,
      items.map(({ action: _action, ...rest }) => rest),
    );
  } catch {
    // best-effort — a failed persist must never break the work that fired it
  }
}

// ---- Reactive store --------------------------------------------------------
interface NotifState {
  items: AppNotification[];
  /** Whether the persisted inbox has been read in. Short-circuits
   *  {@link hydrateFromDisk}; it is NOT what gates the persist subscription, which
   *  awaits a RESOLVED read instead, so a failed one is retried rather than written
   *  over. */
  hydrated: boolean;
  hydrate: (items: AppNotification[]) => void;
  push: (n: AppNotification) => void;
  markRead: (id: string) => void;
  markAllRead: () => void;
  markManyRead: (ids: string[]) => void;
  remove: (id: string) => void;
  removeMany: (ids: string[]) => void;
  clearAll: () => void;
}

const useNotifStore = create<NotifState>()((set, get) => ({
  items: [],
  hydrated: false,
  hydrate: (items) =>
    // Any notifications pushed before hydration finished are newer than the
    // persisted ones — keep them ahead of the disk history rather than dropping
    // them by replacing the array.
    set((s) => ({
      items: [...s.items, ...items].slice(0, CAP),
      hydrated: true,
    })),
  push: (n) => set((s) => ({ items: [n, ...s.items].slice(0, CAP) })),
  markRead: (id) => get().markManyRead([id]),
  markAllRead: () =>
    set((s) =>
      s.items.some((i) => !i.read)
        ? { items: s.items.map((i) => (i.read ? i : { ...i, read: true })) }
        : {},
    ),
  // Both `*Many` variants keep `markAllRead`'s no-op-when-nothing-changes shape:
  // returning the same array skips the persist subscription's disk write.
  markManyRead: (ids) =>
    set((s) => {
      const wanted = new Set(ids);
      return s.items.some((i) => !i.read && wanted.has(i.id))
        ? {
            items: s.items.map((i) =>
              i.read || !wanted.has(i.id) ? i : { ...i, read: true },
            ),
          }
        : {};
    }),
  remove: (id) => get().removeMany([id]),
  removeMany: (ids) =>
    set((s) => {
      const wanted = new Set(ids);
      return s.items.some((i) => wanted.has(i.id))
        ? { items: s.items.filter((i) => !wanted.has(i.id)) }
        : {};
    }),
  clearAll: () => set((s) => (s.items.length > 0 ? { items: [] } : {})),
}));

/** Read the persisted inbox and merge it under whatever has been pushed already.
 *  REJECTS when the file can't be read, because the store's open does,
 *  leaving `hydrated` false — {@link persist} writes the WHOLE list, so hydrating as
 *  empty on a failed read would let the next push persist a near-empty inbox over
 *  history this process never read. An absent file is not a failure: `get` answers
 *  undefined, which reads as an empty (but successful) hydrate, and so does a damaged
 *  one, which the open has moved aside. */
let hydrating: Promise<void> | null = null;
function hydrateFromDisk(): Promise<void> {
  if (useNotifStore.getState().hydrated) return Promise.resolve();
  // Concurrent callers WAIT on the in-flight attempt rather than starting a second
  // read; cleared on settle so a FAILED attempt can be retried.
  hydrating ??= (async () => {
    const store = await getStore();
    const raw = (await store.get<unknown[]>(STORE_KEY)) ?? [];
    const clean = (Array.isArray(raw) ? raw.filter(isValidNotification) : [])
      // Coerce an out-of-enum tone (hand-edited / older file) to neutral so the
      // glyph is never left uncolored, AND drop any `action` key: it's memory-only,
      // so a hand-edited disk value must render as navigate-only, never a button.
      .map((n) => {
        const { action: _action, ...rest } = n;
        return TONES.has(rest.tone)
          ? rest
          : { ...rest, tone: "neutral" as const };
      })
      .slice(0, CAP);
    useNotifStore.getState().hydrate(clean);
  })().finally(() => {
    hydrating = null;
  });
  return hydrating;
}

// One write at a time: two in flight can reach the disk in either order, so an older
// inbox could be the one kept. Changes made during a write share the next one, which
// reads the list at its turn. `persist` swallows its own failure, so the loop always
// goes on, and `writing` clears in the same step that found nothing owed, so no change
// lands between the two.
let writing = false;
let owed = false;
async function persistLatest(): Promise<void> {
  owed = true;
  if (writing) return;
  writing = true;
  while (owed) {
    owed = false;
    await persist(useNotifStore.getState().items);
  }
  writing = false;
}

// Persist on every change; autoSave debounces the disk write. `hydrateFromDisk()` is
// the gate rather than the `hydrated` flag: it no-ops once hydrated, and otherwise
// re-attempts the read the module-load call may have lost to a transient failure, so a
// still-failing read writes nothing and leaves the file intact for the next push. A read
// that nothing was pushed ahead of isn't written back: the plugin answers it from
// memory, which can be older than a file another process has written since.
useNotifStore.subscribe((state, prev) => {
  if (state.items === prev.items) return;
  if (state.hydrated && !prev.hydrated && prev.items.length === 0) return;
  void hydrateFromDisk()
    .then(persistLatest)
    .catch(() => undefined);
});

// Hydrate once at module load, before any push can arrive. A failure is not terminal:
// the subscription above retries, so the inbox fills in on the next push.
void hydrateFromDisk().catch(() => undefined);

// ---- Public API ------------------------------------------------------------

/**
 * Record a terminal event in the notifications inbox. Fire-and-forget: callers
 * push alongside their existing OS-notification / toast, so the inbox captures
 * the event even when the window was focused (no OS notification fires there).
 * Pass a `dedupeKey` to collapse an accidental repeat of the SAME transition
 * within a few seconds (genuine later repeats — fail → pass → fail — still land,
 * since the window has elapsed). Answers the row's id, the existing row's when
 * the push was collapsed into it.
 */
export function pushNotification(input: {
  kind: NotificationKind;
  tone: NotificationTone;
  title: string;
  subtitle?: string;
  /** See {@link AppNotification.detail}. */
  detail?: string;
  repoPath: string;
  repoName: string;
  /** The repo's worktree-stable identity key (see {@link AppNotification.repoId}). A
   *  producer passes it only when it read it as its work began; the emit gate stamps
   *  every other row. */
  repoId?: string;
  authorLogin?: string;
  authorAvatarUrl?: string;
  authorGhHost?: string;
  target?: NotificationTarget;
  /** Optional inline action for the row (memory-only; see {@link AppNotification.action}). */
  action?: { label: string; run: () => void };
  dedupeKey?: string;
}): string {
  const now = Date.now();
  const { items } = useNotifStore.getState();
  const existing =
    input.dedupeKey &&
    items.find(
      (i) => i.dedupeKey === input.dedupeKey && now - i.ts < DEDUPE_WINDOW_MS,
    );
  if (existing) return existing.id;
  const id = crypto.randomUUID();
  useNotifStore.getState().push({
    id,
    kind: input.kind,
    tone: input.tone,
    title: input.title,
    subtitle: input.subtitle,
    detail: input.detail,
    ts: now,
    read: false,
    repoPath: input.repoPath,
    repoName: input.repoName,
    repoId: input.repoId,
    authorLogin: input.authorLogin,
    authorAvatarUrl: input.authorAvatarUrl,
    authorGhHost: input.authorGhHost,
    target: input.target,
    action: input.action,
    dedupeKey: input.dedupeKey,
  });
  return id;
}

/** All notifications, newest first (push prepends, so `items` is already ordered). */
export function useNotifications(): AppNotification[] {
  return useNotifStore((s) => s.items);
}

/** Repo display name from its path (the folder basename). The detector sites
 *  have the path but not always the canonical name; the basename matches how
 *  `RepoInfo.name` is derived and is enough for the row label + navigation. */
export function repoNameFromPath(repoPath: string): string {
  const parts = repoPath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? repoPath;
}

/** The origin-repo note a toast carries when its operation settles somewhere
 *  else — `undefined` while `repoPath` IS the live repo, so a same-repo toast
 *  stays bare and the undefined doubles as the still-here test. `repoPath` is the
 *  store's own path or a copy of it, compared by `sameOpenCheckout`, so only Windows
 *  folds letter case. Read at settle time, never before the await. */
export function originNoteFor(repoPath: string): string | undefined {
  return landedIn(repoPath).live
    ? undefined
    : `In ${repoNameFromPath(repoPath)}`;
}

/** Where a settle landed, from ONE store read: `live` is this repo still being the
 *  one on screen, `away` the ` in <repo>` a toast title carries when it isn't, and
 *  `closed` that no repository is open at all (the user closed it rather than
 *  switching). All derive from that single read, so a caller deriving its gate and
 *  its copy from one call cannot have them disagree about where the work ended up.
 *  Call it AFTER the await, never before. */
export function landedIn(repoPath: string): {
  live: boolean;
  away: string;
  closed: boolean;
} {
  const current = useUiStore.getState().repoPath;
  const live = current !== null && sameOpenCheckout(current, repoPath);
  return {
    live,
    away: live ? "" : ` in ${repoNameFromPath(repoPath)}`,
    closed: !live && current === null,
  };
}

// This module's one spelling of the repository-changed notice, from one
// landedIn read.
function raiseRepoChanged(
  { away, closed }: ReturnType<typeof landedIn>,
  outcome: string,
  when: string,
): void {
  const what = closed
    ? "You closed the repository"
    : "You switched repositories";
  toast.info(`${what} ${when} — ${outcome}${away}.`);
}

/** The notice for an action begun in `startedIn` and dropped because the
 *  repository changed while it waited, for a caller that already knows the
 *  change happened, even one the user has since switched back from: the
 *  sentence {@link refuseIfSwitched} raises, whose " in <repo>" is empty while
 *  `startedIn` is the live repository again. Call it after the await. */
export function notifyRepoChanged(
  startedIn: string,
  outcome: string,
  when = "while the dialog was open",
): void {
  raiseRepoChanged(landedIn(startedIn), outcome, when);
}

/** Whether an action begun in `startedIn` stops because the user has since
 *  switched repositories, saying so: "You switched repositories <when> —
 *  <outcome> in <repo>.", or "You closed the repository …" when none is open.
 *  A mutate called after an await, or from a dialog that outlived the switch,
 *  builds from the live repo's options, not the ones the action started under.
 *  Reads {@link landedIn} once, so call it at the point the write would start. */
export function refuseIfSwitched(
  startedIn: string,
  outcome: string,
  when = "while the dialog was open",
): boolean {
  const landed = landedIn(startedIn);
  if (!landed.live) raiseRepoChanged(landed, outcome, when);
  return !landed.live;
}

/** Whether the inbox still holds the row `id` names; false for no id. */
export const hasNotification = (id: string | undefined): boolean =>
  id !== undefined && useNotifStore.getState().items.some((i) => i.id === id);
/** Marks the row read. A click that starts the app can come before the inbox is read
 *  from disk, so the mark is made again once it has been. */
export function markNotificationRead(id: string): void {
  const { hydrated, markRead } = useNotifStore.getState();
  markRead(id);
  if (hydrated) return;
  void hydrateFromDisk()
    .then(() => markRead(id))
    .catch(() => undefined);
}
export const markAllNotificationsRead = (): void =>
  useNotifStore.getState().markAllRead();
export const clearNotification = (id: string): void =>
  useNotifStore.getState().remove(id);
export const clearAllNotifications = (): void =>
  useNotifStore.getState().clearAll();
/** Id-scoped twins of the two "all" actions, for a surface that renders a SUBSET
 *  of the inbox (the dock while AI rows are hidden): a bulk action there must
 *  reach only what the user can see, leaving the rest of the history intact. */
export const markNotificationsRead = (ids: string[]): void =>
  useNotifStore.getState().markManyRead(ids);
export const clearNotifications = (ids: string[]): void =>
  useNotifStore.getState().removeMany(ids);
