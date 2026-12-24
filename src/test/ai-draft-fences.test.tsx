import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useGenerateCommitMessage } from "@/features/commit/useGenerateCommitMessage";
import { useGenerateIssueDraft } from "@/features/issues/useGenerateIssueDraft";
import { useGeneratePrDescription } from "@/features/pulls/useGeneratePrDescription";
import { useGenerateRepoDescription } from "@/features/repo-settings/useGenerateRepoDescription";
import { useGenerateBranchName } from "@/features/repository/useGenerateBranchName";
import { createAiClient } from "@/lib/ai/client";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { holdHome, learnHome, settled } from "./learn-home";
import { unmockedCommands } from "./setup";

const DIFF = vi.hoisted(() => ({
  text: "diff --git a/src/a.ts b/src/a.ts\n+x\n",
  truncated: false,
  files: [{ path: "src/a.ts", added: 1, deleted: 0, isBinary: false }],
  excludedFiles: 0,
  unreadableFiles: 0,
}));

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/ai/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/client")>()),
  createAiClient: vi.fn(),
}));
vi.mock("@/lib/ai/ignore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/ignore")>()),
  aiExcludePatterns: vi.fn(async () => []),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitStagedDiff: vi.fn(async () => DIFF),
  gitBranchDiff: vi.fn(async () => DIFF),
  gitBranches: vi.fn(async () => []),
  gitRecentCommits: vi.fn(async () => []),
  readIssueTemplates: vi.fn(async () => []),
  readRepoInstructions: vi.fn(async () => null),
  readTextFile: vi.fn(async () => "# Shop"),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: vi.fn(async (path: string) => path),
}));

const REPO = "/repos/shop";
const HOME = "/home/alice";

/** Answers with a fence the parser drops, each with the body it leaves. */
const WRAPPED: [
  string,
  (title: string, prose: string) => string,
  (prose: string) => string,
][] = [
  [
    "a fence labelled git",
    (title, prose) => `\`\`\`git\n${title}\n\n${prose}\n\`\`\``,
    (prose) => prose,
  ],
  [
    "a markdown fence that holds a code block",
    (title, prose) =>
      `\`\`\`markdown\n${title}\n\n\`\`\`\nmake\n\`\`\`\n\n${prose}\n\`\`\``,
    (prose) => `\`\`\`\nmake\n\`\`\`\n\n${prose}`,
  ],
  [
    "a fence that ends before a remark",
    (title, prose) => `\`\`\`git\n${title}\n\nUse it.\n\`\`\`\n\n${prose}`,
    (prose) => `Use it.\n\`\`\`\n\n${prose}`,
  ],
];
const TITLE = `Fix ${HOME}/a.ts`;
const PROSE = `Read ${HOME}/.config/shop.json and ${REPO}/src/b.ts.`;
const CLEAN_TITLE = "Fix ~/a.ts";
const CLEAN_PROSE = "Read ~/.config/shop.json and src/b.ts.";

/** The model streams `answer`, three characters at a time. */
function answerWith(answer: string) {
  vi.mocked(createAiClient).mockResolvedValue({
    stream: async function* () {
      yield* answer.match(/.{1,3}/gs) ?? [];
    },
    testConnection: async () => ({ ok: true }),
  } as never);
}

interface Draft {
  title: string;
  body: string;
}

/** Every preview hides both folders, and the last one is the wanted draft. */
function expectClean(previews: Draft[], wanted: Draft) {
  for (const { title, body } of previews) {
    for (const folder of [HOME, REPO]) {
      expect(title).not.toContain(folder);
      expect(body).not.toContain(folder);
    }
  }
  expect(previews.at(-1)).toMatchObject(wanted);
}

/** The draft was also shown while it was being written. */
function expectStreamed(previews: Draft[], wanted: Draft) {
  const unfinished = previews.filter((p) => p.body && p.body !== wanted.body);
  expect(unfinished).not.toEqual([]);
}

function wrapper({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={new QueryClient()}>
      {children}
    </QueryClientProvider>
  );
}

