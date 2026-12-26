// A filter change in a long list shows the highlighted row when it still matches, else
// the top of the results. A refetch, a typed space or a letter's case moves nothing.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { BlameFilePickerDialog } from "@/features/history/BlameFilePickerDialog";
import { MyWorkScreen } from "@/features/mywork/MyWorkScreen";
import { DependenciesCard } from "@/features/repository/insights/DependenciesCard";
import { RepositoryFilesDialog } from "@/features/repository/RepositoryFilesDialog";
import { CloneRepoDialog } from "@/features/welcome/CloneRepoDialog";
import {
  gitAiIgnoreVerdicts,
  gitListTracked,
  gitListUntracked,
  readRepoAiIgnore,
} from "@/lib/git/api";
import type { DependencyPackage, ForgeRepo, MyWorkItem } from "@/lib/git/types";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

const h = vi.hoisted(() => ({
  repos: { repos: [], ownedNamespaces: [] } as {
    repos: unknown[];
    ownedNamespaces: string[];
  },
  work: [] as unknown[],
}));

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  readRepoAiIgnore: vi.fn(),
  gitListTracked: vi.fn(),
  gitListUntracked: vi.fn(),
  gitAiIgnoreVerdicts: vi.fn(),
}));
vi.mock("@/lib/git/queries", async (importOriginal) => {
  const answered = {
    isPending: false,
    isSuccess: true,
    isError: false,
    isPaused: false,
    isFetching: false,
    isPlaceholderData: false,
    error: null,
    refetch: vi.fn(),
  };
  return {
    ...(await importOriginal<typeof import("@/lib/git/queries")>()),
    useForgeRepos: () => ({ ...answered, data: h.repos }),
    useMyWorkSources: () => ({
      ...answered,
      data: { github: true, gitlab: true, bitbucket: false },
    }),
    useForgeMyWork: (provider: string) => ({
      ...answered,
      data: {
        items: (h.work as MyWorkItem[]).filter((i) => i.provider === provider),
        truncated: false,
      },
    }),
  };
});

const REPO = "C:/repo";
const COUNT = 400;
const VIEWPORT = 300;
const DEEP = 3000;

/** Row `i` of a list: its number, its parity ("even" matches every other row), and a
 *  word all share. */
const label = (i: number) =>
  `f${String(i).padStart(3, "0")}-${i % 2 === 0 ? "even" : "odd"}-all`;
const labels = (count = COUNT) => Array.from({ length: count }, (_, i) => i);

// jsdom lays nothing out: a row takes `rowHeight`, a scroller is as tall as its spacer
// says, and an offset past that range reads clamped, as a browser's does. The scroll
// event follows a write by a frame.
let rowHeight = 30;
let writes: number[] = [];
const undo: (() => void)[] = [];
function define(proto: object, key: string, desc: PropertyDescriptor) {
  const original = Object.getOwnPropertyDescriptor(proto, key);
  Object.defineProperty(proto, key, { configurable: true, ...desc });
  undo.push(() => {
    if (original) Object.defineProperty(proto, key, original);
    else Reflect.deleteProperty(proto, key);
  });
}

