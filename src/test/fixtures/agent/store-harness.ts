// Runs the agent store against an api that answers only when a test says so. A test file
// mocks the modules itself, since `vi.mock` is hoisted per file:
//   vi.mock("@/features/agent/api", async () =>
//     (await import("./fixtures/agent/store-harness")).fakeApi);
import { onTestFinished, vi } from "vitest";
import type {
  BranchDone,
  BranchWish,
  PageEvent,
  Phase,
  SessionCommits,
  Snapshot,
  SummaryEvent,
} from "@/features/agent/contract";
import { createSessionTransport } from "@/features/agent/transport";
import { queryClient } from "@/lib/query-client";
import { settingsKeys } from "@/lib/settings/queries";
import { snapshot } from "./sessions";
import { REPO, summary } from "./summaries";

export interface Call {
  name: string;
  args: unknown[];
  resolve: (value?: unknown) => Promise<void>;
  reject: (error?: unknown) => Promise<void>;
}

export interface FakeChannel {
  id: string;
  /** Answers the open. */
  open: (state?: Partial<Snapshot>) => Promise<void>;
  fail: (error: unknown) => Promise<void>;
  emit: (event: PageEvent) => void;
}

/** What the app has read of its settings; null = nothing yet. */
export const readSettings = (settings: { hideAi: boolean } | null) =>
  settings === null
    ? queryClient.removeQueries({ queryKey: settingsKeys.settings })
    : queryClient.setQueryData(settingsKeys.settings, settings);
// Read, with the AI features on, unless a test says otherwise.
readSettings({ hideAi: false });

interface Fake {
  /** What reached the backend, in order: "open a", "close a", "watch", "send". */
  log: string[];
  calls: Call[];
  channels: FakeChannel[];
  watches: { emit: (event: SummaryEvent) => void }[];
  /** Answers at once, for calls a test isn't about. */
  answers: Record<string, unknown>;
  /** What `sessionIgnored` finds; nothing unless a test says so. Not in `calls` or `log`.
   *  Without a `key` the names are it. */
  ignored: (
    id: string,
  ) => Promise<{ names: string[]; more: number; key?: string }>;
  /** What a `setSessionBranch` without a wish answers, which a Keep asks ahead of itself: the
   *  session's branch, with nothing left over. Not in `calls` or `log`; undefined = it is a call
   *  like any other. */
  settles?: (id: string) => Promise<BranchDone>;
  /** Shows the page a session's phase. With it a `setSessionBranch` leaves the session
   *  `committing`, as the engine does, until the test shows it as `idle`. */
  showPhase?: (phase: Phase) => void;
  /** Makes the next watch fail before it returns a promise. */
  refuseWatch?: Error;
}

// `vi.resetModules` gives the store a new copy of this module, so what a test looks at
// can't live in it.
const NONE_IGNORED = async () => ({ names: [], more: 0, key: "" });
const TIP = "c".repeat(40);
const FROM = "a".repeat(40);
/** What a join says it was written for, over `commitsAre` as it is. */
export const OF = { tip: TIP, from: FROM, staged: null };
/** The engine's answer about a branch that it left as it was. */
export const settledAs = (branch: string): BranchDone => ({
  branch,
  head: TIP,
  joined: false,
  warning: null,
});
/** What every fresh page, list and screen starts with. */
export const freshFake = () => ({
  log: [],
  calls: [],
  channels: [],
  ignored: NONE_IGNORED,
  settles: async (id: string) => settledAs(`gd/session/${id}`),
  showPhase: undefined,
});
const holder = globalThis as unknown as { agentFake?: Fake };
holder.agentFake ??= {
  ...freshFake(),
  watches: [],
  answers: {},
};
export const fake: Fake = holder.agentFake;

/** What git answers about every session's commits, one that can become one commit unless `change`
 *  says otherwise; null = it can't say. Set it after `fake.answers`. */
export function commitsAre(change: Partial<SessionCommits> | null) {
  const words = { title: "Work", description: "" };
  const commits: SessionCommits = {
    branch: "gd/session/a",
    tip: TIP,
    from: FROM,
    count: 1,
    canJoin: true,
    whyNot: null,
    staged: null,
    words,
    all: 1,
    only: words,
    setAside: false,
    ...change,
  };
  Object.defineProperty(fake.answers, "sessionCommits", {
    configurable: true,
    enumerable: true,
    get: () =>
      change === null ? Promise.reject(new Error("no answer")) : commits,
  });
}

/** What closes from here on stays on screen, as in its fade, until the answer is called. */
export function holdFade(): () => void {
  const { promise, resolve } = deferred<void>();
  const animations = vi
    .spyOn(Element.prototype, "getAnimations")
    .mockReturnValue([{ finished: promise }] as never);
  const end = () => {
    animations.mockRestore();
    resolve();
  };
  onTestFinished(end);
  return end;
}

/** All that a dialog says, the reasons for assistive technology too, and what its fields hold. */
export const saidIn = (dialog: HTMLElement | null) => [
  dialog?.textContent,
  ...[...(dialog?.querySelectorAll("input, textarea") ?? [])].map(
    (field) => (field as HTMLInputElement).value,
  ),
];