beforeEach(async () => {
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ repoPath: REPO });
  await learnHome(HOME);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe.each(WRAPPED)(
  "a draft inside %s hides the user's folders",
  (_, wrap, bodyOf) => {
    const wanted = { title: CLEAN_TITLE, body: bodyOf(CLEAN_PROSE) };

    it("in a commit message, at every chunk", async () => {
      answerWith(wrap(TITLE, PROSE));
      const drafts: Draft[] = [];
      const stop = useUiStore.subscribe((s) =>
        drafts.push({ title: s.commitTitle, body: s.commitBody }),
      );
      const { result } = renderHook(() => useGenerateCommitMessage(REPO));
      await act(() => result.current.generate());
      stop();
      expectClean(drafts, wanted);
      expectStreamed(drafts, wanted);
    });

    it("in a commit message asked for before the home folder is known", async () => {
      const home = await holdHome();
      answerWith(wrap(TITLE, PROSE));
      const drafts: Draft[] = [];
      const stop = useUiStore.subscribe((s) =>
        drafts.push({ title: s.commitTitle, body: s.commitBody }),
      );
      const { result } = renderHook(() => useGenerateCommitMessage(REPO));
      await act(async () => {
        const done = result.current.generate();
        await settled();
        expect(drafts.some((d) => d.title || d.body)).toBe(false);
        await home.known(HOME);
        await done;
      });
      stop();
      expectClean(drafts, wanted);
      expectStreamed(drafts, wanted);
    });

    it("in a pull request description, at every chunk", async () => {
      answerWith(wrap(TITLE, PROSE));
      const drafts: Draft[] = [];
      const { result } = renderHook(() => useGeneratePrDescription(REPO));
      const final = await act(() =>
        result.current.generate(
          "main",
          "feat",
          ["work"],
          (draft) => drafts.push(draft),
          async () => ({ availableLabels: [] }),
        ),
      );
      expectClean(drafts, wanted);
      expectStreamed(drafts, wanted);
      expect(final).toMatchObject(wanted);
    });

    it("in an issue draft, shown once it is finished", async () => {
      answerWith(wrap(`Title: ${TITLE}`, PROSE));
      const drafts: Draft[] = [];
      const { result } = renderHook(() => useGenerateIssueDraft(REPO));
      await act(() =>
        result.current.generate({
          notes: "n",
          repoName: "shop",
          onResult: (draft) => drafts.push(draft),
        }),
      );
      expectClean(drafts, wanted);
    });

    it("in a repository description", async () => {
      answerWith(wrap(`Description: Reads ${HOME}/shop.json`, "Topics: cli"));
      const onResult = vi.fn();
      const { result } = renderHook(() => useGenerateRepoDescription(REPO));
      await act(() => result.current.generate({ repoName: "shop", onResult }));
      expect(onResult).toHaveBeenCalledExactlyOnceWith({
        description: "Reads ~/shop.json",
        topics: ["cli"],
      });
    });

    it("in a branch name", async () => {
      answerWith(wrap(`${REPO}/fix-cart`, ""));
      const onName = vi.fn();
      const { result } = renderHook(() => useGenerateBranchName(REPO), {
        wrapper,
      });
      await act(() =>
        result.current.generate({
          entries: [],
          useWorkingTree: true,
          committedRev: null,
          subjectsDescribeTree: false,
          onName,
        }),
      );
      expect(onName).toHaveBeenCalledExactlyOnceWith(
        "fix-cart",
        "working-tree",
      );
    });
  },
);

it("starts one commit message at a time, however often Generate is pressed", async () => {
  answerWith("Fix the cart\n\nBody.");
  const { result } = renderHook(() => useGenerateCommitMessage(REPO));
  await act(async () => {
    const first = result.current.generate();
    await Promise.all([first, result.current.generate()]);
  });
  expect(createAiClient).toHaveBeenCalledOnce();
  expect(useUiStore.getState()).toMatchObject({
    commitTitle: "Fix the cart",
    generating: false,
  });
});