beforeEach(() => {
  writes = [];
  const offsets = new WeakMap<Element, number>();
  define(HTMLElement.prototype, "clientWidth", { get: () => 400 });
  define(HTMLElement.prototype, "clientHeight", { get: () => VIEWPORT });
  define(HTMLElement.prototype, "offsetHeight", {
    get(this: HTMLElement) {
      return this.hasAttribute("data-index") ? rowHeight : 0;
    },
  });
  define(HTMLElement.prototype, "scrollHeight", {
    get(this: HTMLElement) {
      const spacer = this.firstElementChild as HTMLElement | null;
      return Math.max(
        Number.parseFloat(spacer?.style?.height || "0"),
        VIEWPORT,
      );
    },
  });
  define(HTMLElement.prototype, "scrollTop", {
    get(this: HTMLElement) {
      return Math.min(
        offsets.get(this) ?? 0,
        this.scrollHeight - this.clientHeight,
      );
    },
    set(this: HTMLElement, top: number) {
      offsets.set(this, Math.max(top, 0));
    },
  });
  define(HTMLElement.prototype, "scrollTo", {
    writable: true,
    value(this: HTMLElement, options?: ScrollToOptions) {
      if (typeof options?.top !== "number") return;
      writes.push(options.top);
      this.scrollTop = options.top;
      requestAnimationFrame(() => this.dispatchEvent(new Event("scroll")));
    },
  });
  vi.mocked(loadSettings).mockResolvedValue({
    ...DEFAULT_SETTINGS,
    aiIgnorePatterns: "",
  });
  vi.mocked(gitListUntracked).mockResolvedValue([]);
});
afterEach(() => {
  for (const u of undo.splice(0).reverse()) u();
});
afterAll(() => expect(unmockedCommands).toEqual([]));

/** Long enough for a write's scroll event and the virtualizer's own frames. */
const settle = () =>
  act(async () => {
    for (let i = 0; i < 6; i++)
      await new Promise((r) => requestAnimationFrame(r));
  });

const rowOf = (i: number) =>
  Array.from(document.querySelectorAll<HTMLElement>("[data-index]")).find((r) =>
    r.textContent?.includes(label(i)),
  );
function scroller(): HTMLElement {
  const el =
    document.querySelector("[data-index]")?.parentElement?.parentElement;
  if (!el) throw new Error("the list is not drawn");
  return el;
}
const inView = (i: number) => {
  const row = rowOf(i);
  if (!row) return false;
  const start = Number(row.style.transform.match(/translateY\((.+)px\)/)?.[1]);
  const top = scroller().scrollTop;
  return start >= top && start + rowHeight <= top + VIEWPORT;
};

async function scrollDeep() {
  const el = scroller();
  el.scrollTop = DEEP;
  fireEvent.scroll(el);
  await settle();
  expect(el.scrollTop).toBe(DEEP);
  writes = [];
}
async function type(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } });
  await settle();
}
async function press(target: HTMLElement) {
  fireEvent.click(target);
  await settle();
}
/** Highlights row `i` with the arrow keys, from no highlight. */
async function highlight(input: HTMLElement, i: number) {
  for (let n = 0; n <= i; n++) fireEvent.keyDown(input, { key: "ArrowDown" });
  await settle();
}

interface Drawn {
  input: HTMLElement;
  /** Answers the read again with one row more. */
  refetch: () => Promise<void>;
}
const newClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });

async function draw(client: QueryClient, el: () => ReactElement) {
  const tree = () => (
    <QueryClientProvider client={client}>{el()}</QueryClientProvider>
  );
  const view = render(tree());
  await settle();
  return () => view.rerender(tree());
}

const track = (rows: number[]) =>
  vi
    .mocked(gitListTracked)
    .mockResolvedValue(
      rows.map((i) => ({ path: label(i), undecodable: false })),
    );
async function drawTracked(el: () => ReactElement): Promise<Drawn> {
  rowHeight = 30;
  track(labels());
  const client = newClient();
  await draw(client, el);
  return {
    input: screen.getByRole("textbox", { name: "Filter tracked files" }),
    refetch: async () => {
      track(labels(COUNT + 1));
      await act(() => client.invalidateQueries());
      await settle();
    },
  };
}

const repo = (i: number): ForgeRepo => ({
  fullName: `me/${label(i)}`,
  owner: "me",
  name: label(i),
  private: false,
  archived: false,
  fork: false,
  cloneUrl: `https://github.com/me/${label(i)}.git`,
  sshUrl: "",
  description: null,
  pushedAt: null,
});
/** GitHub holds the even rows and GitLab the odd ones; every fifth row is an issue, and
 *  every third a pull request that asks for a review. */
