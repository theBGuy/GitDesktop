import { homeDir } from "@tauri-apps/api/path";
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlanView } from "@/features/plan/PlanView";
import { type PlanRun, usePlanStore } from "@/features/plan/store";
import { ResearchView } from "@/features/research/ResearchView";
import { type ResearchRun, useResearchStore } from "@/features/research/store";
import { AgentTranscript } from "@/features/sessions/AgentTranscript";
import type { TranscriptSegment } from "@/lib/ai/agent";
import { loadHomeFolder } from "@/lib/ai/own-folders";
import { repoIdentityStrict } from "@/lib/git/repo-identity";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { invoke } from "@/lib/tauri/invoke";
import { renderWithClient } from "./markdown-mermaid-fixtures";

vi.mock("@tauri-apps/api/path", () => ({ homeDir: vi.fn() }));
vi.mock("@/lib/tauri/invoke", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/tauri/invoke")>();
  return { ...real, invoke: vi.fn(real.invoke) };
});
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useForgeStatus: () => ({ data: undefined }),
}));
vi.mock("@/features/plan/persistence", () => ({
  loadPersistedPlans: vi.fn(async () => []),
  savePersistedPlans: vi.fn(async () => undefined),
}));
vi.mock("@/features/research/persistence", () => ({
  loadPersistedResearch: vi.fn(async () => []),
  savePersistedResearch: vi.fn(async () => undefined),
}));
vi.mock("@/features/sessions/persistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/sessions/persistence")>()),
  loadPersistedSessions: vi.fn(async () => []),
}));

const REPO = "C:/Work/shop";
const HOME = "C:/Users/jo";
const WEB = "https://en.wikipedia.org/wiki/Git_(software)";

const RAW = [
  `Edit [src/a.ts](file:///${REPO}/src/a.ts#L5) and \`${REPO}/src/b.ts:3\`.`,
  `Run \`${HOME}/.venv/bin/python scripts/run.py --x\`.`,
  `Read [Git](${WEB}).`,
].join("\n\n");

const segments = (): TranscriptSegment[] => [
  { type: "text", text: RAW },
  { type: "tool", tool: "run", target: "pnpm build" },
  { type: "text", text: `After: ${REPO}/src/c.ts` },
];

const PLAN: PlanRun = {
  id: "p1",
  repoPath: REPO,
  agent: "claude",
  model: "",
  effort: "",
  sessionId: "sid-p1",
  nativeSessionId: null,
  origin: { goal: "Goal", issueTitle: null },
  seed: null,
  generating: false,
  stopped: false,
  text: "Saved prose.",
  status: "",
  segments: [],
  draft: null,
  costUsd: null,
  implementedSessionId: null,
  error: null,
};

const RESEARCH: ResearchRun = {
  id: "r1",
  repoPath: REPO,
  agent: "claude",
  model: "",
  effort: "",
  depth: "deep",
  sessionId: "sid-r1",
  nativeSessionId: null,
  origin: { topic: "Topic", depth: "deep" },
  seed: null,
  generating: false,
  stopped: false,
  text: "Saved report.",
  status: "",
  segments: [],
  currentPrompt: "Prompt",
  report: null,
  costUsd: null,
  reportPath: null,
  error: null,
};

/** Loads `folder` as the home folder, the way boot does. */
async function homeIs(folder: string) {
  vi.mocked(homeDir).mockResolvedValue(folder);
  await loadHomeFolder();
}

/** The page's markup, so a folder in an attribute counts as shown too. */
const html = () => document.body.innerHTML;
const text = () => document.body.textContent ?? "";

function expectClean() {
  expect(html()).not.toContain(REPO);
  expect(html()).not.toContain(HOME);
  expect(html()).not.toContain("file:");
  expect(text()).toContain("Edit src/a.ts:5 and src/b.ts:3.");
  expect(text()).toContain("~/.venv/bin/python scripts/run.py --x");
  expect(document.querySelector(`a[href="${WEB}"]`)?.textContent).toBe("Git");
  const order = ["Edit", "pnpm build", "After: src/c.ts"].map((s) =>
    text().indexOf(s),
  );
  expect(order[0]).toBeGreaterThanOrEqual(0);
  expect(order[1]).toBeGreaterThan(order[0]);
  expect(order[2]).toBeGreaterThan(order[1]);
}

