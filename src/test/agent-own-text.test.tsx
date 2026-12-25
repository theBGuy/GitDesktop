// A plan or a report names no folder of the user's, on its card and on its way out of the
// app. The session keeps the raw text, and everything else in the conversation shows it.
import { act, cleanup, screen, within } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import type { Item, SessionRecord } from "@/features/agent/contract";
import {
  planIssue,
  planText,
  reportText,
  reportTitle,
} from "@/features/agent/conversation/artifact";
import { ownFoldersOf } from "@/features/agent/conversation/folder";
import { Header } from "@/features/agent/conversation/Header";
import { Timeline } from "@/features/agent/conversation/Timeline";
import { useAgentStore } from "@/features/agent/store";
import { repoIdentityStrict } from "@/lib/git/repo-identity";
import { useUiStore } from "@/lib/stores/ui";
import {
  drawPart,
  put,
  resetScreen,
  send,
} from "./fixtures/agent/session-harness";
import {
  prompt,
  running,
  text,
  thought,
  tool,
  turn,
} from "./fixtures/agent/session-turns";
import { snapshot } from "./fixtures/agent/sessions";
import { settle } from "./fixtures/agent/store-harness";
import {
  NO_WORKSPACE,
  NOW,
  OTHER_REPO,
  REPO,
  worktree,
} from "./fixtures/agent/summaries";
import { holdHome, learnHome } from "./learn-home";

vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
vi.mock("@/features/terminal/session-shells", () => ({}));
/** The common git folder of each checkout the app knows. */
const gitFolders = vi.hoisted(() => new Map<string, string>());
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  peekRepoIdentity: (path: string) => gitFolders.get(path),
  repoIdentityStrict: vi.fn(async (path: string) => path),
}));

const HOME = "C:/Users/jo";
const TREE = worktree("s").path;
const WEB = "https://en.wikipedia.org/wiki/Git_(software)";

const RAW = [
  `Edit [src/a.ts](file:///${REPO}/src/a.ts#L5) and \`${TREE}/src/b.ts:3\`.`,
  `Run \`${HOME}/.venv/bin/python scripts/run.py --x\`.`,
  `Read [Git](${WEB}).`,
].join("\n\n");
const CLEAN = [
  "Edit src/a.ts:5 and `src/b.ts:3`.",
  "Run `~/.venv/bin/python scripts/run.py --x`.",
  `Read [Git](${WEB}).`,
].join("\n\n");

const plan = (change: object = {}): Item => ({
  type: "plan",
  id: "p",
  title: `Move ${TREE}/src`,
  markdown: RAW,
  state: "ready",
  missingPaths: [],
  ...change,
});
const report = (change: object = {}): Item => ({
  type: "report",
  id: "r",
  title: `About ${REPO}/src`,
  markdown: RAW,
  ...change,
});
const recordWith = (change: Partial<SessionRecord> = {}): SessionRecord => ({
  ...snapshot("s").record,
  ...change,
});

function draw(items: Item[], change: Partial<SessionRecord> = {}) {
  put("s", { record: recordWith(change), turns: [turn("t1", items)] });
  return drawPart(<Timeline sessionId="s" />);
}
const drawn = async (...of: Parameters<typeof draw>) => {
  const view = draw(...of);
  await act(async () => void (await settle()));
  return view;
};

/** The page's markup, so a folder in an attribute counts as shown too. */
const html = () => document.body.innerHTML;
const words = () => document.body.textContent ?? "";
const FOLDERS = [REPO, TREE, HOME, "file:"];
const expectNoFolder = () => {
  for (const folder of FOLDERS) expect(html()).not.toContain(folder);
};
const links = () =>
  [...document.querySelectorAll("code")].map((one) => [
    one.textContent,
    one.getAttribute("data-gd-file"),
  ]);
