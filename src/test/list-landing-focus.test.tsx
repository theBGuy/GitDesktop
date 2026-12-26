import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  useDeferredValue,
  useState,
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ConversationListPanel,
  LANDING_RING_CLASS,
} from "@/features/conversations/ConversationListPanel";
import { detailKeyOf } from "@/features/conversations/detail-key";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";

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
  typeof ConversationListPanel<Item, Item, "open" | "closed">
>;

const noop = () => undefined;

/** A settled, ready, empty list. */
function baseProps(): PanelProps {
  return {
    repoPath: "C:/repo",
    feature: "issues",
    stateFilter: "open",
    onStateFilter: noop,
    newMenu: {
      ghLabel: "Issue…",
      ghDisabled: false,
      onGh: noop,
      localLabel: "Local issue…",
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
    listPending: false,
    stateRemote: [],
    visibleRemote: [],
    remoteKey: (r) => r.id,
    isRemoteActive: () => false,
    onSelectRemote: noop,
    onRemoteHover: noop,
    renderRemoteRow: (r) => r.title,
    remoteSkeletonRows: 2,
    remoteFetching: false,
    localNoun: "issues",
    remoteNoun: "issues",
  };
}

/** RepositoryView's shape: one deferred selection feeds both the detail and
 *  the list's key. */
function Shell() {
  const selected = useUiStore((s) => s.selectedIssue);
  const shown = useDeferredValue(selected) ?? selected;
  const detailKey = detailKeyOf(shown);
  return (
    <>
      <ConversationListPanel {...baseProps()} detailKey={detailKey} />
      {shown && <button type="button">detail</button>}
    </>
  );
}

/** The list's tabIndex -1 host, which owns the arrow-key handler. */
const listHost = () => screen.getByText("Local").closest('[tabindex="-1"]');

function outsideInput() {
  const input = document.createElement("input");
  document.body.appendChild(input);
  input.focus();
  return input;
}

/** The real clear paths are urgent store writes, never transitions. */
const select = (issue: { kind: "remote"; id: string } | null) =>
  act(() => useUiStore.setState({ selectedIssue: issue }));

beforeEach(() => {
  useUiStore.setState({ selectedIssue: { kind: "remote", id: "7" } });
});
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  useUiStore.setState({ selectedIssue: null });
});