beforeEach(async () => {
  vi.stubGlobal("isTauri", true);
  useUiStore.setState(useUiStore.getInitialState(), true);
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  await homeIs(HOME);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("AI prose on screen", () => {
  it("a plan names no folder of the user's, and its run keeps the raw text", () => {
    const run = { ...PLAN, segments: segments() };
    usePlanStore.setState({ runs: [run], activePlanId: run.id });
    renderWithClient(<PlanView repoPath={REPO} />);
    expectClean();
    expect(usePlanStore.getState().runs[0].segments).toEqual(segments());
  });

  it("an earlier research turn names none either", () => {
    const run: ResearchRun = {
      ...RESEARCH,
      history: [
        {
          prompt: "",
          segments: segments(),
          text: "Saved report.",
          report: null,
          costUsd: null,
        },
      ],
    };
    useResearchStore.setState({ runs: [run], activeResearchId: run.id });
    renderWithClient(<ResearchView />);
    expectClean();
    expect(useResearchStore.getState().runs[0].history?.[0].segments).toEqual(
      segments(),
    );
  });

  it("the current research turn names none either", () => {
    const run = { ...RESEARCH, segments: segments() };
    useResearchStore.setState({ runs: [run], activeResearchId: run.id });
    renderWithClient(<ResearchView />);
    expectClean();
    expect(useResearchStore.getState().runs[0].segments).toEqual(segments());
  });
});

describe("a run saved without segments", () => {
  const RAW_TEXT = `${RAW}\n\nAfter pnpm build. After: ${REPO}/src/c.ts`;

  it("a plan shows its prose without folders and with its file links", () => {
    for (const segments of [undefined, []]) {
      const run = { ...PLAN, text: RAW_TEXT, segments };
      usePlanStore.setState({ runs: [run], activePlanId: run.id });
      renderWithClient(<PlanView repoPath={REPO} />);
      expectClean();
      expect(document.querySelector("[data-gd-file='src/b.ts']")).toBeTruthy();
      expect(usePlanStore.getState().runs[0].text).toBe(RAW_TEXT);
      cleanup();
    }
  });

  it("research shows neither turn's folders, and no file links", () => {
    const run: ResearchRun = {
      ...RESEARCH,
      text: `Now ${REPO}/src/now.ts and ${HOME}/now.ts`,
      segments: undefined,
      history: [{ prompt: "", text: RAW_TEXT, report: null, costUsd: null }],
    };
    useResearchStore.setState({ runs: [run], activeResearchId: run.id });
    renderWithClient(<ResearchView />);
    expectClean();
    expect(text()).toContain("Now src/now.ts and ~/now.ts");
    expect(document.querySelector("[data-gd-file]")).toBeNull();
    expect(useResearchStore.getState().runs[0]).toEqual(run);
  });
});

describe("AgentTranscript with hideFolders", () => {
  const show = (body: string, streaming = false) => (
    <AgentTranscript
      segments={[{ type: "text", text: body }]}
      baseDir={REPO}
      hideFolders
      streaming={streaming}
    />
  );

  it("keeps a fenced block as written", () => {
    renderWithClient(
      show(`See ${REPO}/a.ts\n\n\`\`\`sh\ncat ${REPO}/b.ts\n\`\`\`\n\nDone.`),
    );
    expect(text()).toContain("See a.ts");
    expect(document.querySelector("pre")?.textContent).toContain(
      `cat ${REPO}/b.ts`,
    );
  });

  it("shows no part of a folder while a link to a file arrives", () => {
    const link = `Edit [src/a.ts](file:///${REPO}/src/a.ts#L5)`;
    const view = renderWithClient(show("", true));
    for (let end = 1; end <= link.length; end++) {
      view.rerender(show(link.slice(0, end), true));
      expect(html()).not.toMatch(/C:|Work|shop/);
    }
    expect(text().trim()).toBe("Edit src/a.ts:5");
  });

  it("shows no whole folder at any point of a growing reply", () => {
    const view = renderWithClient(show("", true));
    for (let end = 1; end <= RAW.length; end++) {
      view.rerender(show(RAW.slice(0, end), true));
      expect(html()).not.toContain(REPO);
      expect(html()).not.toContain(HOME);
    }
    expect(text()).toContain("Edit src/a.ts:5 and src/b.ts:3.");
  });

  it("applies a home folder that becomes known after the reply is drawn", async () => {
    await homeIs("");
    const body = `Open ${HOME}/x.ts`;
    renderWithClient(show(body));
    expect(text()).toContain(body);
    await act(() => homeIs(HOME));
    expect(text()).toContain("Open ~/x.ts");
    expect(text()).not.toContain(HOME);
  });

  it("applies a main checkout that becomes known between two renders", async () => {
    const main = "D:/main/shop";
    const body = `Open ${main}/x.ts`;
    const view = renderWithClient(show(body));
    expect(text()).toContain(body);
    vi.mocked(invoke).mockResolvedValueOnce(`${main}/.git`);
    await repoIdentityStrict(REPO);
    view.rerender(show(body));
    expect(text()).toContain("Open .../shop/x.ts");
    expect(text()).not.toContain(main);
  });

  it("opens project files only, from the project down", () => {
    renderWithClient(
      show(`\`${REPO}/src/a.ts\` \`${HOME}/x/run.py\` \`~\\notes\\todo.md\``),
    );
    const spans = [...document.querySelectorAll("code")].map((el) => [
      el.textContent,
      el.getAttribute("data-gd-file"),
    ]);
    expect(spans).toEqual([
      ["src/a.ts", "src/a.ts"],
      ["~/x/run.py", null],
      ["~\\notes\\todo.md", null],
    ]);
  });
});

describe("a path of another checkout", () => {
  const TREE = "D:/wt/feat";
  const MAIN = "D:/main/Shop";
  const body = `\`${MAIN}/src/a.ts\` \`D:\\main\\Shop\\b.ts:3\` \`Shop/src/a.ts\` \`${TREE}/Shop/d.ts\` \`file:///${MAIN}/e.ts#L4\` \`${HOME}/notes.txt\``;
  const show = (baseDir: string, hideFolders: boolean, text = body) => (
    <AgentTranscript
      segments={[{ type: "text", text }]}
      baseDir={baseDir}
      hideFolders={hideFolders}
    />
  );
  /** Tells the app that `path` is a linked worktree of MAIN. */
  async function learnMain(path: string) {
    vi.mocked(invoke).mockResolvedValueOnce(`${MAIN}/.git`);
    await repoIdentityStrict(path);
  }
  const marks = () =>
    [...document.querySelectorAll("code")].map((el) => [
      el.textContent,
      el.getAttribute("data-gd-file"),
      el.getAttribute("role"),
    ]);

  it("is no link, and one of the worktree still is", async () => {
    await learnMain(TREE);
    renderWithClient(show(TREE, true));
    expect(marks()).toEqual([
      [".../Shop/src/a.ts", null, null],
      [".../Shop\\b.ts:3", null, null],
      ["Shop/src/a.ts", "Shop/src/a.ts", "button"],
      ["Shop/d.ts", "Shop/d.ts", "button"],
      [".../Shop/e.ts:4", null, null],
      ["~/notes.txt", null, null],
    ]);
  });

  it("is no link before or after the checkout becomes known", async () => {
    const tree = "D:/wt/late";
    const text = `Open \`${MAIN}/src/a.ts\` and \`Shop/src/b.ts\``;
    const kept = ["Shop/src/b.ts", "Shop/src/b.ts", "button"];
    const view = renderWithClient(show(tree, true, text));
    expect(marks()).toEqual([[`${MAIN}/src/a.ts`, null, null], kept]);
    await learnMain(tree);
    view.rerender(show(tree, true, text));
    expect(marks()).toEqual([[".../Shop/src/a.ts", null, null], kept]);
  });

  it("is no link when it is the checkout's own folder", async () => {
    const tree = "D:/wt/named";
    vi.mocked(invoke).mockResolvedValueOnce("D:/main/Next.js/.git");
    await repoIdentityStrict(tree);
    const body =
      "`D:/main/Next.js` `d:/MAIN/next.js:3` `D:/main/Next.js/` `Next.js` `src/Next.js`";
    renderWithClient(show(tree, true, body));
    expect(marks()).toEqual([
      [".../Next.js", null, null],
      [".../next.js:3", null, null],
      [".../Next.js/", null, null],
      ["Next.js", "Next.js", "button"],
      ["src/Next.js", "src/Next.js", "button"],
    ]);
  });

  it("is no link when a removed link's label names only its end, and the project's file is", async () => {
    await learnMain(TREE);
    const body = [
      `[\`Shop/src/a.ts\`](${MAIN}/src/a.ts#L5)`,
      `[\`src/a.ts:5\`](${MAIN}/src/a.ts#L5)`,
      `[\`./src/a.ts\`](${MAIN}/src/a.ts)`,
      `[\`notes/b.md\`](${HOME}/notes/b.md)`,
      `[\`src/a.ts\`](${TREE}/src/a.ts)`,
      `[\`a.ts\`](${TREE}/src/a.ts#L5)`,
      `[\`src/a.ts\`](D:/wt/other/src/a.ts)`,
    ].join(" ");
    renderWithClient(show(TREE, true, body));
    expect(marks()).toEqual([
      [".../Shop/src/a.ts", null, null],
      [".../Shop/src/a.ts:5", null, null],
      [".../Shop/src/a.ts", null, null],
      ["~/notes/b.md", null, null],
      ["src/a.ts", "src/a.ts", "button"],
      ["src/a.ts", "src/a.ts", "button"],
      [".../src/a.ts", null, null],
    ]);
  });

  it("stays a link without hideFolders", async () => {
    await learnMain(TREE);
    renderWithClient(show(TREE, false, "`Shop/src/a.ts`"));
    expect(marks()).toEqual([["Shop/src/a.ts", "Shop/src/a.ts", "button"]]);
  });
});

describe("AgentTranscript without hideFolders", () => {
  it.each([true, false])("shows the raw text (fileLinks %s)", (fileLinks) => {
    const body = `At ${REPO}/src/a.ts and \`${HOME}/x.ts\``;
    renderWithClient(
      <AgentTranscript
        segments={[{ type: "text", text: body }]}
        baseDir={REPO}
        fileLinks={fileLinks}
      />,
    );
    expect(text()).toContain(body.replaceAll("`", ""));
  });
});