const stored = () => useAgentStore.getState().open.s.turns[0].items;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  resetScreen();
  gitFolders.clear();
  await learnHome(HOME);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a card", () => {
  it("of a plan names no folder, and the session keeps the raw text", async () => {
    await drawn([plan()]);
    expectNoFolder();
    expect(screen.getByRole("region", { name: "Move src" })).toBeVisible();
    expect(words()).toContain("Edit src/a.ts:5 and src/b.ts:3.");
    expect(document.querySelector(`a[href="${WEB}"]`)?.textContent).toBe("Git");
    expect(links()).toEqual([
      ["src/b.ts:3", "src/b.ts"],
      ["~/.venv/bin/python scripts/run.py --x", null],
    ]);
    expect(stored()).toEqual([plan()]);
  });

  it("of a report names none either, and links to no file", async () => {
    await drawn([report()]);
    expectNoFolder();
    expect(screen.getByRole("region", { name: "About src" })).toBeVisible();
    expect(words()).toContain("Edit src/a.ts:5 and src/b.ts:3.");
    expect(document.querySelector("[data-gd-file]")).toBeNull();
    expect(stored()).toEqual([report()]);
  });

  it("shows a title without its markup, and not again above the text", async () => {
    await drawn([
      report({
        title: "Why `login` asks **twice**",
        markdown: "# Why `login` asks **twice**\n\nThe retry wraps both.",
      }),
    ]);
    const card = within(
      screen.getByRole("region", { name: "Why login asks twice" }),
    );
    expect(card.getAllByRole("heading")).toHaveLength(1);
    card.getByText("The retry wraps both.");
  });

  it("of a plan that was replaced names none, closed or open", async () => {
    const { user } = await drawn([plan({ state: "superseded" })]);
    expectNoFolder();
    await user.click(screen.getByRole("button", { name: /^Move src/ }));
    expectNoFolder();
    expect(
      screen.getByRole("button", { name: "Close Move src" }),
    ).toBeVisible();
  });

  it("goes by the session's repository, not by the one that is open", async () => {
    useUiStore.setState({ repoPath: OTHER_REPO });
    await drawn([plan({ markdown: `${REPO}/a.ts, not ${OTHER_REPO}/b.ts` })]);
    expect(words()).toContain(`a.ts, not ${OTHER_REPO}/b.ts`);
    expect(html()).not.toContain(REPO);
  });

  it("keeps a code block as written", async () => {
    const code = `cat ${REPO}/b.ts`;
    const markdown = `See ${REPO}/a.ts\n\n\`\`\`sh\n${code}\n\`\`\`\n\nDone.`;
    await drawn([plan({ title: "T", markdown })]);
    expect(words()).toContain("See a.ts");
    expect(document.querySelector("pre")?.textContent).toContain(code);
  });

  it("shows no folder at any point of a text that grows", async () => {
    const link = `Edit [src/a.ts](file:///${REPO}/src/a.ts#L5)`;
    const at = (markdown: string) =>
      plan({ title: "T", markdown, state: "draft" });
    put("s", { phase: "running", turns: [running("t1", [at("")])] });
    drawPart(<Timeline sessionId="s" />);
    const grows = async (full: string, look: () => void) => {
      for (let end = 1; end <= full.length; end++) {
        const item = at(full.slice(0, end));
        await send("s", { kind: "itemUpserted", turnId: "t1", item });
        look();
      }
    };
    await grows(link, () => expect(html()).not.toMatch(/C:|repos|shop/));
    expect(words()).toContain("Edit src/a.ts:5");
    await grows(RAW, () => {
      for (const folder of [REPO, TREE, HOME])
        expect(html()).not.toContain(folder);
    });
    expect(words()).toContain("Edit src/a.ts:5 and src/b.ts:3.");
  });

  it("follows a home folder that becomes known later", async () => {
    await learnHome("");
    const markdown = `Open ${HOME}/x.ts`;
    await drawn([plan({ title: "T", markdown })]);
    expect(words()).toContain(markdown);
    await act(() => learnHome(HOME));
    expect(words()).toContain("Open ~/x.ts");
    expect(html()).not.toContain(HOME);
  });

  it("follows a main checkout that a later card finds", async () => {
    const main = "D:/main/Shop";
    const markdown = `Open \`${main}/x.ts\` and \`Shop/y.ts\``;
    await drawn([plan({ title: "T", markdown })]);
    expect(words()).toContain(`${main}/x.ts`);
    gitFolders.set(REPO, `${main}/.git`);
    await send("s", {
      kind: "itemUpserted",
      turnId: "t1",
      item: plan({ id: "later", title: "Later", markdown: "Nothing" }),
    });
    expect(html()).not.toContain(main);
    // A click opens a path in the session's folder, where another checkout's is not.
    expect(links()).toEqual([
      [".../Shop/x.ts", null],
      ["Shop/y.ts", "Shop/y.ts"],
    ]);
  });

  it("doesn't miss a file it names by its whole path", async () => {
    const missingPaths = ["src/gone.ts", "home/sam/shop/src/a.ts"];
    await drawn([plan({ missingPaths })], { repoPath: "/home/sam/shop" });
    expect(
      screen.getByText("It names a file that isn't in the repository:"),
    ).toBeVisible();
    expect(words()).toContain("gone.ts");
    expect(html()).not.toContain("home/sam");
  });
});

