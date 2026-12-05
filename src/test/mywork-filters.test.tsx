import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { MyWorkScreen } from "@/features/mywork/MyWorkScreen";
import type {
  ForgeProvider,
  MyWorkItem,
  MyWorkReviewState,
} from "@/lib/git/types";
import {
  dispatchAction,
  getAvailableSnapshot,
} from "@/lib/hotkeys/handler-registry";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

const data = vi.hoisted(() => ({ items: [] as MyWorkItem[] }));

// Every forge configured; each leg answers with its own rows, so a test lays
// out any mix of sources by the rows it lists.
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useMyWorkSources: () => ({
    data: { github: true, gitlab: true, bitbucket: true },
    isPending: false,
    isSuccess: true,
    isError: false,
    isFetching: false,
    error: null,
    refetch: vi.fn(),
  }),
  useForgeMyWork: (provider: string) => ({
    data: {
      items: data.items.filter((i) => i.provider === provider),
      truncated: false,
    },
    isPending: false,
    isSuccess: true,
    isError: false,
    isPaused: false,
    isFetching: false,
    isPlaceholderData: false,
    error: null,
    refetch: vi.fn(),
  }),
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useSettings: () => ({ data: { recentRepos: [] } }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

const HOST: Record<ForgeProvider, string> = {
  github: "github.com",
  gitlab: "gitlab.com",
  bitbucket: "bitbucket.org",
};

let seq = 0;
function row(
  provider: ForgeProvider,
  opts: {
    host?: string;
    issue?: boolean;
    review?: MyWorkReviewState;
  } = {},
): MyWorkItem {
  seq += 1;
  const host = opts.host ?? HOST[provider];
  const isPullRequest = opts.issue !== true;
  return {
    number: seq,
    title: `${provider} item ${seq}`,
    isPullRequest,
    isDraft: false,
    repoFullName: `acme/r${seq}`,
    repoOwner: "acme",
    repoName: `r${seq}`,
    host,
    url: `https://${host}/acme/r${seq}/${isPullRequest ? "pull" : "issues"}/${seq}`,
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(),
    provider,
    reviewState: isPullRequest ? (opts.review ?? "none") : "none",
  };
}

const closeMyWork = vi.fn();

beforeEach(() => {
  seq = 0;
  data.items = [];
  closeMyWork.mockReset();
  useUiStore.setState({ view: "mywork", closeMyWork });
});

afterEach(() => cleanup());

afterAll(() => expect(unmockedCommands).toEqual([]));

// jsdom lays nothing out; a fixed client size gives the virtualizer a viewport.
const CLIENT_SIZE = { clientWidth: 800, clientHeight: 600 } as const;
beforeAll(() => {
  for (const [k, v] of Object.entries(CLIENT_SIZE)) {
    Object.defineProperty(HTMLElement.prototype, k, {
      configurable: true,
      get: () => v,
    });
  }
});
afterAll(() => {
  for (const k of Object.keys(CLIENT_SIZE)) {
    Reflect.deleteProperty(HTMLElement.prototype, k);
  }
});

const tree = (client: QueryClient) => (
  <QueryClientProvider client={client}>
    <MyWorkScreen />
  </QueryClientProvider>
);

function renderScreen({ focus = true } = {}) {
  const user = userEvent.setup();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(tree(client));
  const input = screen.getByRole("combobox", { name: "Filter your work" });
  if (focus) input.focus();
  // A fresh element, so the screen re-renders and re-reads the mocked legs.
  return { ...view, user, input, again: () => view.rerender(tree(client)) };
}

const shown = () =>
  screen
    .queryAllByRole("option")
    .map((o) => o.getAttribute("data-my-work-url"));
const urls = (items: MyWorkItem[]) => items.map((i) => i.url);
const sorted = (xs: (string | null)[]) => [...xs].sort();

const forges = () => screen.queryByRole("group", { name: "Forges" });
const chips = () => within(forges() as HTMLElement).getAllByRole("button");
const chip = (name: RegExp) =>
  within(forges() as HTMLElement).getByRole("button", { name });
const reviewSwitch = () => screen.queryByRole("tablist", { name: "Review" });
const segment = (name: RegExp) =>
  within(reviewSwitch() as HTMLElement).getByRole("tab", { name });
const kindTab = (name: RegExp) => screen.getByRole("tab", { name });
/** The trailing count a tab, segment or chip shows. */
const countOf = (el: HTMLElement) =>
  Number(el.textContent?.match(/(\d+)$/)?.[1] ?? Number.NaN);

describe("layout and visibility", () => {
  it("L1-L2: no second row with one source and only issues", () => {
    data.items = [
      row("github", { issue: true }),
      row("github", { issue: true }),
    ];
    renderScreen();
    expect(forges()).toBeNull();
    expect(reviewSwitch()).toBeNull();
  });

  it("L2: the Review switch alone with one source holding a pull request", () => {
    data.items = [row("github"), row("github", { issue: true })];
    renderScreen();
    expect(forges()).toBeNull();
    expect(reviewSwitch()).not.toBeNull();
  });

  it("L2: the chips alone with two sources and only issues", () => {
    data.items = [
      row("github", { issue: true }),
      row("gitlab", { issue: true }),
    ];
    renderScreen();
    expect(chips()).toHaveLength(2);
    expect(reviewSwitch()).toBeNull();
  });

  it("L2/S1/S2: both groups; one chip per source with the host once a forge has two", () => {
    data.items = [
      row("gitlab", { host: "git.example.com" }),
      row("github"),
      row("gitlab"),
      row("bitbucket", { issue: true }),
    ];
    renderScreen();
    expect(reviewSwitch()).not.toBeNull();
    expect(chips().map((c) => c.textContent)).toEqual([
      "GitHub1",
      "GitLab · git.example.com1",
      "GitLab · gitlab.com1",
      "Bitbucket1",
    ]);
  });

  it("S2: two GitLab hosts and nothing else still show the chip group", () => {
    data.items = [row("gitlab"), row("gitlab", { host: "Git.Example.com" })];
    renderScreen();
    expect(chips().map((c) => c.textContent)).toEqual([
      "GitLab · git.example.com1",
      "GitLab · gitlab.com1",
    ]);
  });
});

describe("sources", () => {
  it("S3/S4/C1/C2: pressing narrows, counts follow, releasing shows everything", async () => {
    const gh = [row("github"), row("github", { issue: true })];
    const gl = [row("gitlab"), row("gitlab")];
    const bb = [row("bitbucket", { issue: true })];
    data.items = [...gh, ...gl, ...bb];
    const { user } = renderScreen();
    expect(forges()).toHaveAttribute("role", "group");
    expect(
      chips().every((c) => c.getAttribute("aria-pressed") === "false"),
    ).toBe(true);
    expect(countOf(kindTab(/^All/))).toBe(5);

    await user.click(chip(/^GitLab/));
    expect(chip(/^GitLab/)).toHaveAttribute("aria-pressed", "true");
    expect(sorted(shown())).toEqual(sorted(urls(gl)));
    expect(countOf(kindTab(/^All/))).toBe(2);
    expect(countOf(kindTab(/^Pull requests/))).toBe(2);
    expect(countOf(kindTab(/^Issues/))).toBe(0);
    // Chip counts follow the tab, not their own axis.
    expect(countOf(chip(/^GitHub/))).toBe(2);

    await user.click(chip(/^Bitbucket/));
    expect(sorted(shown())).toEqual(sorted(urls([...gl, ...bb])));

    await user.click(kindTab(/^Pull requests/));
    // A source with only issues counts 0 on the Pull requests tab.
    expect(countOf(chip(/^Bitbucket/))).toBe(0);
    expect(countOf(chip(/^GitHub/))).toBe(1);

    await user.click(kindTab(/^All/));
    await user.click(chip(/^GitLab/));
    await user.click(chip(/^Bitbucket/));
    expect(sorted(shown())).toEqual(sorted(urls(data.items)));
  });

  it("S5: a pressed source whose rows go is released and comes back unpressed", async () => {
    const gh = [row("github")];
    const gl = [row("gitlab")];
    const bb = [row("bitbucket")];
    data.items = [...gh, ...gl, ...bb];
    const { user, again } = renderScreen();
    await user.click(chip(/^GitLab/));
    await user.click(chip(/^Bitbucket/));

    data.items = [...gh, ...bb];
    again();
    expect(chips()).toHaveLength(2);
    expect(chip(/^Bitbucket/)).toHaveAttribute("aria-pressed", "true");
    expect(shown()).toEqual(urls(bb));

    data.items = [...gh, ...gl, ...bb];
    again();
    expect(chip(/^GitLab/)).toHaveAttribute("aria-pressed", "false");
    expect(chip(/^Bitbucket/)).toHaveAttribute("aria-pressed", "true");
    expect(shown()).toEqual(urls(bb));

    // Every pressed source gone: the list shows all rows.
    data.items = [...gh, ...gl];
    again();
    expect(sorted(shown())).toEqual(sorted(urls([...gh, ...gl])));
  });
});

describe("review", () => {
  function fiveStates() {
    const requested = row("github", { review: "requested" });
    const reviewed = row("github", { review: "reviewed" });
    const none = row("github", { review: "none" });
    const notRequested = row("github", { review: "notRequested" });
    const unknown = row("github", { review: "unknown" });
    const issue = row("github", { issue: true });
    data.items = [requested, reviewed, none, notRequested, unknown, issue];
    return { requested, reviewed, none, notRequested, unknown, issue };
  }

  it("R1-R3/C3: To review and Reviewed list exactly their state, pull requests only", async () => {
    const rows = fiveStates();
    const { user } = renderScreen();
    expect(segment(/^Any/)).toHaveTextContent(/^Any$/);
    expect(countOf(segment(/^To review/))).toBe(1);
    expect(countOf(segment(/^Reviewed/))).toBe(1);

    await user.click(segment(/^To review/));
    expect(shown()).toEqual([rows.requested.url]);
    expect(countOf(kindTab(/^All/))).toBe(1);
    expect(countOf(kindTab(/^Pull requests/))).toBe(1);
    // Issues never applies the pick.
    expect(countOf(kindTab(/^Issues/))).toBe(1);

    await user.click(segment(/^Reviewed/));
    expect(shown()).toEqual([rows.reviewed.url]);

    await user.click(kindTab(/^Pull requests/));
    expect(shown()).toEqual([rows.reviewed.url]);

    await user.click(segment(/^Any/));
    expect(sorted(shown())).toEqual(
      sorted(
        urls([
          rows.requested,
          rows.reviewed,
          rows.none,
          rows.notRequested,
          rows.unknown,
        ]),
      ),
    );
  });

  it("R4: the switch holds on Issues with its reason, keeps the pick and narrows nothing", async () => {
    const rows = fiveStates();
    const { user } = renderScreen();
    await user.click(segment(/^To review/));
    await user.click(kindTab(/^Issues/));

    expect(shown()).toEqual([rows.issue.url]);
    for (const name of [/^Any/, /^To review/, /^Reviewed/]) {
      const seg = segment(name);
      expect(seg).toHaveAttribute("aria-disabled", "true");
      expect(seg).not.toBeDisabled();
      expect(seg).toHaveAccessibleDescription("Issues have no review state");
    }
    expect(
      segment(/^To review/).parentElement?.closest("[title]"),
    ).toHaveAttribute("title", "Issues have no review state");
    expect(countOf(segment(/^To review/))).toBe(0);
    expect(countOf(segment(/^Reviewed/))).toBe(0);
    expect(segment(/^To review/)).toHaveAttribute("aria-selected", "true");

    // Pressing a held segment changes nothing.
    segment(/^Reviewed/).focus();
    await user.keyboard("{Enter}");
    expect(segment(/^To review/)).toHaveAttribute("aria-selected", "true");
    fireEvent.click(segment(/^Any/));
    expect(segment(/^To review/)).toHaveAttribute("aria-selected", "true");

    // The pick applies again back on All.
    await user.click(kindTab(/^All/));
    expect(shown()).toEqual([rows.requested.url]);
  });

  it("R4/L4: Escape from a focused held segment still closes My work", async () => {
    fiveStates();
    const { user } = renderScreen();
    await user.click(kindTab(/^Issues/));
    segment(/^Reviewed/).focus();
    expect(document.activeElement).toBe(segment(/^Reviewed/));
    await user.keyboard("{Escape}");
    expect(closeMyWork).toHaveBeenCalledTimes(1);
  });

  it("R5: with no pull request the switch goes and a kept pick narrows nothing", async () => {
    const pr = row("github", { review: "reviewed" });
    const issue = row("github", { issue: true });
    data.items = [pr, issue];
    const { user, input, again } = renderScreen();
    await user.click(segment(/^To review/));
    expect(shown()).toEqual([]);
    data.items = [issue];
    again();
    expect(reviewSwitch()).toBeNull();
    expect(shown()).toEqual([issue.url]);

    // A text-only Clear while no pull request is listed leaves the pick, which
    // isn't in effect, for the pull requests to come.
    await user.type(input, "zzz");
    expect(
      screen.getByText("No items match these filters: “zzz”."),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(input).toHaveValue("");
    expect(shown()).toEqual([issue.url]);

    data.items = [pr, issue];
    again();
    expect(
      segment(/^To review/),
      "the pick survived the text-only Clear",
    ).toHaveAttribute("aria-selected", "true");
    expect(shown()).toEqual([]);
    expect(
      screen.getByText("No items match these filters: To review."),
    ).toBeVisible();
  });

  it("B1-B3: badges for To review and Reviewed only", () => {
    const rows = fiveStates();
    renderScreen();
    const option = (item: MyWorkItem) =>
      screen
        .getAllByRole("option")
        .find(
          (o) => o.getAttribute("data-my-work-url") === item.url,
        ) as HTMLElement;
    expect(within(option(rows.requested)).getByText("To review")).toBeVisible();
    const reviewed = within(option(rows.reviewed)).getByText("Reviewed");
    expect(reviewed.querySelector("svg")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    expect(reviewed).not.toHaveAttribute("title");
    expect(option(rows.requested)).toHaveAccessibleName(/To review/);
    for (const item of [
      rows.none,
      rows.notRequested,
      rows.unknown,
      rows.issue,
    ]) {
      expect(option(item)).not.toHaveTextContent(/To review|Reviewed/);
    }
  });
});

describe("empty states and notes", () => {
  it("E1: a tab-only empty list keeps No items match.", async () => {
    data.items = [row("github"), row("github")];
    const { user } = renderScreen();
    await user.click(kindTab(/^Issues/));
    expect(screen.getByText("No items match.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
  });

  it("E2/E3: names the filters in effect; Clear filters clears them, keeps the tab, lands on the input", async () => {
    data.items = [
      row("github", { review: "requested" }),
      row("gitlab", { issue: true }),
    ];
    const { user, input } = renderScreen();
    await user.click(segment(/^To review/));
    await user.click(chip(/^GitLab/));
    expect(
      screen.getByText("No items match these filters: GitLab, To review."),
    ).toBeVisible();
    await user.click(input);
    await user.type(input, '  say "hi"  ');
    expect(
      screen.getByText(
        'No items match these filters: GitLab, To review, “say "hi"”.',
      ),
    ).toBeVisible();

    await user.click(kindTab(/^Pull requests/));
    expect(
      screen.getByText(
        'No pull requests match these filters: GitLab, To review, “say "hi"”.',
      ),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(document.activeElement).toBe(input);
    expect(input).toHaveValue("");
    expect(chip(/^GitLab/)).toHaveAttribute("aria-pressed", "false");
    expect(segment(/^Any/)).toHaveAttribute("aria-selected", "true");
    expect(kindTab(/^Pull requests/)).toHaveAttribute("aria-selected", "true");
    expect(shown()).toHaveLength(1);
  });

  it("N1: one line per source the pick leaves rows out of, by the per-pick rule", async () => {
    data.items = [
      row("github", { review: "notRequested" }),
      row("github", { review: "notRequested" }),
      row("github", { review: "unknown" }),
      row("github", { review: "requested" }),
      row("gitlab", { review: "unknown" }),
      row("gitlab", { review: "unknown" }),
      row("gitlab", { review: "unknown" }),
      row("bitbucket", { review: "notRequested" }),
      row("bitbucket", { review: "notRequested" }),
    ];
    const { user } = renderScreen();
    const noteLines = () =>
      [...document.querySelectorAll('[aria-live="polite"] p')].map(
        (p) => p.textContent,
      );
    expect(noteLines()).toEqual([]);

    await user.click(segment(/^To review/));
    expect(noteLines()).toEqual([
      "GitHub couldn't report your review state for 1 pull request, so it isn't shown under this filter.",
      "GitLab couldn't report your review state for 3 merge requests, so they aren't shown under this filter.",
    ]);

    await user.click(segment(/^Reviewed/));
    expect(noteLines()).toEqual([
      "GitHub couldn't report your review state for 3 pull requests, so they aren't shown under this filter.",
      "GitLab couldn't report your review state for 3 merge requests, so they aren't shown under this filter.",
      "Bitbucket couldn't report your review state for 2 pull requests, so they aren't shown under this filter.",
    ]);

    // Only the picked sources speak.
    await user.click(chip(/^Bitbucket/));
    expect(noteLines()).toEqual([
      "Bitbucket couldn't report your review state for 2 pull requests, so they aren't shown under this filter.",
    ]);

    await user.click(kindTab(/^Issues/));
    expect(noteLines()).toEqual([]);
  });
});

describe("keyboard, focus and palette", () => {
  it("L3: Tab reaches the chips then the switch; arrows move, Space presses, Enter selects", async () => {
    data.items = [
      row("github", { review: "requested" }),
      row("gitlab", { review: "reviewed" }),
    ];
    const { user, input } = renderScreen();
    await user.tab();
    expect(document.activeElement).toBe(chip(/^GitHub/));
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(chip(/^GitLab/));
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(chip(/^GitHub/));
    await user.keyboard(" ");
    expect(chip(/^GitHub/)).toHaveAttribute("aria-pressed", "true");
    await user.tab();
    expect(document.activeElement).toBe(segment(/^Any/));
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(segment(/^To review/));
    await user.keyboard("{Enter}");
    expect(segment(/^To review/)).toHaveAttribute("aria-selected", "true");
    expect(shown()).toEqual([data.items[0].url]);
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(input);
  });

  it("F1: a row a pick hides stops being active and comes back when released", async () => {
    const gh = row("github");
    data.items = [gh, row("gitlab")];
    const { user, input } = renderScreen();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    const ghOption = screen
      .getAllByRole("option")
      .find(
        (o) => o.getAttribute("data-my-work-url") === gh.url,
      ) as HTMLElement;
    expect(input).toHaveAttribute("aria-activedescendant", ghOption.id);
    await user.click(chip(/^GitLab/));
    expect(input).not.toHaveAttribute("aria-activedescendant");
    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "ContextMenu" })).toBe(true);
    await user.click(chip(/^GitLab/));
    expect(input).toHaveAttribute("aria-activedescendant", ghOption.id);
  });

  it("F3: the chip group unmounting with focus lands it on the input; mounting moves nothing", async () => {
    const gh = [row("github")];
    data.items = [...gh, row("gitlab")];
    const { again, input } = renderScreen({ focus: false });
    expect(document.activeElement).toBe(document.body);
    chip(/^GitLab/).focus();
    fireEvent.focus(chip(/^GitLab/));
    data.items = gh;
    again();
    expect(forges()).toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it("P1-P2: the palette actions are offered exactly while they can act", async () => {
    data.items = [
      row("github", { review: "requested" }),
      row("github", { review: "reviewed" }),
      row("github", { issue: true }),
    ];
    const { user, input } = renderScreen();
    const offered = () =>
      [...getAvailableSnapshot()].filter((id) => id.startsWith("my-work-"));
    expect(offered().sort()).toEqual([
      "my-work-review-any",
      "my-work-review-requested",
      "my-work-review-reviewed",
    ]);

    // Each pick from a different starting pick, so a handler wired to another
    // pick's value can't pass by leaving the switch where it was.
    act(() => {
      dispatchAction("my-work-review-requested");
    });
    expect(segment(/^To review/)).toHaveAttribute("aria-selected", "true");
    expect(shown()).toEqual([data.items[0].url]);
    act(() => {
      dispatchAction("my-work-review-reviewed");
    });
    expect(segment(/^Reviewed/)).toHaveAttribute("aria-selected", "true");
    expect(shown()).toEqual([data.items[1].url]);
    act(() => {
      dispatchAction("my-work-review-any");
    });
    expect(segment(/^Any/)).toHaveAttribute("aria-selected", "true");
    expect(sorted(shown())).toEqual(sorted(urls(data.items)));
    act(() => {
      dispatchAction("my-work-review-requested");
    });
    expect(segment(/^To review/)).toHaveAttribute("aria-selected", "true");

    act(() => {
      dispatchAction("my-work-review-reviewed");
    });
    expect(segment(/^Reviewed/)).toHaveAttribute("aria-selected", "true");
    expect(shown()).toEqual([data.items[1].url]);
    expect(offered()).toContain("my-work-clear-filters");

    await user.click(kindTab(/^Issues/));
    expect(offered()).toEqual([]);

    await user.type(input, "github");
    expect(offered()).toEqual(["my-work-clear-filters"]);
    act(() => {
      dispatchAction("my-work-clear-filters");
    });
    expect(input).toHaveValue("");
    // A pick the Issues tab holds isn't in effect there, so Clear keeps it.
    await user.click(kindTab(/^All/));
    expect(segment(/^Reviewed/)).toHaveAttribute("aria-selected", "true");
    act(() => {
      dispatchAction("my-work-clear-filters");
    });
    expect(segment(/^Any/)).toHaveAttribute("aria-selected", "true");
    expect(shown()).toHaveLength(3);
  });
});

describe("picks and chips that stop applying, and Clear filters", () => {
  const offered = () =>
    [...getAvailableSnapshot()].filter((id) => id.startsWith("my-work-"));

  it("F2: a source pick stops filtering once the chips hide at one source, and is released", async () => {
    const gh = [row("github")];
    const gl = [row("gitlab"), row("gitlab", { issue: true })];
    data.items = [...gh, ...gl];
    const { user, input, again } = renderScreen();
    await user.click(chip(/^GitLab/));
    expect(offered()).toContain("my-work-clear-filters");

    data.items = gl;
    again();
    expect(forges()).toBeNull();
    expect(offered()).not.toContain("my-work-clear-filters");
    await user.type(input, "zzz");
    expect(
      screen.getByText("No items match these filters: “zzz”."),
    ).toBeVisible();
    await user.clear(input);

    data.items = [...gh, ...gl];
    again();
    expect(chip(/^GitLab/)).toHaveAttribute("aria-pressed", "false");
    expect(sorted(shown())).toEqual(sorted(urls([...gh, ...gl])));
  });

  it("F3: a focused chip whose source leaves hands focus to the input while the group stays", () => {
    const gh = [row("github")];
    const gl = [row("gitlab")];
    const bb = [row("bitbucket")];
    data.items = [...gh, ...gl, ...bb];
    const { again, input } = renderScreen({ focus: false });
    chip(/^GitLab/).focus();
    data.items = [...gh, ...bb];
    again();
    expect(chips()).toHaveLength(2);
    expect(document.activeElement).toBe(input);
  });

  it("F3: focus that left the chip for another reason is not pulled", () => {
    const gh = [row("github")];
    const gl = [row("gitlab")];
    const bb = [row("bitbucket")];
    data.items = [...gh, ...gl, ...bb];
    const { again } = renderScreen({ focus: false });
    chip(/^GitLab/).focus();
    kindTab(/^All/).focus();
    kindTab(/^All/).blur();
    expect(document.activeElement).toBe(document.body);
    data.items = [...gh, ...bb];
    again();
    expect(document.activeElement).toBe(document.body);
  });

  it("F4: Clear filters lands on the input even when the click focused nothing (WebKit)", async () => {
    data.items = [row("github"), row("gitlab")];
    const { user, input } = renderScreen();
    await user.type(input, "zzz");
    input.blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(input).toHaveValue("");
    expect(document.activeElement).toBe(input);
  });

  it("F5: Clear filters on Issues leaves the held review pick for the other tabs", async () => {
    const requested = row("github", { review: "requested" });
    data.items = [requested, row("github"), row("github", { issue: true })];
    const { user, input } = renderScreen();
    await user.click(segment(/^To review/));
    await user.click(kindTab(/^Issues/));
    await user.type(input, "zzz");
    expect(
      screen.getByText("No issues match these filters: “zzz”."),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(input).toHaveValue("");
    expect(segment(/^To review/)).toHaveAttribute("aria-selected", "true");
    await user.click(kindTab(/^All/));
    expect(shown()).toEqual([requested.url]);
  });
});

describe("focus lands on the input when a filter control unmounts", () => {
  it("F3: the group hiding with its still-listed chip focused lands on the input", () => {
    const gh = [row("github")];
    data.items = [...gh, row("gitlab")];
    const { again, input } = renderScreen({ focus: false });
    chip(/^GitHub/).focus();
    data.items = gh;
    again();
    expect(forges()).toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it("E3: the palette's Clear, with focus restored onto the Clear button, lands on the input", async () => {
    data.items = [row("github"), row("gitlab")];
    const { user, input } = renderScreen();
    await user.type(input, "zzz");
    screen.getByRole("button", { name: "Clear filters" }).focus();
    act(() => {
      dispatchAction("my-work-clear-filters");
    });
    expect(input).toHaveValue("");
    expect(document.activeElement).toBe(input);
  });
});
