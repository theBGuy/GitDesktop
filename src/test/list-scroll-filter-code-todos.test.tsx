import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodeTodosPanel } from "@/features/code-todos/CodeTodosPanel";
import { TabPanel } from "@/features/repository/TabPanel";
import { gitTodoScan } from "@/lib/git/api";
import type { TodoScan, TodoScanItem } from "@/lib/git/types";
import type { RepoTabEntry } from "@/lib/repo-tabs/store";
import { __resetListScrollForTests } from "@/lib/stores/list-scroll";
import { __resetRepoPlacesForTests } from "@/lib/stores/repo-place";
import { useUiStore } from "@/lib/stores/ui";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitTodoScan: vi.fn(),
}));
// Both folders have a tab, so the store's own landings save and restore their places.
vi.mock("@/lib/repo-tabs/store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/repo-tabs/store")>();
  return {
    ...real,
    tabForPath: (path: string | null) =>
      path === A || path === B
        ? ({ identity: path, path, name: path } as RepoTabEntry)
        : real.tabForPath(path),
  };
});

const A = "C:/repo-a";
const B = "C:/repo-b";
const VIEWPORT = 600;
const HEADER = 28;
const ROW = 32;
const st = () => useUiStore.getState();

/** Two hundred todos, ten per file, so every eleventh row is a header. Every second
 *  one says "keep"; the other half are FIXMEs. */
const todo = (repo: string, i: number): TodoScanItem => ({
  path: `${repo === A ? "a" : "b"}/file${String(Math.floor(i / 10)).padStart(2, "0")}.ts`,
  line: (i % 10) + 1,
  marker: i % 2 === 0 ? "TODO" : "FIXME",
  text: `todo ${i} ${i % 2 === 0 ? "keep" : "drop"}`,
});
const todos = (repo: string) =>
  Array.from({ length: 200 }, (_, i) => todo(repo, i));
const keyOf = (i: number, repo = A) => {
  const t = todo(repo, i);
  return `${t.path}:${t.line}`;
};
/** The offset of todo `i`'s row with nothing filtered or collapsed. */
const startOf = (i: number) => (Math.floor(i / 10) + 1) * HEADER + i * ROW;

let scan: (repo: string, markers: string[]) => Promise<TodoScan>;
const answer = (items: TodoScanItem[], markers: string[]): TodoScan => ({
  items: items.filter((t) => markers.includes(t.marker)),
  truncated: false,
});

/** jsdom lays nothing out and has no `Element.scrollTo`: each scroller gets a 600px
 *  viewport over its sizer's height, rows measure what the list estimates, and
 *  `scrollTo` clamps at the end and records each write. `cap` stands for a shorter
 *  end, as while rows still arrive. */
function layoutShims() {
  const range = { cap: Number.POSITIVE_INFINITY };
  const calls: number[] = [];
  const undo: (() => void)[] = [];
  const define = (proto: object, key: string, desc: PropertyDescriptor) => {
    const original = Object.getOwnPropertyDescriptor(proto, key);
    Object.defineProperty(proto, key, { configurable: true, ...desc });
    undo.push(() => {
      if (original) Object.defineProperty(proto, key, original);
      else Reflect.deleteProperty(proto, key);
    });
  };
  define(Element.prototype, "scrollTo", {
    writable: true,
    value(this: Element, options?: ScrollToOptions) {
      if (typeof options?.top !== "number") return;
      calls.push(options.top);
      const end = this.scrollHeight - this.clientHeight;
      this.scrollTop = Math.max(0, Math.min(options.top, end));
    },
  });
  define(HTMLElement.prototype, "clientHeight", { get: () => VIEWPORT });
  define(HTMLElement.prototype, "clientWidth", { get: () => 300 });
  define(HTMLElement.prototype, "scrollHeight", {
    get(this: HTMLElement) {
      const sizer = this.firstElementChild;
      const full =
        sizer instanceof HTMLElement
          ? Number.parseFloat(sizer.style.height)
          : 0;
      return Math.max(VIEWPORT, Math.min(full || 0, range.cap + VIEWPORT));
    },
  });
  define(HTMLElement.prototype, "offsetHeight", {
    get(this: HTMLElement) {
      if (!this.hasAttribute("data-index")) return 0;
      return this.querySelector("[aria-expanded]") ? HEADER : ROW;
    },
  });
  return {
    calls,
    range,
    restore: () => {
      for (const u of undo.reverse()) u();
    },
  };
}
let shims: ReturnType<typeof layoutShims>;