/** Lets every promise that can go on do so. */
export async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function call(name: string, args: unknown[]): Promise<unknown> {
  fake.log.push(name);
  if (name in fake.answers) return Promise.resolve(fake.answers[name]);
  const { promise, resolve, reject } = deferred<unknown>();
  fake.calls.push({
    name,
    args,
    resolve: (value) => (resolve(value), settle()),
    reject: (error = new Error(`${name} refused`)) => (reject(error), settle()),
  });
  return promise;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** The calls of one command, oldest first. */
export const callsOf = (name: string) =>
  fake.calls.filter((one) => one.name === name);

const COMMANDS = [
  "recountSession",
  "searchSessions",
  "createSession",
  "sendToSession",
  "changeQueue",
  "stopSession",
  "stopSessionItem",
  "continueSession",
  "replyToRequest",
  "configureSession",
  "saveReport",
  "startEditingSession",
  "rewindSession",
  "forkSession",
  "keepSessionAs",
  "setSessionBranch",
  "sessionCommits",
  "findSessionBranch",
  "discardSession",
  "resumeSession",
  "removeSession",
  "sessionHasWork",
  "sessionSetAside",
  "relocateSessions",
  "shutdownSessions",
  "reopenSessions",
  "addAttachment",
  "agentCapabilities",
  "createSchedule",
  "changeSchedule",
];

export const fakeApi: Record<string, unknown> = {
  ...Object.fromEntries(
    COMMANDS.map((name) => [name, (...args: unknown[]) => call(name, args)]),
  ),
  setSessionBranch: (id: string, how: BranchWish) => {
    fake.showPhase?.("committing");
    return fake.settles && Object.keys(how).length === 0
      ? fake.settles(id)
      : call("setSessionBranch", [id, how]);
  },
  sessionIgnored: (id: string) =>
    fake
      .ignored(id)
      .then((found) => ({ key: found.names.join("|"), ...found })),
  /** Nothing is in the way unless a test file has its own. */
  sessionNestedRefusal: async () => null,
  watchSessions(emit: (event: SummaryEvent) => void) {
    const { refuseWatch } = fake;
    fake.refuseWatch = undefined;
    if (refuseWatch) throw refuseWatch;
    fake.watches.push({ emit });
    return call("watch", []);
  },
  openSessionChannel(id: string, onEvent: (event: PageEvent) => void) {
    fake.log.push(`open ${id}`);
    const transport = createSessionTransport({ onEvent });
    const { promise, resolve, reject } = deferred<Snapshot>();
    fake.channels.push({
      id,
      open: (state) => (resolve(snapshot(id, state)), settle()),
      fail: (error) => (reject(error), settle()),
      emit: transport.receive,
    });
    const number = fake.channels.length;
    return {
      opened: promise,
      start: transport.ready,
      close: () =>
        promise.then(
          () => void fake.log.push(`close ${id} #${number}`),
          () => undefined,
        ),
    };
  },
};

/** The last channel opened for a session. */
export function channelOf(id: string): FakeChannel {
  const found = fake.channels.findLast((one) => one.id === id);
  if (!found) throw new Error(`${id} was never opened`);
  return found;
}

export const emit = (event: SummaryEvent) => fake.watches.at(-1)?.emit(event);

let leave: (() => void) | undefined;

/** Ends the page the last test ran, as a reload does: it saves, then none of its window
 *  listeners answers any more. */
export async function unloadPage() {
  window.dispatchEvent(new Event("pagehide"));
  leave?.();
  leave = undefined;
  await settle();
}

/** Collects the window listeners added from here on; the answer removes them. */
function trackListeners(): () => void {
  const add = window.addEventListener;
  const added: Parameters<typeof add>[] = [];
  window.addEventListener = (...args: Parameters<typeof add>) => {
    added.push(args);
    add.apply(window, args);
  };
  return () => {
    window.addEventListener = add;
    for (const args of added) window.removeEventListener(...args);
  };
}

/** A fresh page: every module anew, with the shop repository's Agent tab on screen. */
export async function loadPage() {
  await unloadPage();
  vi.resetModules();
  Object.assign(fake, { ...freshFake(), watches: [] });
  fake.answers = {};
  const removeListeners = trackListeners();
  const [store, actions, entry, { useUiStore }, { useConfirm }, client] =
    await Promise.all([
      import("@/features/agent/store"),
      import("@/features/agent/store/actions"),
      import("@/features/agent/store/entry"),
      import("@/lib/stores/ui"),
      import("@/lib/stores/confirm"),
      import("@/lib/query-client"),
    ]);
  client.queryClient.setQueryData(settingsKeys.settings, { hideAi: false });
  useUiStore.setState({
    repoPath: REPO,
    repoName: "shop",
    repoTab: "agent",
    view: "repo",
  });
  leave = () => {
    useUiStore.setState({ repoPath: null });
    removeListeners();
  };
  const { useAgentStore } = store;
  return {
    ...store,
    actions,
    entry,
    useUiStore,
    useConfirm,
    get: useAgentStore.getState,
    goTo: async (repoPath: string | null) => {
      useUiStore.setState({ repoPath });
      await settle();
    },
  };
}

export type Page = Awaited<ReturnType<typeof loadPage>>;

/** The same, with the list loaded. */
export async function loadList(
  summaries = ["a", "b", "c", "d", "e"].map((id) => summary(id)),
): Promise<Page> {
  const page = await loadPage();
  void page.ensureWatching();
  emit({ kind: "all", summaries });
  await fake.calls[0].resolve();
  return page;
}

/** Selects a session and answers its open. */
export async function openOn(
  page: Page,
  id: string,
  state?: Partial<Snapshot>,
) {
  page.get().setActive(id);
  await settle();
  await channelOf(id).open(state);
}
