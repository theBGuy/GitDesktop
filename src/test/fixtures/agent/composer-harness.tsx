// Draws the composer over the real store and the api that answers when told. A test file
// mocks the modules itself, since `vi.mock` is hoisted per file.
import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { vi } from "vitest";
import { Composer } from "@/features/agent/composer/Composer";
import { forgetNextTurnForTests } from "@/features/agent/composer/next-turn";
import { reloadNotesRead } from "@/features/agent/composer/notes-read";
import { useBoxes } from "@/features/agent/composer/pending";
import type { StartPull } from "@/features/agent/composer/start-choices";
import { forgetUsedForTests } from "@/features/agent/composer/state";
import type { PageEvent, Snapshot } from "@/features/agent/contract";
import { forgetPicksForTests } from "@/features/agent/requests/answers";
import { forgetPressesForTests } from "@/features/agent/requests/presses";
import { RequestDock } from "@/features/agent/requests/RequestDock";
import {
  type Draft,
  type DraftPatch,
  ensureWatching,
  newDraftKey,
  useAgentStore,
} from "@/features/agent/store";
import { useGoingOut } from "@/features/agent/store/actions";
import { gitStatus } from "@/lib/git/api";
import { useSettingsFile } from "@/lib/settings/file-state";
import { useUiStore } from "@/lib/stores/ui";
import { composerClient } from "./composer-client";
import { able } from "./composer-sessions";
import { clearStorage } from "./storage";
import { callsOf, channelOf, emit, fake, settle } from "./store-harness";
import { REPO, summary } from "./summaries";

// jsdom lays nothing out and edits nothing, so it has neither.
Element.prototype.scrollIntoView ??= () => undefined;
document.execCommand ??= () => false;
/** How much of a watched node is on screen. */
export const shown = { ratio: 1 };
globalThis.IntersectionObserver ??= class {
  private readonly report: IntersectionObserverCallback;
  constructor(report: IntersectionObserverCallback) {
    this.report = report;
  }
  takeRecords = () =>
    [{ intersectionRatio: shown.ratio }] as IntersectionObserverEntry[];
  observe = () =>
    this.report(this.takeRecords(), this as unknown as IntersectionObserver);
  disconnect = () => undefined;
} as unknown as typeof IntersectionObserver;

export const NEW = newDraftKey(REPO);

