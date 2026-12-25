import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
import { IssueDevelopment } from "@/features/issues/IssueDevelopment";
import {
  IssueRelationships,
  IssueSubIssues,
} from "@/features/issues/IssueRelations";
import { IssueSidebar } from "@/features/issues/RemoteIssueViewParts";
import {
  forgeGlIssueLinks,
  forgeIssueList,
  forgeStatus,
  ghIssueDependencies,
  ghIssueDevelopment,
  ghIssueRelations,
  ghIssueSetDependency,
} from "@/lib/git/api";
import type {
  ForgeStatus,
  IssueDetails,
  IssueInfo,
  RemoteLens,
} from "@/lib/git/types";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeGlIssueLinks: vi.fn(),
  forgeIssueList: vi.fn(),
  forgeStatus: vi.fn(),
  ghIssueDependencies: vi.fn(),
  ghIssueDevelopment: vi.fn(),
  ghIssueRelations: vi.fn(),
  ghIssueSetDependency: vi.fn(),
  ghTokenScopes: vi.fn(() => new Promise(() => undefined)),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(
    async () => (await import("@/lib/settings/heal")).DEFAULT_SETTINGS,
  ),
}));
// The browser seam: the plugin bypasses the test transport.
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => undefined),
}));

const REPO = "C:/repos/app";
/** The number every pair of rows shares. */
const N = 12;
const OTHER = "octo/lib";
const never = () => new Promise<never>(() => undefined);

type Side = "viewed" | "other";
const SIDES: Side[] = ["viewed", "other"];

const TITLE: Record<Side, string> = { viewed: "Our row", other: "Their row" };
const REPO_OF: Record<Side, string> = { viewed: "acme/app", other: OTHER };

const issueRow = (side: Side) => ({
  id: `I_${side}`,
  number: N,
  title: TITLE[side],
  state: "OPEN",
  url: `https://github.com/${REPO_OF[side]}/issues/${N}`,
  repo: side === "viewed" ? "" : OTHER,
});
const prRow = (side: Side) => ({
  number: N,
  title: TITLE[side],
  state: "OPEN",
  url: `https://github.com/${REPO_OF[side]}/pull/${N}`,
  repo: side === "viewed" ? "" : OTHER,
});
const linkRow = (side: Side) => ({
  linkId: `L_${side}`,
  number: N,
  title: TITLE[side],
  state: "OPEN",
  linkType: "relates_to",
  webUrl: `https://gitlab.com/${REPO_OF[side]}/-/issues/${N}`,
  repo: side === "viewed" ? "" : OTHER,
});

const ISSUE = {
  id: "I_3",
  number: 3,
  title: "The open issue",
  state: "OPEN",
  url: "https://github.com/acme/app/issues/3",
  assignees: [],
  labels: [],
  milestone: null,
  dueDate: null,
  confidential: false,
} as unknown as IssueDetails;

const subIssues = (lens: RemoteLens) => (
  <IssueSubIssues repoPath={REPO} issueId="I_3" number={3} lens={lens} />
);
const relationships = (lens: RemoteLens) => (
  <IssueRelationships repoPath={REPO} number={3} lens={lens} />
);
const development = (lens: RemoteLens) => (
  <IssueDevelopment repoPath={REPO} number={3} issue={ISSUE} lens={lens} />
);
const gitlabRail = (url: string) => (
  <IssueSidebar
    repoPath={REPO}
    number={3}
    issue={{ ...ISSUE, url }}
    canWrite={false}
    canEditLabels={false}
    canEditAssignees={false}
    canSetMilestone={false}
    canSetConfidential={false}
    canSetDueDate={false}
    canTrackTime={false}
    canLinkIssues
    remoteLabel="GitLab"
    lens="origin"
  />
);

/** One list of the issue view: how its rows arrive and what mounts it. */
interface List {
  forge: "github" | "gitlab";
  /** Whether a viewed row opens a pull request rather than an issue. */
  pr?: boolean;
  seed: (sides: Side[]) => void;
  ui: (lens: RemoteLens) => ReactElement;
  /** The rows' url for the other repository. */
  otherUrl: string;
}

const emptyDeps = { blockedBy: [], blocking: [] };
const relations = (over: object) => ({
  parent: null,
  subIssues: [],
  completed: 0,
  total: 0,
  ...over,
});

