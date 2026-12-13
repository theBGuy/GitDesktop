import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useRef } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  getSnapshot,
  resetFindStoreForTests,
  setPainterForTests,
} from "@/features/find/find-store";
import { highlightsSupported } from "@/features/find/highlight-registry";
import { ProjectStatusStrip } from "@/features/projects/ProjectStatusStrip";
import type { ProjectStatusUpdate } from "@/lib/git/types";
import {
  dispatchAction,
  useEffectiveBindings,
  useHotkeyAction,
  useHotkeysListener,
} from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

vi.mock("@/features/find/highlight-registry", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/find/highlight-registry")
  >()),
  highlightsSupported: vi.fn(() => true),
}));

function Host({ children }: { children: ReactNode }) {
  useHotkeysListener();
  const filter = useRef<HTMLInputElement>(null);
  useHotkeyAction("focus-filter", () => filter.current?.focus());
  const binding = useEffectiveBindings().get("focus-filter");
  return (
    <>
      <input ref={filter} aria-label="filter" />
      <span>{binding}</span>
      {children}
    </>
  );
}

const latest: ProjectStatusUpdate = {
  id: "latest",
  body: "The zebra has arrived.",
  status: "ON_TRACK",
  startDate: null,
  targetDate: null,
  creator: null,
  createdAt: "2026-11-01T10:00:00Z",
  updatedAt: null,
};
const updates = [
  latest,
  { ...latest, id: "earlier", body: "Preparing for the zebra." },
  { ...latest, id: "oldest", body: null },
];
const toggle = () => screen.getByRole("button", { name: /Project status/ });
const landing = () => screen.getByRole("button", { name: "Add item" });

async function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = (findKey: string, rows: ProjectStatusUpdate[]) => (
    <QueryClientProvider client={client}>
      <Host>
        <button type="button">Add item</button>
        <ProjectStatusStrip
          findKey={findKey}
          updates={rows}
          truncated={false}
          viewerLogin={null}
          ghHost={null}
          writeHeldNote={undefined}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
          onFocusLost={() => landing().focus()}
        />
      </Host>
    </QueryClientProvider>
  );
  const result = render(view("project", updates));
  await screen.findByText("mod+f");
  await waitFor(() => expect(client.isFetching()).toBe(0));
  return (key: string, rows: ProjectStatusUpdate[]) =>
    result.rerender(view(key, rows));
}

async function expand() {
  const rerender = await mount();
  await userEvent.setup().click(toggle());
  return rerender;
}

const bar = () => screen.queryByRole("search", { name: "Find in page" });
const openByAction = () =>
  act(() => {
    dispatchAction("find-in-page");
  });

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(highlightsSupported).mockReturnValue(true);
  setPainterForTests(() => ({ paint: vi.fn(), clear: vi.fn() }));
});

