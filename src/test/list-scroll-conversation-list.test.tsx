import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render as rtlRender,
} from "@testing-library/react";
import {
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  useState,
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationListPanel } from "@/features/conversations/ConversationListPanel";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { __resetListScrollForTests } from "@/lib/stores/list-scroll";
import { type ListScroll, useUiStore } from "@/lib/stores/ui";

// The panel's filter input reads the effective key bindings (settings).
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(async () => structuredClone(DEFAULT_SETTINGS)),
}));

function QueryWrapper({ children }: { children: ReactNode }) {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** Every render (and its rerenders) under a QueryClient. */
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: QueryWrapper });

type Item = { id: string; title: string };
type PanelProps = ComponentProps<
  typeof ConversationListPanel<Item, Item, "open" | "closed", Item>
>;

const noop = () => undefined;
const REPO = "C:/repo";
const ROWS: Item[] = [
  { id: "1", title: "first" },
  { id: "2", title: "second" },
];

/** A settled, ready list with two remote rows. */
function baseProps(): PanelProps {
  return {
    repoPath: REPO,
    feature: "pull requests",
    stateFilter: "open",
    onStateFilter: noop,
    newMenu: {
      ghLabel: "Pull request…",
      ghDisabled: false,
      onGh: noop,
      localLabel: "Local pull request…",
      onLocal: noop,
    },
    filterSlot: null,
    filterRef: { current: null },
    filterText: "",
    onFilterText: noop,
    onListKeyDown: noop,
    localRead: { data: [], errorUpdateCount: 0, refetch: () => undefined },
    stateLocal: [],
    visibleLocal: [],
    localKey: (l) => l.id,
    isLocalActive: () => false,
    onSelectLocal: noop,
    renderLocalRow: (l) => l.title,
    archivedLocalCount: 0,
    showArchived: false,
    onToggleArchived: noop,
    localCollapsed: false,
    remoteCollapsed: false,
    onToggleLocal: noop,
    onToggleRemote: noop,
    ghPending: false,
    ghProbeFailed: false,
    ghReady: true,
    remoteProbeAnswered: true,
    listPending: false,
    stateRemote: ROWS,
    visibleRemote: ROWS,
    remoteKey: (r) => r.id,
    isRemoteActive: () => false,
    onSelectRemote: noop,
    onRemoteHover: noop,
    renderRemoteRow: (r) => r.title,
    remoteSkeletonRows: 2,
    remoteFetching: false,
    localNoun: "pull requests",
    remoteNoun: "pull requests",
  };
}

function jira(over: Partial<NonNullable<PanelProps["jira"]>>) {
  return {
    header: "Jira · PROJ",
    pending: false,
    isError: false,
    items: ROWS,
    itemKey: (j: Item) => j.id,
    isActive: () => false,
    onSelect: noop,
    renderRow: (j: Item) => j.title,
    skeletonRows: 2,
    emptyLabel: "No Jira issues.",
    ...over,
  };
}

const viewport = () => {
  const el = document.querySelector<HTMLElement>(
    '[data-slot="scroll-area-viewport"]',
  );
  if (!el) throw new Error("no viewport");
  return el;
};

const stored = () => useUiStore.getState().listScroll;

/** Renders the list inert (no `scrollTab`), moves its viewport to 77 so the DOM
 *  differs from every target, then activates it with `props`. jsdom never
 *  clamps and fires no event on a write, so the read-back is the hook's write. */
function mountAt77(props: Partial<PanelProps>) {
  const { scrollTab = "pulls", ...rest } = props;
  const view = render(<ConversationListPanel {...baseProps()} {...rest} />);
  viewport().scrollTop = 77;
  view.rerender(
    <ConversationListPanel {...baseProps()} {...rest} scrollTab={scrollTab} />,
  );
  return view;
}

function seed(listScroll: ListScroll) {
  useUiStore.setState({
    view: "repo",
    repoPath: REPO,
    repoVisit: 1,
    listScroll,
  });
}

