// Draws parts of the Agent screen over the real store and the api that answers when told. A
// test file mocks the modules itself, since `vi.mock` is hoisted per file.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import type {
  PageEvent,
  SessionSummary,
  Snapshot,
} from "@/features/agent/contract";
import { applyEvent } from "@/features/agent/reducer";
import { forgetPicksForTests } from "@/features/agent/requests/answers";
import { forgetPressesForTests } from "@/features/agent/requests/presses";
import { useAgentStore } from "@/features/agent/store";
import { setMaximized, useFront } from "@/features/agent/store/front";
import { resetFindStoreForTests } from "@/features/find/find-store";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { snapshot } from "./sessions";
import { clearStorage } from "./storage";
import { fake, freshFake, settle } from "./store-harness";
import { REPO, summary } from "./summaries";

// jsdom lays nothing out, so it has none.
Element.prototype.scrollIntoView ??= () => undefined;
Element.prototype.scrollTo ??= () => undefined;

/** What the last frame drew: every watched node whole, until a test says otherwise. */
export const frame = { ratio: 1 };
class DrawnAtOnce {
  private readonly report: IntersectionObserverCallback;
  constructor(report: IntersectionObserverCallback) {
    this.report = report;
  }
  observe = () =>
    this.report(
      [{ intersectionRatio: frame.ratio } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    );
  unobserve = () => undefined;
  disconnect = () => undefined;
  takeRecords = () =>
    [{ intersectionRatio: frame.ratio }] as IntersectionObserverEntry[];
}
globalThis.IntersectionObserver ??=
  DrawnAtOnce as unknown as typeof IntersectionObserver;

/** An empty page of the shop repository. */
export function resetScreen() {
  clearStorage();
  frame.ratio = 1;
  forgetPressesForTests();
  forgetPicksForTests();
  resetFindStoreForTests();
  // One left open by the last test, and its close.
  useConfirm.setState((s) => ({
    request: null,
    closesCompleted: s.closesCompleted + 1,
  }));
  useUiStore.setState({
    repoPath: REPO,
    repoName: "shop",
    repoTab: "agent",
    view: "repo",
  });
  useFront.setState({}, true);
  setMaximized(false);
  Object.assign(fake, freshFake());
  fake.answers = {};
  useAgentStore.setState({
    summaries: {},
    listState: "ready",
    activeId: null,
    open: {},
    openErrors: {},
    busy: {},
    drafts: {},
  });
}

/** Puts an open session in the store, and on screen. */
export function put(
  id: string,
  state: Partial<Snapshot> = {},
  about: Partial<SessionSummary> = {},
  { active = true } = {},
) {
  const opened = snapshot(id, state);
  const { workspace, title, kept } = opened.record;
  useAgentStore.setState((s) => ({
    open: { ...s.open, [id]: opened },
    summaries: {
      ...s.summaries,
      [id]: summary(id, {
        workspace,
        title,
        kept,
        phase: opened.phase,
        heldElsewhere: opened.heldElsewhere,
        ...about,
      }),
    },
    activeId: active ? id : s.activeId,
  }));
}

/** An event reaches an open session, as its channel would bring it. */
export const send = (id: string, ...events: PageEvent[]) =>
  act(async () => {
    for (const event of events)
      useAgentStore.setState((s) => ({
        open: { ...s.open, [id]: applyEvent(s.open[id], event) },
      }));
    await settle();
  });

export function drawPart(part: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  return {
    user,
    ...render(
      <QueryClientProvider client={client}>
        {part}
        <ConfirmDialogHost />
      </QueryClientProvider>,
    ),
  };
}

/** The box the composer's lane draws: enough of it to type and land in. */
export const Box = () => (
  <textarea aria-label="Message" data-agent-composer-input="" />
);