/** Delivers a resize to every observer watching the resized element. */
function stubResizeObserver() {
  const observers: { cb: (e: unknown[]) => void; targets: Set<Element> }[] = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly o: (typeof observers)[number];
      constructor(cb: (e: unknown[]) => void) {
        this.o = { cb, targets: new Set() };
        observers.push(this.o);
      }
      observe(target: Element) {
        this.o.targets.add(target);
      }
      unobserve(target: Element) {
        this.o.targets.delete(target);
      }
      disconnect() {
        this.o.targets.clear();
      }
    },
  );
  return (target: Element) =>
    act(() => {
      for (const o of observers) if (o.targets.has(target)) o.cb([]);
    });
}

beforeEach(() => {
  shims = layoutShims();
  __resetListScrollForTests();
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ view: "repo", repoPath: A, repoTab: "code-todos" });
  scan = async (repo, markers) => answer(todos(repo), markers);
  vi.mocked(gitTodoScan).mockImplementation((repo, markers) =>
    scan(repo, markers),
  );
});
afterEach(() => {
  // Unmounted first, so no mounted panel renders the store's reset.
  cleanup();
  vi.unstubAllGlobals();
  __resetRepoPlacesForTests();
  __resetListScrollForTests();
  useUiStore.setState(useUiStore.getInitialState(), true);
  shims.restore();
});

/** The panel as RepositoryView mounts it: under the live path, in its tab. */
function Live() {
  const repo = useUiStore((s) => s.repoPath) ?? "";
  const shown = useUiStore((s) => s.repoTab === "code-todos");
  return (
    <TabPanel active={shown}>
      <CodeTodosPanel repoPath={repo} active={shown} />
    </TabPanel>
  );
}
function renderPanel(strict = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const tree = (
    <QueryClientProvider client={client}>
      <Live />
    </QueryClientProvider>
  );
  render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  return client;
}

const port = () => screen.getByRole("listbox", { name: "Code TODOs" });
const rowsDrawn = (repo = A) =>
  waitFor(() =>
    expect(
      port().querySelector(`[data-row^="${repo === A ? "a" : "b"}/"]`),
    ).not.toBeNull(),
  );
/** Lets every scroll command in flight settle, sending the event a browser would. */
async function rest() {
  for (let i = 0; i < 4; i++)
    await act(async () => {
      fireEvent.scroll(port());
      await new Promise((r) => setTimeout(r, 20));
    });
}
function userScroll(top: number) {
  port().scrollTop = top;
  act(() => {
    fireEvent.scroll(port());
  });
  expect(st().listScroll["code-todos"]).toBe(top);
}
const type = (value: string) =>
  fireEvent.change(screen.getByPlaceholderText("Filter by text or path"), {
    target: { value },
  });
const chip = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));
const select = (i: number, repo = A) =>
  act(() => st().setSelectedTodo(todo(repo, i)));

/** The rows drawn, the list scrolled to `top` by the user, nothing in flight. */
async function scrolledTo(top: number, selected?: number) {
  const client = renderPanel();
  await rowsDrawn();
  if (selected !== undefined) select(selected);
  await rest();
  userScroll(top);
  await rest();
  expect(port().scrollTop).toBe(top);
  shims.calls.length = 0;
  return client;
}

function expectAtTop() {
  expect(port().scrollTop).toBe(0);
  expect(st().listScroll["code-todos"] ?? 0).toBe(0);
}
/** Todo `i`'s row is drawn wholly inside the viewport, off the top, and stored. */
async function expectInView(i: number, repo = A) {
  const top = port().scrollTop;
  expect(top).toBeGreaterThan(0);
  await rest();
  expect(port().scrollTop).toBe(top);
  expect(st().listScroll["code-todos"]).toBe(top);
  const row = port()
    .querySelector(`[data-row="${keyOf(i, repo)}"]`)
    ?.closest<HTMLElement>("[data-index]");
  if (!row) throw new Error(`todo ${i} is not drawn`);
  const start = Number(/translateY\((\d+)px\)/.exec(row.style.transform)?.[1]);
  expect(start).toBeGreaterThanOrEqual(top);
  expect(start + ROW).toBeLessThanOrEqual(top + VIEWPORT);
}
/** Nothing moved the list: every write recorded repeats the offset it was at. */
async function expectUnmoved(top: number) {
  await rest();
  expect(shims.calls.filter((c) => c !== top)).toEqual([]);
  expect(port().scrollTop).toBe(top);
  expect(st().listScroll["code-todos"]).toBe(top);
}