const work = (i: number): MyWorkItem => {
  const provider = i % 2 === 0 ? "github" : "gitlab";
  const isPullRequest = i % 5 !== 4;
  return {
    number: 5000 + i,
    title: label(i),
    isPullRequest,
    isDraft: false,
    repoFullName: "acme/app",
    repoOwner: "acme",
    repoName: "app",
    host: `${provider}.com`,
    url: `https://${provider}.com/acme/app/${i}`,
    updatedAt: new Date(Date.UTC(2026, 0, 1) - i * 60_000).toISOString(),
    provider,
    reviewState: isPullRequest && i % 3 === 0 ? "requested" : "none",
  };
};
const pkg = (i: number): DependencyPackage => ({
  ecosystem: "npm",
  name: label(i),
  version: "1.0.0",
  direct: i % 2 === 0,
});

interface List {
  name: string;
  draw: () => Promise<Drawn>;
  /** What the list does with a highlighted row its filter hides. */
  hidden: "keeps" | "drops";
}
const FILES: List = {
  name: "Repository files",
  hidden: "keeps",
  draw: () =>
    drawTracked(() => (
      <RepositoryFilesDialog
        repoPath={REPO}
        open
        onOpenChange={() => undefined}
      />
    )),
};
const BLAME: List = {
  name: "the blame file picker",
  hidden: "keeps",
  draw: () =>
    drawTracked(() => (
      <BlameFilePickerDialog
        repoPath={REPO}
        open
        onOpenChange={() => undefined}
        onPick={() => undefined}
      />
    )),
};
const CLONE: List = {
  name: "the clone dialog",
  hidden: "drops",
  draw: async () => {
    rowHeight = 30;
    h.repos = { repos: labels().map(repo), ownedNamespaces: ["me"] };
    const again = await draw(newClient(), () => (
      <CloneRepoDialog open onOpenChange={() => undefined} prefill={null} />
    ));
    return {
      input: screen.getByRole("combobox", { name: "Filter your repositories" }),
      refetch: async () => {
        h.repos = {
          repos: labels(COUNT + 1).map(repo),
          ownedNamespaces: ["me"],
        };
        again();
        await settle();
      },
    };
  },
};
const WORK: List = {
  name: "My work",
  hidden: "keeps",
  draw: async () => {
    rowHeight = 33;
    h.work = labels().map(work);
    const again = await draw(newClient(), () => <MyWorkScreen />);
    return {
      input: screen.getByRole("combobox", { name: "Filter your work" }),
      refetch: async () => {
        h.work = labels(COUNT + 1).map(work);
        again();
        await settle();
      },
    };
  },
};
const DEPS: List = {
  name: "Dependencies",
  hidden: "drops",
  draw: async () => {
    rowHeight = 26;
    useUiStore.setState({ repoPath: REPO });
    let packages = labels().map(pkg);
    const again = await draw(newClient(), () => (
      <DependenciesCard
        data={{ available: true, total: packages.length, packages }}
        repoPath={REPO}
      />
    ));
    return {
      input: screen.getByRole("textbox", { name: "Filter dependencies" }),
      refetch: async () => {
        packages = labels(COUNT + 1).map(pkg);
        again();
        await settle();
      },
    };
  },
};
const uiBefore = useUiStore.getState();
afterEach(() => useUiStore.setState(uiBefore, true));

describe.each([FILES, BLAME, CLONE, WORK, DEPS])("$name", (list) => {
  it("shows the first matches after a filter typed far down", async () => {
    const { input } = await list.draw();
    await scrollDeep();
    await type(input, "even");
    expect(scroller().scrollTop).toBe(0);
    expect(inView(0)).toBe(true);
  });

  it("shows the first rows after the filter is cleared far down", async () => {
    const { input } = await list.draw();
    await type(input, "even");
    await scrollDeep();
    await type(input, "");
    expect(scroller().scrollTop).toBe(0);
  });

  it("moves nothing for a typed space or another letter case", async () => {
    const { input } = await list.draw();
    await scrollDeep();
    await type(input, " ");
    await type(input, "");
    expect(scroller().scrollTop).toBe(DEEP);
    await type(input, "even");
    await scrollDeep();
    await type(input, "EVEN");
    await type(input, "Even ");
    expect(scroller().scrollTop).toBe(DEEP);
    expect(writes).toEqual([]);
  });

  it("keeps its position when a refetch changes the rows", async () => {
    const { input, refetch } = await list.draw();
    await type(input, "all");
    await scrollDeep();
    await refetch();
    expect(scroller().scrollTop).toBe(DEEP);
    scroller().scrollTop = 1e6;
    fireEvent.scroll(scroller());
    await settle();
    // The new last row did arrive.
    expect(inView(COUNT)).toBe(true);
    expect(writes).toEqual([]);
  });
});

