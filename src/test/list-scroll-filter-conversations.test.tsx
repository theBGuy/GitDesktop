import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render as rtlRender,
} from "@testing-library/react";
import { type ComponentProps, type ReactNode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationListPanel } from "@/features/conversations/ConversationListPanel";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { __resetListScrollForTests } from "@/lib/stores/list-scroll";
import { useUiStore } from "@/lib/stores/ui";

// The `scrollFilter` prop on the bare panel, over 100 remote rows of 32 px in a 600 px
// box. jsdom lays nothing out, so the boxes are stubbed.

// The panel's filter input reads the effective key bindings (settings).
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(async () => structuredClone(DEFAULT_SETTINGS)),
}));

type Item = { id: string; title: string };
type PanelProps = ComponentProps<
  typeof ConversationListPanel<Item, Item, "open" | "closed", Item, Item>
>;
type ScrollFilter = NonNullable<PanelProps["scrollFilter"]>;

const noop = () => undefined;
const REPO = "C:/repo";
const ROW_PX = 32;
const BOX_PX = 600;
const ROWS: Item[] = Array.from({ length: 100 }, (_, i) => ({
  id: String(i + 1),
  title: `row ${i + 1}`,
}));

function baseProps(): PanelProps {
  return {
    repoPath: REPO,
    scrollTab: "pulls",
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
    localRead: { data: [], errorUpdateCount: 0, refetch: noop },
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

const jira = {
  header: "Jira · PROJ",
  pending: false,
  isError: false,
  items: [{ id: "PROJ-1", title: "a Jira issue" }],
  itemKey: (j: Item) => j.id,
  isActive: () => false,
  onSelect: noop,
  renderRow: (j: Item) => j.title,
  skeletonRows: 2,
  emptyLabel: "No Jira issues.",
};

const viewport = () => {
  const el = document.querySelector<HTMLElement>(
    '[data-slot="scroll-area-viewport"]',
  );
  if (!el) throw new Error("no viewport");
  return el;
};
const stored = () => useUiStore.getState().listScroll.pulls;
const filterOf = (over: Partial<ScrollFilter> = {}): ScrollFilter => ({
  key: "a",
  drawn: true,
  row: null,
  ...over,
});

function QueryWrapper({ children }: { children: ReactNode }) {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** The panel under filter "a", scrolled by the user to 1500. */
function scrolledTo1500(props: Partial<PanelProps> = {}) {
  const panel = (next: Partial<PanelProps>) => (
    <ConversationListPanel {...baseProps()} {...props} {...next} />
  );
  const { rerender } = rtlRender(panel({ scrollFilter: filterOf() }), {
    wrapper: QueryWrapper,
  });
  viewport().scrollTop = 1500;
  fireEvent.scroll(viewport());
  expect(stored()).toBe(1500);
  return (next: Partial<PanelProps>) => rerender(panel(next));
}

beforeEach(() => {
  __resetListScrollForTests();
  useUiStore.setState({
    view: "repo",
    repoPath: REPO,
    repoVisit: 1,
    listScroll: {},
  });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      const box = viewport();
      if (this === box) return new DOMRect(0, 0, 300, BOX_PX);
      const at = [...box.querySelectorAll("[data-row]")].indexOf(this);
      if (at < 0) return new DOMRect();
      return new DOMRect(0, at * ROW_PX - box.scrollTop, 300, ROW_PX);
    },
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  __resetListScrollForTests();
  useUiStore.setState(useUiStore.getInitialState(), true);
});

describe("ConversationListPanel's scrollFilter", () => {
  it("goes to the top when no row is highlighted", () => {
    const show = scrolledTo1500();
    show({ scrollFilter: filterOf({ key: "b" }) });
    expect(viewport().scrollTop).toBe(0);
    expect(stored()).toBe(0);
  });

  it("shows the highlighted row, and keeps the offset that gives", () => {
    const show = scrolledTo1500();
    show({ scrollFilter: filterOf({ key: "b", row: "remote:11" }) });
    expect(viewport().scrollTop).toBe(10 * ROW_PX);
    expect(stored()).toBe(10 * ROW_PX);
  });

  it("goes to the top when the highlighted row isn't drawn", () => {
    const show = scrolledTo1500();
    show({ scrollFilter: filterOf({ key: "b", row: "remote:999" }) });
    expect(viewport().scrollTop).toBe(0);
  });

  it("tells a local, a remote and a Jira row of one id apart", () => {
    const local = [{ id: "11", title: "a local one" }];
    const show = scrolledTo1500({
      stateLocal: local,
      visibleLocal: local,
      jira,
    });
    show({ scrollFilter: filterOf({ key: "b", row: "local:11" }) });
    expect(viewport().scrollTop).toBe(0);
    show({ scrollFilter: filterOf({ key: "c", row: "jira:PROJ-1" }) });
    expect(viewport().scrollTop).toBe(102 * ROW_PX - BOX_PX);
    show({ scrollFilter: filterOf({ key: "d", row: "remote:11" }) });
    expect(viewport().scrollTop).toBe(11 * ROW_PX);
  });

  it("shows the listed row, not the pinned one that shares its key", () => {
    const show = scrolledTo1500({
      remotePinned: {
        items: [{ id: "50", title: "Creating" }],
        key: (p) => p.id,
        rowId: (p) => p.id,
        isActive: () => false,
        onSelect: noop,
        onHover: noop,
        render: (p) => p.title,
      },
    });
    viewport().scrollTop = 0;
    fireEvent.scroll(viewport());
    show({ scrollFilter: filterOf({ key: "b", row: "remote:50" }) });
    expect(viewport().scrollTop).toBe(51 * ROW_PX - BOX_PX);
  });

  it("holds the move while another filter's rows are drawn", () => {
    const show = scrolledTo1500();
    show({ scrollFilter: filterOf({ key: "b", drawn: false }) });
    expect(viewport().scrollTop).toBe(1500);
    show({ scrollFilter: filterOf({ key: "b" }) });
    expect(viewport().scrollTop).toBe(0);
  });

  it("follows a highlighted row that lands later", () => {
    const show = scrolledTo1500();
    const b = filterOf({ key: "b", row: "remote:50" });
    show({ scrollFilter: b, listPending: true, visibleRemote: [] });
    expect(viewport().scrollTop).toBe(0);
    show({ scrollFilter: b });
    expect(viewport().scrollTop).toBe(50 * ROW_PX - BOX_PX);
  });

  it("moves nothing while the panel can't name its filter", () => {
    const show = scrolledTo1500();
    show({ scrollFilter: undefined, filterText: "b" });
    expect(viewport().scrollTop).toBe(1500);
    show({ scrollFilter: filterOf() });
    expect(viewport().scrollTop).toBe(1500);
  });
});