describe("typing in the filter", () => {
  it("shows the top with no todo selected", async () => {
    await scrolledTo(6000);
    type("keep");
    expectAtTop();
    await rest();
    expectAtTop();
  });

  it("keeps the selected todo in view when its place in the list is unchanged", async () => {
    await scrolledTo(6000, 25);
    type("file0");
    await expectInView(25);
    expect(port().scrollTop).toBe(startOf(25));
  });

  it("keeps the selected todo in view when its place in the list changes", async () => {
    await scrolledTo(300, 180);
    type("keep");
    await expectInView(180);
  });

  it("brings the selected todo back into view when the filter is cleared", async () => {
    await scrolledTo(300, 180);
    type("keep");
    await rest();
    userScroll(40);
    type("");
    await expectInView(180);
  });

  it("shows the top when it hides the selected todo", async () => {
    await scrolledTo(6000, 25);
    type("keep");
    expectAtTop();
    await rest();
    expectAtTop();
  });

  it("shows the top when the selected todo's group is collapsed", async () => {
    await scrolledTo(0, 24);
    fireEvent.click(screen.getByRole("button", { name: /file02\.ts/ }));
    await rest();
    userScroll(5000);
    type("keep");
    expectAtTop();
    await rest();
    expectAtTop();
  });

  it("moves nothing for a space or a change of letter case", async () => {
    await scrolledTo(6000, 25);
    type("keep");
    await rest();
    userScroll(2000);
    await rest();
    shims.calls.length = 0;
    type("keep ");
    await expectUnmoved(2000);
    type("KEEP ");
    await expectUnmoved(2000);
  });
});

describe("a marker chip", () => {
  it("shows the top when its set was scanned before", async () => {
    await scrolledTo(0);
    chip("FIXME");
    await rowsDrawn();
    chip("FIXME");
    await rest();
    userScroll(6000);
    chip("FIXME");
    // The cached rows are drawn in the press's own commit.
    expect(port().querySelector('[data-row="a/file00.ts:2"]')).toBeNull();
    expectAtTop();
    await rest();
    expectAtTop();
  });

  it("opens a new set's rows at the top with no todo selected", async () => {
    await scrolledTo(6000);
    chip("FIXME");
    expect(screen.queryByRole("listbox")).toBeNull();
    await rowsDrawn();
    expectAtTop();
    expect(st().listScroll["code-todos"]).toBe(0);
    await rest();
    expectAtTop();
  });

  it("opens a new set's rows at the selected todo", async () => {
    await scrolledTo(300, 180);
    chip("FIXME");
    expect(screen.queryByRole("listbox")).toBeNull();
    await rowsDrawn();
    await expectInView(180);
  });
});