const PARENT: List = {
  forge: "github",
  seed: ([side]) =>
    vi
      .mocked(ghIssueRelations)
      .mockResolvedValue(relations({ parent: issueRow(side as Side) })),
  ui: subIssues,
  otherUrl: issueRow("other").url,
};
const SUB_ISSUES: List = {
  forge: "github",
  seed: (sides) =>
    vi
      .mocked(ghIssueRelations)
      .mockResolvedValue(relations({ subIssues: sides.map(issueRow) })),
  ui: subIssues,
  otherUrl: issueRow("other").url,
};
const BLOCKED_BY: List = {
  forge: "github",
  seed: (sides) =>
    vi
      .mocked(ghIssueDependencies)
      .mockResolvedValue({ ...emptyDeps, blockedBy: sides.map(issueRow) }),
  ui: relationships,
  otherUrl: issueRow("other").url,
};
const BLOCKING: List = {
  ...BLOCKED_BY,
  seed: (sides) =>
    vi
      .mocked(ghIssueDependencies)
      .mockResolvedValue({ ...emptyDeps, blocking: sides.map(issueRow) }),
};
const LINKED_PRS: List = {
  forge: "github",
  pr: true,
  seed: (sides) =>
    vi
      .mocked(ghIssueDevelopment)
      .mockResolvedValue({ prs: sides.map(prRow), branches: [] }),
  ui: development,
  otherUrl: prRow("other").url,
};
const GITLAB_LINKS: List = {
  forge: "gitlab",
  seed: (sides) =>
    vi.mocked(forgeGlIssueLinks).mockResolvedValue(sides.map(linkRow)),
  ui: () => gitlabRail("https://gitlab.com/acme/app/-/issues/3"),
  otherUrl: linkRow("other").webUrl,
};

/** Every list, with the rows it can hold at once (an issue has one parent). */
const LISTS: [string, List, Side[][]][] = [
  ["the parent", PARENT, [["viewed"], ["other"]]],
  ["sub-issues", SUB_ISSUES, [SIDES]],
  ["blocked by", BLOCKED_BY, [SIDES]],
  ["blocking", BLOCKING, [SIDES]],
  ["linked pull requests", LINKED_PRS, [SIDES]],
  ["GitLab related issues", GITLAB_LINKS, [SIDES]],
];
const PRESSES = LISTS.flatMap(([name, list, sets]) =>
  sets.flatMap((sides) =>
    sides.map((side) => [side, name, list, sides] as const),
  ),
);
const GITHUB_PRESSES = PRESSES.filter(([, , list]) => list.forge === "github");

const status = (over: Partial<ForgeStatus>) =>
  ({
    provider: "github",
    host: "github.com",
    installed: true,
    authenticated: true,
    repo: "acme/app",
    login: "me",
    capabilities: {},
    implemented: {},
    ...over,
  }) as unknown as ForgeStatus;

const HOST = { github: "github.com", gitlab: "gitlab.com" } as const;

let client: QueryClient;

/** Mounts `list` with `sides`' rows, its forge status answered unless null. */
function mount(
  list: List,
  sides: Side[],
  {
    lens = "origin",
    forge = status({ provider: list.forge, host: HOST[list.forge] }),
  }: { lens?: RemoteLens; forge?: ForgeStatus | null } = {},
) {
  list.seed(sides);
  if (forge) client.setQueryData(["repo", REPO, "forge-status"], forge);
  return render(
    <QueryClientProvider client={client}>{list.ui(lens)}</QueryClientProvider>,
  );
}

/** The row's own button, found by its title text. */
const pressable = async (side: Side) =>
  (await screen.findByText(TITLE[side], { exact: false })).closest("button");

afterAll(() => expect(unmockedCommands).toEqual([]));

const START = useUiStore.getState();
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(forgeStatus).mockImplementation(never);
  vi.mocked(ghIssueSetDependency).mockImplementation(never);
  vi.mocked(ghIssueRelations).mockResolvedValue(relations({}));
  vi.mocked(ghIssueDependencies).mockResolvedValue(emptyDeps);
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  useUiStore.setState(
    {
      ...START,
      view: "repo",
      repoPath: REPO,
      repoName: "app",
      repoTab: "issues",
      selectedIssue: { kind: "remote", id: "3" },
      selectedPr: { kind: "remote", id: "5" },
    },
    true,
  );
});
afterEach(() => {
  cleanup();
  client.clear();
});