beforeEach(() => {
  __resetListScrollForTests();
  seed({ pulls: 300 });
});
afterEach(() => {
  cleanup();
  __resetListScrollForTests();
  useUiStore.setState({ view: "welcome", repoPath: null, listScroll: {} });
});

describe("ConversationListPanel keeps its scroll position per repository tab", () => {
  it("restores only once the list skeleton gives way to rows", () => {
    const view = mountAt77({ listPending: true });
    expect(viewport().scrollTop).toBe(77);
    view.rerender(<ConversationListPanel {...baseProps()} scrollTab="pulls" />);
    expect(viewport().scrollTop).toBe(300);
    expect(stored().pulls).toBe(300);
  });

  it.each<[string, Partial<PanelProps>]>([
    ["error", { remoteError: true, stateRemote: [], visibleRemote: [] }],
    ["offline", { listPending: true, remotePaused: true }],
    ["forge probe pending", { ghPending: true }],
  ])("restores nothing on the %s arm", (_arm, props) => {
    mountAt77(props);
    expect(viewport().scrollTop).toBe(77);
    expect(stored().pulls).toBe(300);
  });

  it("restores over a not-ready arm the forge probe answered", () => {
    mountAt77({ ghReady: false, remoteNotReadySlot: <p>Not connected.</p> });
    expect(viewport().scrollTop).toBe(300);
  });

  it("restores nothing over the not-ready arm a failed probe lands on", () => {
    mountAt77({
      ghReady: false,
      ghProbeFailed: true,
      remoteProbeAnswered: false,
      remoteNotReadySlot: <p>Not connected.</p>,
    });
    expect(viewport().scrollTop).toBe(77);
    expect(stored().pulls).toBe(300);
  });

  it("lands an arrival at the top while the list is still a skeleton", () => {
    mountAt77({ listPending: true, scrollArrival: true });
    expect(viewport().scrollTop).toBe(0);
    expect(stored().pulls).toBe(0);
  });

  it("keeps the issues offset under its own key", () => {
    seed({ pulls: 300, issues: 120 });
    mountAt77({ scrollTab: "issues" });
    expect(viewport().scrollTop).toBe(120);
    viewport().scrollTop = 60;
    fireEvent.scroll(viewport());
    expect(stored()).toEqual({ pulls: 300, issues: 60 });
  });

  it("waits for a pending Jira section beside remote rows", () => {
    const view = mountAt77({ jira: jira({ pending: true, items: [] }) });
    expect(viewport().scrollTop).toBe(77);
    view.rerender(
      <ConversationListPanel
        {...baseProps()}
        jira={jira({})}
        scrollTab="pulls"
      />,
    );
    expect(viewport().scrollTop).toBe(300);
  });

  const remoteError = { remoteError: true, stateRemote: [], visibleRemote: [] };

  it("restores over a permanent remote list error", () => {
    mountAt77({ ...remoteError, remoteErrorSettled: true });
    expect(viewport().scrollTop).toBe(300);
  });

  it("restores nothing over a transient remote list error", () => {
    mountAt77({ ...remoteError, remoteErrorSettled: false });
    expect(viewport().scrollTop).toBe(77);
    expect(stored().pulls).toBe(300);
  });

  it("restores beside a Jira section that failed", () => {
    mountAt77({ jira: jira({ isError: true, items: [] }) });
    expect(viewport().scrollTop).toBe(300);
  });

  it.each<[string, Partial<NonNullable<PanelProps["jira"]>>]>([
    ["skeleton", { pending: true, items: [] }],
    ["offline", { pending: true, paused: true, items: [] }],
  ])("restores nothing beside a Jira %s", (_arm, over) => {
    mountAt77({ jira: jira(over) });
    expect(viewport().scrollTop).toBe(77);
    expect(stored().pulls).toBe(300);
  });

  it("records nothing without a scroll tab", () => {
    render(<ConversationListPanel {...baseProps()} />);
    const before = stored();
    viewport().scrollTop = 40;
    fireEvent.scroll(viewport());
    expect(stored()).toBe(before);
  });
});