describe("before the folders are known", () => {
  const onRead = { workspace: NO_WORKSPACE, access: "plan" as const };
  const drawHeld = (repoPath: string) => {
    put(
      "s",
      {
        record: recordWith({ ...onRead, repoPath }),
        turns: [turn("t1", [plan({ markdown: `See ${HOME}/x.ts` })])],
      },
      {
        repoPath,
        last: { outcome: "done", access: "plan", artifact: "plan" } as never,
      },
    );
    return drawPart(
      <>
        <Header
          repoPath={repoPath}
          summary={useAgentStore.getState().summaries.s}
          narrow={false}
        />
        <Timeline sessionId="s" />
      </>,
    );
  };
  const copy = () => screen.getByRole("button", { name: "Copy" });

  it("no card and no copy shows the raw text", async () => {
    const home = await holdHome();
    drawHeld("C:/repos/first");
    await act(async () => void (await settle()));
    expect(html()).not.toContain(HOME);
    expect(
      document.querySelector("[data-timeline-row] [aria-busy]"),
    ).toBeTruthy();
    expect(copy()).toHaveAccessibleDescription("The session is still loading.");
    await act(() => home.known(HOME));
    expect(words()).toContain("See ~/x.ts");
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    expect(copy()).not.toHaveAttribute("aria-disabled", "true");
  });

  it("a lookup that fails holds nothing back", async () => {
    const home = await holdHome();
    vi.mocked(repoIdentityStrict).mockRejectedValue(new Error("no git"));
    onTestFinished(() => {
      vi.mocked(repoIdentityStrict).mockImplementation(async (path) => path);
    });
    drawHeld("C:/repos/second");
    await act(() => home.fail());
    expect(words()).toContain(`See ${HOME}/x.ts`);
    expect(copy()).not.toHaveAttribute("aria-disabled", "true");
  });
});

it("leaves the rest of the conversation raw", async () => {
  const said = `At ${REPO}/src/a.ts and ${HOME}/x.ts`;
  for (const item of [
    text("x", said),
    thought("x", said),
    tool("x", "run", said),
  ]) {
    await drawn([item]);
    expect(html()).toContain(`${HOME}/x.ts`);
    cleanup();
  }
});

describe("what leaves the app", () => {
  const session = (items: Item[], change: Partial<SessionRecord> = {}) => ({
    record: recordWith(change),
    turns: [turn("t1", items)],
  });

  it("is a plan without folders, whether copied or made an issue", () => {
    expect(planText(session([plan()]))).toBe(`# Move src\n\n${CLEAN}`);
    expect(planIssue(session([plan()]))).toEqual({
      title: "Move src",
      body: CLEAN,
    });
    expect(planIssue(session([]))).toBeNull();
    expect(planText(session([]))).toBe("");
  });

  it("has the title once, above whichever heading the text begins with", () => {
    const of = (markdown: string) =>
      reportText(session([report({ title: "How apps retry", markdown })]));
    const once = "# How apps retry\n\nIn three ways.";
    expect(of("## How `apps` retry\n\nIn three ways.")).toBe(once);
    expect(of("How apps retry\n===\n\nIn three ways.")).toBe(once);
    expect(of("\n**How apps retry**\n\nIn three ways.")).toBe(once);
    for (const own of [
      "How apps retry\ndiffers from app to app.",
      "- How apps retry\n\n- What they show",
      "## Something else\n\nIn three ways.",
    ])
      expect(of(own)).toBe(`# How apps retry\n\n${own}`);
  });

  it("is a report without folders, with what it was asked", () => {
    expect(reportTitle(session([report()]))).toBe("About src");
    expect(reportText(session([report()]))).toBe(`# About src\n\n${CLEAN}`);
    expect(reportText(session([]))).toBe("");
    // A fence that the first one leaves open hides nothing in the next.
    const first = report({ markdown: `# First\n\n\`\`\`sh\ncat ${REPO}/b.ts` });
    const { record } = session([]);
    const asked = prompt(`Why does ${HOME}/x.ts\nfail?`);
    const turns = [
      turn("t1", [first], { prompt: asked }),
      turn("t2", [report()]),
    ];
    expect(reportText({ record, turns })).toBe(
      `# About src\n\n${CLEAN}\n\n---\n\n## Earlier in this session\n\n> **Asked:** Why does ~/x.ts\n> fail?\n\n# First\n\n\`\`\`sh\ncat ${REPO}/b.ts`,
    );
  });

  it("knows the folders of every kind of session", () => {
    const of = (change: Partial<SessionRecord>) =>
      ownFoldersOf(recordWith(change));
    expect(of({ workspace: NO_WORKSPACE })).toEqual([REPO]);
    // Its text still names the worktree that is gone.
    expect(of({ kept: true })).toContain(TREE);
  });
});