describe("with the filter unchanged", () => {
  const above = (n: number): TodoScanItem[] =>
    Array.from({ length: n }, (_, i) => ({
      path: "a/a-new.ts",
      line: i + 1,
      marker: "TODO",
      text: `new ${i}`,
    }));

  it.each([undefined, 150])(
    "a rescan that adds rows above moves nothing, selected %s",
    async (selected) => {
      const client = await scrolledTo(1000, selected);
      scan = async (repo, markers) =>
        answer([...above(5), ...todos(repo)], markers);
      await act(() => client.refetchQueries());
      await waitFor(() =>
        expect(port().firstElementChild).toHaveStyle({
          height: `${21 * HEADER + 205 * ROW}px`,
        }),
      );
      await expectUnmoved(1000);
    },
  );

  /** A rescan that finds every todo but the ones listed. */
  async function rescan(client: QueryClient, ...gone: number[]) {
    scan = async (repo, markers) =>
      answer(
        todos(repo).filter((_, i) => !gone.includes(i)),
        markers,
      );
    await act(() => client.refetchQueries());
    await rest();
  }

  it("a rescan that finds the selected todo again moves nothing", async () => {
    const client = await scrolledTo(5000, 25);
    await rescan(client, 25);
    await rescan(client);
    await expectUnmoved(5000);
  });

  it("the same moves nothing under a filter typed before", async () => {
    const client = await scrolledTo(0, 25);
    await rescan(client, 25);
    type("file");
    await rest();
    fireEvent.pointerDown(port());
    userScroll(3000);
    shims.calls.length = 0;
    await rescan(client);
    await expectUnmoved(3000);
  });

  it("the same moves nothing when it left while its group was collapsed", async () => {
    const client = await scrolledTo(0, 25);
    const header = () => screen.getByRole("button", { name: /file02[.]ts/ });
    fireEvent.click(header());
    await rescan(client, 25);
    fireEvent.click(header());
    await rest();
    userScroll(5000);
    shims.calls.length = 0;
    await rescan(client);
    await expectUnmoved(5000);
  });

  it("expanding its group brings it into view after rescans under the fold", async () => {
    const client = await scrolledTo(0, 39);
    const top = 3 * (HEADER + 10 * ROW) + HEADER - VIEWPORT;
    userScroll(top);
    const header = () => screen.getByRole("button", { name: /file03[.]ts/ });
    fireEvent.click(header());
    await rescan(client, 39);
    await rescan(client);
    expect(port().scrollTop).toBe(top);
    fireEvent.click(header());
    await rest();
    expect(port().scrollTop).toBe(startOf(39) + ROW - VIEWPORT);
  });

  it.each([
    ["one in the list", 150],
    ["one no longer found", 199],
  ])(
    "selecting a todo again after %s brings it into view",
    async (_, other) => {
      const client = await scrolledTo(0, 25);
      await rescan(client, 199);
      select(other);
      await rest();
      userScroll(5000);
      await rest();
      select(25);
      await rest();
      expect(port().scrollTop).toBe(startOf(25));
    },
  );

  it.each([undefined, 150])(
    "collapsing a group above moves nothing, selected %s",
    async (selected) => {
      await scrolledTo(1000, selected);
      fireEvent.click(screen.getByRole("button", { name: /file03\.ts/ }));
      expect(port().firstElementChild).toHaveStyle({
        height: `${20 * HEADER + 190 * ROW}px`,
      });
      await expectUnmoved(1000);
    },
  );

  it("expanding the selected todo's group brings it into view", async () => {
    // The group's header sits at the foot of the viewport, its rows past it.
    await scrolledTo(0, 39);
    const top = 3 * (HEADER + 10 * ROW) + HEADER - VIEWPORT;
    userScroll(top);
    await rest();
    const header = () => screen.getByRole("button", { name: /file03\.ts/ });
    fireEvent.click(header());
    await rest();
    expect(port().scrollTop).toBe(top);
    fireEvent.click(header());
    await rest();
    expect(port().scrollTop).toBe(startOf(39) + ROW - VIEWPORT);
    await expectInView(39);
  });

  it("selecting another todo brings it into view", async () => {
    await scrolledTo(300, 25);
    select(150);
    await rest();
    await expectInView(150);
  });

  it("hiding and showing the tab moves nothing", async () => {
    await scrolledTo(300, 150);
    act(() => st().setRepoTab("changes"));
    await act(async () => undefined);
    act(() => st().setRepoTab("code-todos"));
    await expectUnmoved(300);
  });
});