/** An empty page of the shop repository, showing its new-session form. */
export async function resetComposer() {
  clearStorage();
  reloadNotesRead();
  forgetPressesForTests();
  forgetPicksForTests();
  shown.ratio = 1;
  useUiStore.setState({
    repoPath: REPO,
    repoName: "shop",
    repoTab: "agent",
    view: "repo",
  });
  fake.answers.watch = undefined;
  // Runs on until the first message.
  void ensureWatching();
  await settle();
  emit({ kind: "all", summaries: [] });
  useAgentStore.getState().setActive(null);
  for (const channel of fake.channels) await channel.open();
  useAgentStore.setState({ drafts: {}, busy: {}, starting: {}, answered: {} });
  useBoxes.setState({}, true);
  useGoingOut.setState({}, true);
  forgetUsedForTests();
  forgetNextTurnForTests();
  useSettingsFile.setState({ isLost: false, isUnreadable: false });
  Object.assign(fake, { log: [], calls: [], channels: [] });
  fake.answers = { watch: undefined, agentCapabilities: able() };
  vi.restoreAllMocks();
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Lets every promise go on, and what react-query does a task later. A popup that was
 *  closed is gone after it: Base UI takes it out of the page a frame later, or more. */
export async function flush() {
  for (let i = 0; i < 3; i++) {
    await settle();
    await pause(0);
  }
  // Counted, not timed: a test can hold the clock, or the popup itself.
  for (let i = 0; i < 100; i++) {
    if (!document.querySelector("[data-ending-style]")) return;
    await pause(10);
    await settle();
  }
}

const summaryOf = ({ record, phase, heldElsewhere }: Snapshot) =>
  summary(record.id, {
    phase,
    heldElsewhere,
    agent: record.agent,
    access: record.access,
    workspace: record.workspace,
    kept: record.kept,
    links: record.links,
    removingSince: record.removingSince,
    removingBy: record.removingBy,
    title: record.title,
  });

/** What the page shows: the active session's composer, or the new-session form. */
function Shown({
  onStartFromPull,
  withCards = false,
}: {
  onStartFromPull?: (pull: StartPull) => void;
  withCards?: boolean;
}) {
  const repoPath = useUiStore((s) => s.repoPath) ?? REPO;
  const activeId = useAgentStore((s) => s.activeId);
  return (
    <div data-agent-dock="">
      {withCards && activeId ? <RequestDock sessionId={activeId} /> : null}
      <Composer
        repoPath={repoPath}
        sessionId={activeId}
        onStartFromPull={onStartFromPull}
      />
    </div>
  );
}

/** What the repository's HEAD is when the page asks again. */
export const commitIs = (oid: string | null) =>
  vi.mocked(gitStatus).mockResolvedValue({
    branch: { head: "main", oid },
    entries: [],
  } as never);

export async function drawComposer(
  sessions: Snapshot[] = [],
  {
    settings,
    provider,
    lens,
    unborn,
    remotes,
    ...props
  }: Parameters<typeof composerClient>[2] & {
    settings?: Parameters<typeof composerClient>[0];
    provider?: Parameters<typeof composerClient>[1];
    onStartFromPull?: (pull: StartPull) => void;
    /** The open requests stand above the box. */
    withCards?: boolean;
  } = {},
) {
  commitIs(unborn ? null : "c0ffee");
  const user = userEvent.setup();
  const client = composerClient(settings, provider, { lens, unborn, remotes });
  const view = render(
    <QueryClientProvider client={client}>
      <Shown {...props} />
    </QueryClientProvider>,
  );
  await act(async () => {
    emit({ kind: "all", summaries: sessions.map(summaryOf) });
    await flush();
  });
  if (sessions[0]) await show(sessions[0]);
  await act(flush);
  return { ...view, user, client };
}

/** Selects a session and answers its open. */
export async function show(session: Snapshot) {
  const { id } = session.record;
  await act(async () => {
    useAgentStore.getState().setActive(id);
    await flush();
    if (!useAgentStore.getState().open[id]) await channelOf(id).open(session);
    await flush();
  });
}

export const showNew = () =>
  act(async () => {
    useAgentStore.getState().setActive(null);
    await flush();
  });

export const happens = (id: string, ...events: PageEvent[]) =>
  act(async () => {
    for (const event of events) channelOf(id).emit(event);
    await flush();
  });

export const setDraft = (
  key: string,
  patch: DraftPatch | ((draft: Draft) => DraftPatch),
) => act(() => useAgentStore.getState().setDraft(key, patch));
export const draftOf = (key: string) => useAgentStore.getState().drafts[key];

/** The texts above the box, the newest last. */
export const unsent = () =>
  within(document.body)
    .queryAllByRole("list", { name: "Not sent" })
    .flatMap((list) => within(list).getAllByRole("listitem"))
    .map((row) =>
      within(row)
        .getByRole("button", { name: /^Edit: / })
        .getAttribute("aria-label")
        ?.slice("Edit: ".length),
    );

export const box = () =>
  screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: /Message to the agent|What the agent should do/,
  });

export const button = (name: string | RegExp) =>
  screen.getByRole("button", { name });
export const noButton = (name: string | RegExp) =>
  screen.queryByRole("button", { name }) === null;

/** What the page says out loud now. */
export const notice = () =>
  screen
    .getAllByRole("status")
    .map((one) => one.textContent)
    .filter(Boolean)
    .join(" ");

export async function press(user: UserEvent, name: string | RegExp) {
  await user.click(button(name));
  await act(flush);
}

/** Opens the menu behind `name` and picks a row of it. */
export async function pickIn(
  user: UserEvent,
  name: string | RegExp,
  row: string | RegExp,
) {
  await user.click(button(name));
  const menu = await screen.findByRole("menu");
  await user.click(
    within(menu).queryByRole("menuitemradio", { name: row }) ??
      within(menu).getByRole("menuitem", { name: row }),
  );
  await act(flush);
}

/** The arguments of every call of one command. */
export const sent = (name: string) => callsOf(name).map(({ args }) => args);

/** What reached the backend to change a session, by name. */
const WRITES = new Set([
  "forkSession",
  "keepSession",
  "createSession",
  "sendToSession",
  "replyToRequest",
  "changeQueue",
  "stopSession",
  "startEditingSession",
  "configureSession",
  "continueSession",
  "resumeSession",
]);
export const writes = () => fake.log.filter((name) => WRITES.has(name));

export const answer = (name: string, value?: unknown) =>
  act(async () => {
    await callsOf(name).at(-1)?.resolve(value);
    await flush();
  });
export const refuse = (name: string) =>
  act(async () => {
    await callsOf(name).at(-1)?.reject();
    await flush();
  });