async function expectOpens(side: Side, list: List) {
  const before = useUiStore.getState();
  const button = await pressable(side);
  if (!button) throw new Error("the row is not a button");
  await act(async () => fireEvent.click(button));
  const after = useUiStore.getState();
  if (side === "other") {
    expect(vi.mocked(openUrl).mock.calls).toEqual([[list.otherUrl]]);
    // The whole store: no selection, tab, epoch or Back entry moved.
    expect(after).toBe(before);
    return;
  }
  expect(openUrl).not.toHaveBeenCalled();
  const opened = { kind: "remote", id: String(N) };
  expect(after.selectedIssue).toEqual(list.pr ? before.selectedIssue : opened);
  expect(after.selectedPr).toEqual(list.pr ? opened : before.selectedPr);
  expect(after.repoTab).toBe(list.pr ? "pulls" : "issues");
}

describe("a row opens the item it names", () => {
  it.each(PRESSES)(
    "the %s repository's row in %s",
    async (side, _, l, sides) => {
      mount(l, sides);
      await expectOpens(side, l);
    },
  );

  it.each(GITHUB_PRESSES)(
    "upstream lens: the %s repository's row in %s",
    async (side, _, l, sides) => {
      mount(l, sides, { lens: "upstream" });
      await expectOpens(side, l);
    },
  );
});

/** An other-repository row's reference and title, as its tooltip opens. */
const plainTooltip = (list: List) =>
  `${list === PARENT ? "Parent: " : ""}${OTHER}#${N} ${TITLE.other}`;
/** The words a row's lead reads out before its reference. */
const leadWords = (list: List) => {
  switch (list) {
    case PARENT:
      return "Parent ";
    case LINKED_PRS:
      return "Open pull request ";
    default:
      return "";
  }
};
/** What such a row reads out: its lead's words, then the repository once, the
 *  number and the title. */
const accessibleName = (list: List) =>
  `${leadWords(list)}${OTHER}#${N} ${TITLE.other}`;

/** What a row that is no control reads out: PathText's shown halves are hidden. */
const heard = (row: HTMLElement) => {
  const read = row.cloneNode(true) as HTMLElement;
  for (const el of read.querySelectorAll("[aria-hidden]")) el.remove();
  return read.textContent?.replace(/ +/g, " ").trim();
};

describe("a row says which repository it names", () => {
  const OPENS = { github: "opens on GitHub", gitlab: "opens on GitLab" };

  it.each(LISTS.map(([name, list]) => [name, list] as const))(
    "another repository's row in %s",
    async (_, list) => {
      mount(list, ["other"]);
      const button = (await pressable("other")) as HTMLElement;
      expect(button).toHaveAttribute(
        "title",
        `${plainTooltip(list)} (${OPENS[list.forge]})`,
      );
      expect(button).toHaveAccessibleName(accessibleName(list));
      const icons = button.querySelectorAll("svg");
      expect(icons[icons.length - 1]).toHaveAttribute("aria-hidden", "true");
    },
  );

  it.each(LISTS.map(([name, list]) => [name, list] as const))(
    "the viewed repository's row keeps the bare number in %s",
    async (_, list) => {
      mount(list, ["viewed"]);
      const button = (await pressable("viewed")) as HTMLElement;
      const bare = `#${N} ${TITLE.viewed}`;
      expect(button).toHaveAttribute(
        "title",
        list === PARENT ? `Parent: ${bare}` : bare,
      );
      // The parent and pull request rows are flex, which spaces their parts without
      // any text between them, so jsdom reads those two joined.
      const joined = (text: string | null) => text?.replaceAll(" ", "");
      expect(joined(button.textContent)).toBe(joined(leadWords(list) + bare));
      if (leadWords(list) === "") expect(button).toHaveAccessibleName(bare);
      // The "opens in the browser" arrow is the one icon hidden by hand.
      expect(button.querySelector("svg[aria-hidden]")).toBeNull();
    },
  );
});