describe("a repository's own offset", () => {
  // A repository opened for the first time lands on Changes.
  const openRepo = (root: string) =>
    act(() => {
      st().openRepo({ root, name: root });
      st().setRepoTab("code-todos");
    });

  it("is restored on each landing, whatever the other's filters", async () => {
    await scrolledTo(6000);
    type("keep");
    await rest();
    userScroll(2000);
    openRepo(B);
    await rowsDrawn(B);
    chip("TODO");
    await rowsDrawn(B);
    type("drop");
    await rest();
    userScroll(1500);

    openRepo(A);
    await rowsDrawn(A);
    await waitFor(() => expect(port().scrollTop).toBe(2000));
    await rest();
    expect(port().scrollTop).toBe(2000);
    expect(st().listScroll["code-todos"]).toBe(2000);

    openRepo(B);
    await rowsDrawn(B);
    await waitFor(() => expect(port().scrollTop).toBe(1500));
    await rest();
    expect(port().scrollTop).toBe(1500);
    expect(st().listScroll["code-todos"]).toBe(1500);
  });

  /** A visit with `selected`, whose first scan leaves out the todos `gone`. */
  async function returned(
    selected: number,
    gone: number[],
    strict = false,
    saved: number | null = 3000,
  ) {
    const without = (skip: number[]) => async (repo: string, m: string[]) =>
      answer(
        todos(repo).filter((_, i) => !skip.includes(i)),
        m,
      );
    scan = without(gone);
    useUiStore.setState({
      selectedTodo: todo(A, selected),
      listScroll: saved === null ? {} : { "code-todos": saved },
    });
    const client = renderPanel(strict);
    await rowsDrawn();
    await rest();
    expect(port().scrollTop).toBe(saved ?? 0);
    shims.calls.length = 0;
    return async () => {
      scan = without([]);
      await act(() => client.refetchQueries());
      await rest();
    };
  }

  it.each([
    ["saved", 3000, false],
    ["saved", 3000, true],
    ["not saved", null, false],
    ["not saved", null, true],
  ])(
    "%s (%s) leaves the user where they scrolled when a rescan finds the selected todo, strict %s",
    async (_, saved, strict) => {
      const rescanAll = await returned(25, [25], strict, saved);
      userScroll(5000);
      await rest();
      shims.calls.length = 0;
      await rescanAll();
      await expectUnmoved(5000);
    },
  );

  it("is kept when the first scan finds the selected todo", async () => {
    const rescanAll = await returned(25, []);
    await expectUnmoved(3000);
    await rescanAll();
    await expectUnmoved(3000);
  });

  it("gives way to a todo selected after a return that found none", async () => {
    await returned(25, [25]);
    select(150);
    await rest();
    await expectInView(150);
  });

  it("gives way to unfolding the selected todo's group after a return", async () => {
    const rescanAll = await returned(99, [99]);
    await rescanAll();
    const header = () => screen.getByRole("button", { name: /file09[.]ts/ });
    // The group's header at the foot of the viewport, its rows past it.
    const top = 9 * (HEADER + 10 * ROW) + HEADER - VIEWPORT;
    userScroll(top);
    await rest();
    fireEvent.click(header());
    await rest();
    fireEvent.click(header());
    await rest();
    expect(port().scrollTop).toBe(startOf(99) + ROW - VIEWPORT);
  });

  it("missing, the selected todo is shown once it is first drawn", async () => {
    select(150);
    renderPanel();
    await rowsDrawn();
    await expectInView(150);
  });

  it("missing after a switch, the selected todo is shown once its scan lands", async () => {
    await scrolledTo(0);
    let land = () => undefined as undefined;
    const held = new Promise<void>((resolve) => {
      land = () => void resolve();
    });
    scan = async (repo, markers) => {
      await held;
      return answer(todos(repo), markers);
    };
    act(() =>
      useUiStore.setState((s) => ({
        repoPath: B,
        repoVisit: s.repoVisit + 1,
        selectedTodo: todo(B, 150),
        listScroll: {},
      })),
    );
    expect(screen.queryByRole("listbox")).toBeNull();
    await act(async () => land());
    await rowsDrawn(B);
    await expectInView(150, B);
  });

  // Todo 48 sits past the capped end unfiltered, and within it once filtered.
  it.each([undefined, 48])(
    "gives way for good to a filter typed while its restore is pending, selected %s",
    async (selected) => {
      const resize = stubResizeObserver();
      shims.range.cap = 400;
      useUiStore.setState({ listScroll: { "code-todos": 3000 } });
      if (selected !== undefined) select(selected);
      renderPanel();
      await rowsDrawn();
      expect(port().scrollTop).toBe(400);
      expect(st().listScroll["code-todos"]).toBe(3000);
      type("keep");
      const landed = selected === undefined ? 0 : 940 - VIEWPORT;
      expect(port().scrollTop).toBe(landed);
      expect(st().listScroll["code-todos"]).toBe(landed);
      await rest();
      shims.range.cap = Number.POSITIVE_INFINITY;
      shims.calls.length = 0;
      resize(port());
      resize(port().firstElementChild as Element);
      await rest();
      expect(shims.calls).not.toContain(3000);
      if (selected === undefined) expectAtTop();
      else await expectInView(selected);
    },
  );

  it.each(["text", "chip"])(
    "is not applied when the %s changes over the scan's skeleton",
    async (what) => {
      let land = () => undefined as undefined;
      const held = new Promise<void>((resolve) => {
        land = () => void resolve();
      });
      scan = async (repo, markers) => {
        await held;
        return answer(todos(repo), markers);
      };
      useUiStore.setState({ listScroll: { "code-todos": 2000 } });
      renderPanel();
      expect(screen.queryByRole("listbox")).toBeNull();
      if (what === "text") type("keep");
      else chip("FIXME");
      await act(async () => land());
      await rowsDrawn();
      expect(shims.calls).not.toContain(2000);
      expectAtTop();
      expect(st().listScroll["code-todos"]).toBe(0);
      await rest();
      expectAtTop();
    },
  );
});