afterEach(() => {
  cleanup();
  resetFindStoreForTests();
  setPainterForTests(null);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("find in a project's status update history", () => {
  it("opens nothing while the history is collapsed", async () => {
    await mount();
    expect(toggle()).toHaveTextContent("The zebra has arrived.");
    openByAction();
    expect(bar()).toBeNull();
    await userEvent.setup().click(toggle());
    openByAction();
    await waitFor(() => expect(bar()).not.toBeNull());
  });

  it("opens over an expanded history", async () => {
    await expand();
    openByAction();
    await waitFor(() => expect(bar()).not.toBeNull());
  });

  it("draws the bar's row under the toggle", async () => {
    await expand();
    openByAction();
    const search = await screen.findByRole("search", { name: "Find in page" });
    expect(toggle().nextElementSibling).toBe(search.parentElement);
  });

  it("counts two matches when the summary repeats one", async () => {
    await expand();
    expect(toggle()).toHaveTextContent("The zebra has arrived.");
    openByAction();
    const field = screen.getByRole("textbox", { name: "Find" });
    await userEvent.setup().type(field, "zebra");
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("1 of 2"),
    );
  });

  it("closes when the history is collapsed", async () => {
    await expand();
    openByAction();
    expect(bar()).not.toBeNull();
    await userEvent.setup().click(toggle());
    expect(bar()).toBeNull();
  });

  it("closes when the project key changes", async () => {
    const rerender = await expand();
    openByAction();
    expect(bar()).not.toBeNull();
    rerender("other", updates);
    expect(bar()).toBeNull();
  });

  it("returns focus to the board when a refresh removes the focused history row", async () => {
    const rerender = await expand();
    const row = screen.getAllByRole("listitem")[0];
    act(() => row.focus());
    expect(row).toHaveFocus();
    expect(bar()).toBeNull();
    rerender("project", []);
    await waitFor(() => expect(landing()).toHaveFocus());
  });

  it("leaves outside focus alone when a refresh empties the strip", async () => {
    const rerender = await expand();
    const filter = screen.getByLabelText("filter");
    await userEvent.setup().click(filter);
    expect(filter).toHaveFocus();
    expect(bar()).toBeNull();
    const focus = vi.spyOn(landing(), "focus");
    rerender("project", []);
    await act(() => new Promise((r) => requestAnimationFrame(() => r(null))));
    expect(focus).not.toHaveBeenCalled();
    expect(filter).toHaveFocus();
    focus.mockRestore();
  });

  it("measures toggle focus afresh each time a refresh empties the strip", async () => {
    const rerender = await mount();
    act(() => toggle().focus());
    expect(toggle()).toHaveFocus();
    rerender("project", []);
    expect(landing()).toHaveFocus();
    rerender("project", updates);
    await userEvent.setup().click(document.body);
    expect(document.activeElement).toBe(document.body);
    const focus = vi.spyOn(landing(), "focus");
    rerender("project", []);
    await act(() => new Promise((r) => requestAnimationFrame(() => r(null))));
    expect(focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
    focus.mockRestore();
  });

  it("closes when the last update leaves", async () => {
    const rerender = await expand();
    openByAction();
    expect(getSnapshot().openOn).not.toBeNull();
    expect(screen.getByRole("textbox", { name: "Find" })).toHaveFocus();
    rerender("project", []);
    expect(getSnapshot().openOn).toBeNull();
    expect(landing()).toHaveFocus();
  });

  it("leaves focus on the body when the last update leaves", async () => {
    const rerender = await expand();
    openByAction();
    expect(screen.getByRole("textbox", { name: "Find" })).toHaveFocus();
    await userEvent.setup().click(document.body);
    expect(document.activeElement).toBe(document.body);
    expect(getSnapshot().openOn).not.toBeNull();
    const focus = vi.spyOn(landing(), "focus");
    rerender("project", []);
    expect(getSnapshot().openOn).toBeNull();
    expect(focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
    focus.mockRestore();
  });

  it("keeps focus outside the strip when the last update leaves", async () => {
    const rerender = await expand();
    openByAction();
    const filter = screen.getByLabelText("filter");
    await userEvent.setup().click(filter);
    expect(filter).toHaveFocus();
    rerender("project", []);
    expect(getSnapshot().openOn).toBeNull();
    expect(filter).toHaveFocus();
  });

  it("closes on Escape pressed in the pane", async () => {
    await expand();
    openByAction();
    expect(bar()).not.toBeNull();
    const control = toggle();
    act(() => control.focus());
    expect(document.activeElement).toBe(control);
    fireEvent.keyDown(control, { key: "Escape", code: "Escape" });
    expect(bar()).toBeNull();
  });

  it("opens on the filter chord pressed in the pane", async () => {
    await expand();
    const user = userEvent.setup();
    const chord = "{Control>}f{/Control}";
    act(() => toggle().focus());
    await user.keyboard(chord);
    expect(bar()).not.toBeNull();
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    expect(document.activeElement).toBe(document.body);
    await user.keyboard(chord);
    expect(document.activeElement).toBe(screen.getByLabelText("filter"));
    expect(bar()).toBeNull();
  });
});