describe("the list takes focus when the detail closes", () => {
  it("lands on the list host when a clear unmounts the focused detail", () => {
    render(<Shell />);
    expect(listHost()).not.toBeNull();
    const detail = screen.getByRole("button", { name: "detail" });
    detail.focus();
    select(null);
    expect(detail.isConnected).toBe(false);
    expect(document.activeElement).toBe(listHost());
  });

  it("leaves focus on a visible element outside", () => {
    render(<Shell />);
    const input = outsideInput();
    select(null);
    expect(screen.queryByRole("button", { name: "detail" })).toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it("moves nothing when another item is shown", () => {
    render(<Shell />);
    expect(document.activeElement).toBe(document.body);
    select({ kind: "remote", id: "8" });
    expect(document.activeElement).toBe(document.body);
  });

  it("moves nothing when an item is shown from none", () => {
    useUiStore.setState({ selectedIssue: null });
    render(<Shell />);
    select({ kind: "remote", id: "7" });
    expect(document.activeElement).toBe(document.body);
  });

  it("moves nothing when the key is omitted", () => {
    const { rerender } = render(<ConversationListPanel {...baseProps()} />);
    rerender(<ConversationListPanel {...baseProps()} />);
    expect(document.activeElement).toBe(document.body);
  });

  it("moves nothing when the key is omitted after being set", () => {
    const { rerender } = render(
      <ConversationListPanel {...baseProps()} detailKey="x" />,
    );
    rerender(<ConversationListPanel {...baseProps()} />);
    expect(document.activeElement).toBe(document.body);
  });

  it("lands on the list host when the prop turns null with focus on <body>", () => {
    const { rerender } = render(
      <ConversationListPanel {...baseProps()} detailKey="x" />,
    );
    expect(document.activeElement).toBe(document.body);
    rerender(<ConversationListPanel {...baseProps()} detailKey={null} />);
    expect(document.activeElement).toBe(listHost());
  });
});

const remoteRows: Item[] = [
  { id: "1", title: "Issue 1" },
  { id: "2", title: "Issue 2" },
];

/** A remote list one page deep, with the Load more row mounted. */
function moreProps(over: Partial<PanelProps> = {}): PanelProps {
  return {
    ...baseProps(),
    stateRemote: remoteRows,
    visibleRemote: remoteRows,
    hasMore: true,
    remoteCount: 100,
    onLoadMore: vi.fn(),
    loadingMore: false,
    ...over,
  };
}

const loadMoreButton = () =>
  screen.getByRole("button", { name: /Load 100 more|Loading…/ });

describe("the landing ring", () => {
  it("marks the list host alone and rings its scroll frame", () => {
    render(<ConversationListPanel {...moreProps()} />);
    const host = listHost();
    expect(host).toHaveAttribute("data-landing-host");
    expect(host?.closest('[data-slot="scroll-area"]')).toHaveClass(
      ...LANDING_RING_CLASS.split(" "),
    );
    // A focused row is the host's descendant, never a host of its own.
    const row = screen.getByRole("button", { name: "Issue 2" });
    expect(row.closest("[data-landing-host]")).toBe(host);
    expect(document.querySelectorAll("[data-landing-host]")).toHaveLength(1);
  });
});

describe("the Load more row", () => {
  it("holds busy without a native disable, keeping focus and its click", async () => {
    const onLoadMore = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(
      <ConversationListPanel
        {...moreProps({ onLoadMore, loadingMore: true })}
      />,
    );
    const button = loadMoreButton();
    // jsdom computes no layout, so the two block spans join without a space.
    expect(button).toHaveAccessibleName(/^Loading… ?Showing first 100$/);
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toHaveAttribute("disabled");
    expect(button.className).toContain("aria-disabled:pointer-events-none");
    expect(button.className).toContain("aria-disabled:opacity-50");
    expect(button.className).toContain(
      "aria-disabled:focus-visible:opacity-100",
    );
    expect(button.className).not.toContain("disabled:opacity-70");
    expect(button.className).not.toContain("disabled:cursor-default");
    button.focus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    fireEvent.click(button);
    expect(onLoadMore).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button);
    rerender(<ConversationListPanel {...moreProps({ onLoadMore })} />);
    expect(button).not.toHaveAttribute("aria-disabled");
    expect(document.activeElement).toBe(button);
    await user.keyboard("{Enter}");
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it("prevents a repeated Enter, busy or not", () => {
    const { rerender } = render(
      <ConversationListPanel {...moreProps({ loadingMore: true })} />,
    );
    expect(
      fireEvent.keyDown(loadMoreButton(), { key: "Enter", repeat: true }),
    ).toBe(false);
    rerender(<ConversationListPanel {...moreProps()} />);
    expect(
      fireEvent.keyDown(loadMoreButton(), { key: "Enter", repeat: true }),
    ).toBe(false);
  });

  it("hands focus to the list host when a cached capped page replaces it", () => {
    const { rerender } = render(<ConversationListPanel {...moreProps()} />);
    loadMoreButton().focus();
    rerender(<ConversationListPanel {...moreProps({ remoteCapped: true })} />);
    expect(screen.getByText("Showing the newest 100")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Load 100 more/ })).toBeNull();
    expect(document.activeElement).toBe(listHost());
  });

  it("hands focus to the list host when the list ends", () => {
    const { rerender } = render(<ConversationListPanel {...moreProps()} />);
    loadMoreButton().focus();
    rerender(<ConversationListPanel {...moreProps({ hasMore: false })} />);
    expect(screen.queryByRole("button", { name: /Load 100 more/ })).toBeNull();
    expect(document.activeElement).toBe(listHost());
  });

  it("leaves focus on a list row when the row leaves", () => {
    const { rerender } = render(<ConversationListPanel {...moreProps()} />);
    const row = screen.getByRole("button", { name: "Issue 2" });
    row.focus();
    rerender(<ConversationListPanel {...moreProps({ remoteCapped: true })} />);
    expect(document.activeElement).toBe(row);
  });

  it("leaves focus on the search input when the row leaves", () => {
    const { rerender } = render(<ConversationListPanel {...moreProps()} />);
    const search = screen.getByRole("textbox");
    search.focus();
    rerender(<ConversationListPanel {...moreProps({ hasMore: false })} />);
    expect(document.activeElement).toBe(search);
  });

  it("leaves a failed Load more's Retry to the notice's own landing", () => {
    const retryProps = {
      loadMoreFailed: true,
      onRetryLoadMore: vi.fn(),
    } as Partial<PanelProps>;
    const { rerender } = render(
      <ConversationListPanel {...moreProps(retryProps)} />,
    );
    const retry = screen.getByRole("button", { name: /Retry/ });
    const noticeHost = retry.closest('[tabindex="-1"]');
    expect(noticeHost).not.toBe(listHost());
    retry.focus();
    rerender(<ConversationListPanel {...moreProps({ remoteCapped: true })} />);
    expect(retry.isConnected).toBe(false);
    expect(document.activeElement).toBe(noticeHost);
  });

  it("moves nothing when the panel unmounts", () => {
    const { unmount } = render(<ConversationListPanel {...moreProps()} />);
    loadMoreButton().focus();
    // The host leaves with the panel, so focus ends on body either way; the
    // spy is what pins that the unmount never focuses it.
    const hostFocus = vi.spyOn(listHost() as HTMLElement, "focus");
    unmount();
    expect(hostFocus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
  });
});