/** Re-reads the issue's lists, never the forge status, which stays unanswered. */
const reread = () =>
  act(() => client.invalidateQueries({ queryKey: ["repo", REPO, "issue"] }));

it.each(SIDES)(
  "of two linked pull requests with one number, only the %s repository's stays",
  async (side) => {
    // The row ahead of the pair leaves too: a shared key strands a row only once
    // React matches by key, which it starts at the first row that differs.
    const first = {
      ...prRow("viewed"),
      number: 5,
      title: "First row",
      url: "https://github.com/acme/app/pull/5",
    };
    mount(
      {
        ...LINKED_PRS,
        seed: (sides) =>
          vi.mocked(ghIssueDevelopment).mockResolvedValue({
            prs: [first, ...sides.map(prRow)],
            branches: [],
          }),
      },
      SIDES,
    );
    await screen.findByText("First row");
    LINKED_PRS.seed([side]);
    await reread();
    await waitFor(() => expect(screen.queryByText("First row")).toBeNull());
    const shown = SIDES.flatMap((s) =>
      screen.queryAllByText(TITLE[s]).map(() => s),
    );
    expect(shown).toEqual([side]);
  },
);

describe("two linked branches with one name", () => {
  const BRANCH = "12-fix-crash";
  const ROW: Record<Side, string> = {
    viewed: BRANCH,
    other: `${OTHER} ${BRANCH}`,
  };
  const branches = (sides: Side[], ahead: string[] = []): List => ({
    ...LINKED_PRS,
    seed: () =>
      vi.mocked(ghIssueDevelopment).mockResolvedValue({
        prs: [],
        branches: [
          ...ahead.map((name) => ({ name, repo: "" })),
          ...sides.map((s) => ({
            name: BRANCH,
            repo: s === "viewed" ? "" : OTHER,
          })),
        ],
      }),
  });

  it.each(SIDES)("the %s repository's row", async (side) => {
    mount(branches(SIDES), SIDES);
    const row = await screen.findByTitle(ROW[side]);
    expect(heard(row)).toBe(ROW[side]);
    expect(row.closest("button, a")).toBeNull();
    expect(row.querySelector("button, a")).toBeNull();
  });

  it.each(SIDES)("only the %s repository's stays", async (side) => {
    // A row leaves ahead of the pair, as for the pull requests above.
    mount(branches(SIDES, ["first"]), SIDES);
    await screen.findByTitle("first");
    branches([side]).seed([side]);
    await reread();
    await waitFor(() => expect(screen.queryByTitle("first")).toBeNull());
    const shown = SIDES.flatMap((s) =>
      screen.queryAllByTitle(ROW[s]).map(() => s),
    );
    expect(shown).toEqual([side]);
  });
});

describe("a row the viewed forge can't vouch for is plain text", () => {
  it.each(
    LISTS.flatMap(([name, list]) => [
      [name, "a url off the viewed host", list, "elsewhere.test"] as const,
      [name, "an unknown forge status", list, null] as const,
    ]),
  )("%s, %s", async (_, __, list, host) => {
    // The GitLab issue on screen vouches for its own origin, so it moves too.
    const ui =
      list === GITLAB_LINKS
        ? () => gitlabRail("https://elsewhere.test/acme/app/-/issues/3")
        : list.ui;
    mount({ ...list, ui }, ["other"], {
      forge: host && status({ provider: list.forge, host }),
    });
    const text = await screen.findByTitle(plainTooltip(list));
    expect(heard(text)).toBe(accessibleName(list));
    expect(text.closest("button")).toBeNull();
    const before = useUiStore.getState();
    fireEvent.click(text);
    expect(openUrl).not.toHaveBeenCalled();
    expect(useUiStore.getState()).toBe(before);
  });
});

it("a GitLab whose web host isn't its git host opens its own links", async () => {
  const webUrl = "https://gitlab.corp.test/octo/lib/-/issues/12";
  const list: List = {
    ...GITLAB_LINKS,
    seed: () =>
      vi
        .mocked(forgeGlIssueLinks)
        .mockResolvedValue([{ ...linkRow("other"), webUrl }]),
    ui: () => gitlabRail("https://gitlab.corp.test/acme/app/-/issues/3"),
    otherUrl: webUrl,
  };
  mount(list, ["other"], {
    forge: status({ provider: "gitlab", host: "git.corp.test" }),
  });
  await expectOpens("other", list);
});