describe.each([FILES, BLAME, CLONE, WORK])(
  "$name, with a highlighted row",
  (list) => {
    it("brings the row into view when it still matches, never by way of the top", async () => {
      const { input } = await list.draw();
      await highlight(input, 20);
      await scrollDeep();
      await type(input, "even");
      expect(inView(20)).toBe(true);
      expect(writes.length).toBeGreaterThan(0);
      expect(writes).not.toContain(0);
    });

    it("goes to the top when the filter hides the row", async () => {
      const { input } = await list.draw();
      await highlight(input, 20);
      await scrollDeep();
      await type(input, "odd");
      expect(scroller().scrollTop).toBe(0);
      expect(inView(1)).toBe(true);
    });

    it("follows the same rule when the filter is cleared", async () => {
      const { input } = await list.draw();
      await highlight(input, 20);
      await type(input, "even");
      await scrollDeep();
      await type(input, "");
      expect(inView(20)).toBe(true);
      expect(writes).not.toContain(0);
    });

    it("follows the same rule when the filter that hid the row is cleared", async () => {
      const { input } = await list.draw();
      await highlight(input, 20);
      await type(input, "odd");
      await scrollDeep();
      await type(input, "");
      if (list.hidden === "keeps") expect(inView(20)).toBe(true);
      else expect(scroller().scrollTop).toBe(0);
    });

    it("keeps its position on a refetch while the row is off screen", async () => {
      const { input, refetch } = await list.draw();
      await highlight(input, 20);
      await scrollDeep();
      await refetch();
      expect(scroller().scrollTop).toBe(DEEP);
      expect(writes).toEqual([]);
    });

    it("still follows the arrow keys", async () => {
      const { input } = await list.draw();
      await highlight(input, 20);
      expect(inView(20)).toBe(true);
      await scrollDeep();
      expect(inView(20)).toBe(false);
      fireEvent.keyDown(input, { key: "ArrowDown" });
      await settle();
      expect(inView(21)).toBe(true);
    });
  },
);

describe("Repository files, on the AI-excluded tab", () => {
  it("a rule and Show all each count as a filter change", async () => {
    rowHeight = 48;
    track(labels());
    vi.mocked(readRepoAiIgnore).mockResolvedValue(["*even*", "*odd*"]);
    vi.mocked(gitAiIgnoreVerdicts).mockResolvedValue(
      labels().map((i) => ({
        path: label(i),
        patternIndex: i % 2,
        pattern: i % 2 === 0 ? "*even*" : "*odd*",
        negated: false,
      })),
    );
    await draw(newClient(), () => (
      <RepositoryFilesDialog
        repoPath={REPO}
        open
        onOpenChange={() => undefined}
        initialTab="ai"
      />
    ));
    await scrollDeep();
    await press(screen.getByRole("button", { name: /\*even\*/ }));
    expect(scroller().scrollTop).toBe(0);
    expect(inView(0)).toBe(true);

    await scrollDeep();
    await press(screen.getByRole("button", { name: "Show all" }));
    expect(scroller().scrollTop).toBe(0);
  });
});