describe("removing a dependency addresses the issue its row names", () => {
  const REMOVE: Record<Side, string> = {
    viewed: `Remove #${N}`,
    other: `Remove ${OTHER}#${N}`,
  };
  const URL_SENT: Record<Side, string | null> = {
    viewed: null,
    other: issueRow("other").url,
  };
  const remove = (side: Side) =>
    screen.findByRole("button", { name: REMOVE[side] });

  it.each(
    SIDES.flatMap((side) => [
      [side, "blocked_by", BLOCKED_BY] as const,
      [side, "blocking", BLOCKING] as const,
    ]),
  )("the %s repository's row, %s", async (side, relation, list) => {
    mount(list, SIDES, { lens: "upstream" });
    fireEvent.click(await remove(side));
    await waitFor(() =>
      expect(vi.mocked(ghIssueSetDependency).mock.calls).toEqual([
        [REPO, 3, relation, N, URL_SENT[side], false, "upstream"],
      ]),
    );
    await waitFor(async () =>
      expect(await remove(side)).toHaveAttribute("aria-disabled", "true"),
    );
    const sibling = await remove(side === "other" ? "viewed" : "other");
    expect(sibling).not.toHaveAttribute("aria-disabled", "true");
  });

  const LENSES: RemoteLens[] = ["origin", "upstream"];
  const SETTLES = SIDES.flatMap((side) =>
    LENSES.map((lens) => [side, lens] as const),
  );
  it.each(SETTLES)(
    "settling the %s repository's row, %s lens",
    async (side, lens) => {
      vi.mocked(ghIssueSetDependency).mockResolvedValue(undefined);
      const details = (l: RemoteLens) => ["repo", REPO, "issue", l, N];
      for (const l of LENSES) client.setQueryData(details(l), ISSUE);
      mount(BLOCKED_BY, SIDES, { lens });
      fireEvent.click(await remove(side));
      // The source's own list always re-reads, which dates the settle.
      await waitFor(() => expect(ghIssueDependencies).toHaveBeenCalledTimes(2));
      // On a fork pair the other repository is the one under the other lens.
      expect(
        LENSES.filter((l) => client.getQueryState(details(l))?.isInvalidated),
      ).toEqual(LENSES.filter((l) => (l === lens) === (side === "viewed")));
    },
  );
});

describe("an Add picker hides only this repository's linked issues", () => {
  const menu = (button: string, item: string) => async () => {
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: button }));
    await user.click(await screen.findByRole("menuitem", { name: item }));
  };
  const existing = menu("Add a sub-issue", "Add existing issue…");
  const link = async () =>
    userEvent
      .setup()
      .click(
        await screen.findByRole("button", { name: "Link a related issue" }),
      );
  const PICKERS: [string, List, () => Promise<void>][] = [
    ["the parent", PARENT, existing],
    ["sub-issues", SUB_ISSUES, existing],
    ["blocked by", BLOCKED_BY, menu("Add a relationship", "Blocked by…")],
    ["blocking", BLOCKING, menu("Add a relationship", "Blocking…")],
    ["GitLab related issues", GITLAB_LINKS, link],
  ];

  it.each(
    PICKERS.flatMap(([name, list, open]) =>
      SIDES.map((side) => [side, name, list, open] as const),
    ),
  )("with the %s repository's #12 in %s", async (side, _, list, open) => {
    vi.mocked(forgeIssueList).mockImplementation(async (_repo, state) =>
      state === "open"
        ? ([
            { number: N, title: "Candidate", state: "OPEN" },
            { number: 30, title: "Unlinked", state: "OPEN" },
          ] as IssueInfo[])
        : [],
    );
    mount(list, [side]);
    // The rows are in, so the exclude set is built from them.
    await screen.findByText(TITLE[side], { exact: false });
    await open();
    await userEvent.setup().click(await screen.findByRole("combobox"));
    await screen.findByRole("option", { name: /Unlinked/ });
    const candidate = screen.queryByRole("option", { name: /Candidate/ });
    if (side === "other") expect(candidate).toBeInTheDocument();
    else expect(candidate).toBeNull();
  });
});