describe("the clone dialog, over a filter that matched nothing", () => {
  it("is at the top once the filter is cleared", async () => {
    const { input } = await CLONE.draw();
    await scrollDeep();
    await type(input, "nothing like it");
    screen.getByText("No repositories match.");
    await type(input, "");
    expect(scroller().scrollTop).toBe(0);
    expect(inView(0)).toBe(true);
  });
});

describe("My work's other filters", () => {
  it.each([
    [
      "a source",
      () =>
        within(screen.getByRole("group", { name: "Forges" })).getByRole(
          "button",
          { name: /^GitHub/ },
        ),
    ],
    [
      "a review pick",
      () =>
        within(screen.getByRole("tablist", { name: "Review" })).getByRole(
          "tab",
          { name: /^To review/ },
        ),
    ],
    ["a tab", () => screen.getByRole("tab", { name: /^Pull requests/ })],
  ])("%s counts as a filter change", async (_name, control) => {
    await WORK.draw();
    await scrollDeep();
    await press(control());
    expect(scroller().scrollTop).toBe(0);
    expect(inView(0)).toBe(true);
  });
});

describe("My work's source chips", () => {
  const forges = () => within(screen.getByRole("group", { name: "Forges" }));
  const github = () => forges().getByRole("button", { name: /^GitHub/ });
  const EVEN = labels().filter((i) => i % 2 === 0);
  /** 200 GitHub rows and one GitLab row. */
  async function drawMixed() {
    rowHeight = 33;
    h.work = [...EVEN, 1].map(work);
    const again = await draw(newClient(), () => <MyWorkScreen />);
    return async (rows: number[]) => {
      h.work = rows.map(work);
      again();
      await settle();
    };
  }

  it("move nothing when a refresh drops the other source's last row", async () => {
    const refresh = await drawMixed();
    await press(github());
    await scrollDeep();
    await refresh(EVEN);
    // The chips went with the second source.
    expect(screen.queryByRole("group", { name: "Forges" })).toBeNull();
    expect(writes).toEqual([]);
    expect(scroller().scrollTop).toBe(DEEP);
  });

  it("move the list on a second press after a refresh released the first", async () => {
    const refresh = await drawMixed();
    await press(github());
    await refresh(EVEN);
    await refresh([...EVEN, 1]);
    expect(github()).toHaveAttribute("aria-pressed", "false");
    await scrollDeep();
    await press(github());
    expect(scroller().scrollTop).toBe(0);
    expect(inView(0)).toBe(true);
  });

  it("move the list when Clear filters releases them", async () => {
    await drawMixed();
    await press(github());
    await scrollDeep();
    act(() => {
      expect(dispatchAction("my-work-clear-filters")).toBe(true);
    });
    await settle();
    expect(github()).toHaveAttribute("aria-pressed", "false");
    expect(scroller().scrollTop).toBe(0);
  });

  it("leave the list alone when a refresh drops the last pull request under a review pick", async () => {
    rowHeight = 33;
    const issues = labels().map((i) => ({ ...work(i), isPullRequest: false }));
    const pull = { ...work(0), url: "https://github.com/acme/app/9999" };
    h.work = [...issues, pull];
    const again = await draw(newClient(), () => <MyWorkScreen />);
    await press(
      within(screen.getByRole("tablist", { name: "Review" })).getByRole("tab", {
        name: /^To review/,
      }),
    );
    await press(screen.getByRole("tab", { name: /^Issues/ }));
    await scrollDeep();
    h.work = issues;
    again();
    await settle();
    expect(screen.queryByRole("tablist", { name: "Review" })).toBeNull();
    expect(writes).toEqual([]);
    expect(scroller().scrollTop).toBe(DEEP);
  });
});

describe("Dependencies' Direct only", () => {
  it("counts as a filter change, both ways", async () => {
    await DEPS.draw();
    const direct = screen.getByRole("button", { name: "Direct only" });
    await scrollDeep();
    await press(direct);
    expect(scroller().scrollTop).toBe(0);
    await scrollDeep();
    await press(direct);
    expect(scroller().scrollTop).toBe(0);
  });
});
