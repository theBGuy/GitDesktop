import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useAiStream } from "@/features/conversations/useAiStream";
import { ConflictResolveView } from "@/features/repository/ConflictResolveView";
import { useAnalyzeScript } from "@/features/scripts/useAnalyzeScript";
import { useGenerateScript } from "@/features/scripts/useGenerateScript";
import { type ReviewEvent, runAgentReview } from "@/lib/ai/agent";
import { aiExcludePatterns } from "@/lib/ai/ignore";
import { runCliStream, streamAi } from "@/lib/ai/stream";
import type { AiSettings } from "@/lib/ai/types";
import {
  getSecret,
  gitReviewWorktree,
  readRepoInstructions,
} from "@/lib/git/api";
import {
  type ConflictSides,
  conflictSides,
  diffContents,
  resolveConflict,
} from "@/lib/git/conflict";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useConflictResolve } from "@/lib/stores/conflict-resolve";
import { useUiStore } from "@/lib/stores/ui";
import { type Part, streamResult, text } from "./ai-stream-parts";
import { learnHome } from "./learn-home";
import { unmockedCommands } from "./setup";

const streamTextMock = vi.hoisted(() => vi.fn());
vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ai")>()),
  streamText: streamTextMock,
}));
vi.mock("@/lib/ai/model-factory", () => ({ createModel: () => ({}) }));

// The backend is the seam: the hooks, both stream engines and the CLI client stay
// real, so each test covers every hop the flag crosses.
vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/agent")>()),
  runAgentReview: vi.fn(),
  cancelAgentReview: vi.fn(async () => undefined),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  getSecret: vi.fn(),
  readRepoInstructions: vi.fn(),
  gitFetchObjects: vi.fn(async () => undefined),
  gitReviewWorktree: vi.fn(),
  gitRemoveWorktree: vi.fn(async () => undefined),
}));
vi.mock("@/lib/git/conflict", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/conflict")>()),
  conflictSides: vi.fn(),
  resolveConflict: vi.fn(),
  diffContents: vi.fn(),
}));
vi.mock("@/lib/ai/ignore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/ignore")>()),
  aiExcludePatterns: vi.fn(),
}));

const REPO = "C:/repos/demo";
const PATH = "docs/a.md";
const CLI = { provider: "opencode-cli", model: "m" } as const;
const SETTINGS = {
  ...DEFAULT_SETTINGS,
  ai: { ...DEFAULT_SETTINGS.ai, ...CLI },
  reviewAi: { ...DEFAULT_SETTINGS.reviewAi, ...CLI },
};
const SIDES: ConflictSides = {
  working: "a\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> topic\n",
  base: "a\nbase\n",
  ours: "a\nours\n",
  theirs: "a\ntheirs\n",
  aiIgnored: { ignored: false, unreadable: false },
  workingExists: true,
  workingUndecodable: false,
  undecodable: false,
  workingHash: "h1",
  workingMatchesSurvivor: null,
};

/** Every run sends only `text`, as its final answer (Codex streams no deltas). */
function answerWith(text: string) {
  vi.mocked(runAgentReview).mockImplementation(async (args) => {
    const done = { kind: "done", text, isError: false, costUsd: null } as const;
    args.onEvent(done);
    return done;
  });
}

/** Every run streams `chunks`, then ends with their join as its final answer. */
function streamOf(...chunks: string[]) {
  vi.mocked(runAgentReview).mockImplementation(async (args) => {
    for (const text of chunks) args.onEvent({ kind: "delta", text });
    const done: ReviewEvent = {
      kind: "done",
      text: chunks.join(""),
      isError: false,
      costUsd: null,
    };
    args.onEvent(done);
    return done;
  });
}

beforeEach(() => {
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(SETTINGS),
  );
  vi.mocked(getSecret).mockResolvedValue(null);
  vi.mocked(readRepoInstructions).mockResolvedValue(null);
  vi.mocked(aiExcludePatterns).mockResolvedValue([]);
  vi.mocked(conflictSides).mockResolvedValue(SIDES);
  vi.mocked(resolveConflict).mockResolvedValue({ kind: "written" });
  vi.mocked(diffContents).mockRejectedValue(new Error("no diff"));
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ repoPath: REPO });
  useConflictResolve.setState(useConflictResolve.getInitialState(), true);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("AI output that is file content or data keeps its file URLs", () => {
  it.each([
    ["bare", (file: string) => answerWith(file)],
    ["fenced", (file: string) => answerWith(`\`\`\`\n${file}\`\`\``)],
    ["streamed", (file: string) => streamOf(file.slice(0, 20), file.slice(20))],
  ])("a merged file is written as the model gave it (%s)", async (_, send) => {
    const file = "# A\n[a](file:///x)\nfile:///C:/Users/me/a\n";
    send(file);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(settingsKeys.settings, structuredClone(SETTINGS));
    render(
      <QueryClientProvider client={client}>
        <ConflictResolveView repoPath={REPO} path={PATH} />
      </QueryClientProvider>,
    );
    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: "Accept & stage" }));
    await waitFor(() => expect(resolveConflict).toHaveBeenCalledTimes(1));
    expect(vi.mocked(resolveConflict).mock.calls[0][2]).toBe(file);
  });

  it.each([
    ["whole", ['open "file:///C:/Users/me/x.html"\n# [a](file:///x)']],
    ["streamed", ['open "file:///C:/Us', 'ers/me/x.html"\n# [a](file:///x)']],
  ])("a generated script (%s)", async (how, chunks) => {
    const script = chunks.join("");
    if (how === "whole") answerWith(script);
    else streamOf(...chunks);
    const onBody = vi.fn();
    const { result } = renderHook(() => useGenerateScript(REPO));
    await act(() =>
      result.current.generate({
        description: "Open the page",
        interpreter: "bash",
        onBody,
      }),
    );
    expect(onBody).toHaveBeenLastCalledWith(script);
  });

  it("a script analysis", async () => {
    const description = "Opens file:///C:/Users/me/x.html";
    answerWith(JSON.stringify({ name: "Open", description, args: [] }));
    const onResult = vi.fn();
    const { result } = renderHook(() => useAnalyzeScript(REPO));
    await act(() =>
      result.current.analyze({ interpreter: "bash", body: "x", onResult }),
    );
    expect(onResult).toHaveBeenCalledWith(
      expect.objectContaining({ description }),
    );
  });
});

describe("a prose generation loses its links to local files", () => {
  it("though a link is split across two chunks", async () => {
    streamOf("Fix [src/a.ts](file:///C:/Us", "ers/me/src/a.ts#L5).");
    const onChunk = vi.fn();
    const { result } = renderHook(() => useAiStream(REPO));
    const text = await act(() =>
      result.current.run(async () => ({ system: "", prompt: "p" }), {
        onChunk,
      }),
    );
    expect(onChunk).toHaveBeenLastCalledWith("Fix src/a.ts:5.");
    expect(text).toBe("Fix src/a.ts:5.");
  });

  it("and the path of the repository it runs for", async () => {
    streamOf("Fix `C:/repos/de", "mo/src/a.ts` in C:/repos/demo.");
    useUiStore.setState({ repoPath: "C:/repos/other" });
    const { result } = renderHook(() => useAiStream(REPO));
    const text = await act(() =>
      result.current.run(async () => ({ system: "", prompt: "p" })),
    );
    expect(text).toBe("Fix `src/a.ts` in demo.");
  });

  it("and the home folder when it becomes known mid-run", async () => {
    vi.mocked(runAgentReview).mockImplementation(async (args) => {
      args.onEvent({ kind: "delta", text: "Fix C:/Users/late/a.ts" });
      await learnHome("C:/Users/late");
      args.onEvent({ kind: "delta", text: " now" });
      const text = "Fix C:/Users/late/a.ts now";
      const done = {
        kind: "done",
        text,
        isError: false,
        costUsd: null,
      } as const;
      args.onEvent(done);
      return done;
    });
    const onChunk = vi.fn();
    const { result } = renderHook(() => useAiStream(REPO));
    const text = await act(() =>
      result.current.run(async () => ({ system: "", prompt: "p" }), {
        onChunk,
      }),
    );
    expect(onChunk.mock.calls[0]).toEqual(["Fix C:/Users/late/a.ts"]);
    expect(text).toBe("Fix ~/a.ts now");
  });
});

describe("a CLI run's texts and thoughts", () => {
  const LINK = "[a](C:/Users/me/a.ts#L5)";
  it.each([
    ["lose their local links", false, "a:5"],
    ["stay raw when verbatim", true, LINK],
  ])("%s", async (_, verbatim, shown) => {
    vi.mocked(runAgentReview).mockImplementation(async (args) => {
      args.onEvent({ kind: "delta", text: `Reading ${LINK}\n\n` });
      args.onEvent({ kind: "delta", text: `See ${LINK}` });
      const done: ReviewEvent = {
        kind: "done",
        text: `See ${LINK}`,
        isError: false,
        costUsd: null,
      };
      args.onEvent(done);
      return done;
    });
    const setText = vi.fn();
    const onThoughts = vi.fn();
    await runCliStream({
      ai: SETTINGS.reviewAi,
      system: "",
      prompt: "p",
      repoPath: REPO,
      setText,
      setStatus: vi.fn(),
      registerId: vi.fn(),
      onThoughts,
      verbatim,
    });
    expect(setText.mock.calls.map(([text]) => text)).toEqual([
      `Reading ${shown}\n\n`,
      `Reading ${shown}\n\nSee ${shown}`,
      `See ${shown}`,
    ]);
    expect(onThoughts).toHaveBeenCalledExactlyOnceWith(`Reading ${shown}`);
  });

  it("lose the repository's folder and the review worktree's", async () => {
    vi.mocked(gitReviewWorktree).mockResolvedValue("D:/reviews/wt-1");
    answerWith("See D:/reviews/wt-1/src/a.ts:5 and C:\\repos\\demo\\b.ts.");
    const setText = vi.fn();
    await runCliStream({
      ai: { ...SETTINGS.reviewAi, cliRepoAware: true },
      system: "",
      prompt: "p",
      repoPath: REPO,
      headSha: "0123456789abcdef0123456789abcdef01234567",
      setText,
      setStatus: vi.fn(),
      registerId: vi.fn(),
    });
    expect(setText).toHaveBeenLastCalledWith("See src/a.ts:5 and b.ts.");
  });
});

describe("an API provider's texts and thoughts", () => {
  const RAW =
    "See [src/a.ts](file:///C:/repos/demo/src/a.ts#L5), `C:/repos/demo/b.ts` and C:/repos/demo.";
  const CLEAN = "See src/a.ts:5, `b.ts` and demo.";

  /** One streamed block, a few characters at a time. */
  const typed = (whole: string): Part[] => [
    { type: "text-start", id: "1" },
    ...(whole.match(/.{1,3}/gs) ?? []).map((part) => ({
      type: "text-delta",
      id: "1",
      text: part,
    })),
    { type: "text-end", id: "1" },
  ];
  const TOOL: Part = { type: "tool-call", toolName: "read_file", input: {} };
  const STOP: Part = { type: "finish", finishReason: "stop" };

  async function run(parts: Part[], agentic: boolean, verbatim?: boolean) {
    vi.mocked(getSecret).mockResolvedValue("test-key");
    streamTextMock.mockReturnValue(streamResult(parts));
    const texts: string[] = [];
    const onThoughts = vi.fn();
    await streamAi({
      ai: { provider: "openai", model: "m" } as AiSettings,
      system: "",
      prompt: "p",
      repoPath: REPO,
      reviewTools: agentic ? {} : undefined,
      setText: (t) => texts.push(t),
      setStatus: vi.fn(),
      onThoughts,
      onAbort: vi.fn(),
      onCliId: vi.fn(),
      verbatim,
    });
    return { texts, onThoughts };
  }

  it.each([false, true])(
    "never show the project's folder (agentic: %s)",
    async (agentic) => {
      const { texts } = await run([...typed(RAW), STOP], agentic);
      for (const shown of texts) expect(shown).not.toContain(REPO);
      expect(texts.at(-1)).toBe(CLEAN);
    },
  );

  it("an agentic run's narration is clean too", async () => {
    const parts = [...typed(`First ${RAW}`), TOOL, ...typed(RAW), STOP];
    const { texts, onThoughts } = await run(parts, true);
    for (const shown of texts) expect(shown).not.toContain(REPO);
    expect(texts.at(-1)).toBe(CLEAN);
    expect(onThoughts).toHaveBeenCalledExactlyOnceWith(`First ${CLEAN}`);
  });

  it("stay byte for byte when verbatim", async () => {
    const plain = await run([...typed(RAW), STOP], false, true);
    expect(plain.texts.at(-1)).toBe(RAW);
    const parts = [...text(`First ${RAW}`), TOOL, ...text(RAW), STOP];
    const { texts, onThoughts } = await run(parts, true, true);
    expect(texts).toEqual([`First ${RAW}`, `First ${RAW}\n\n${RAW}`, RAW]);
    expect(onThoughts).toHaveBeenCalledExactlyOnceWith(`First ${RAW}`);
  });

  it("a merged file is written as the model gave it", async () => {
    const file = "# A\n[a](file:///x)\nC:/repos/demo/a\n";
    vi.mocked(getSecret).mockResolvedValue("test-key");
    streamTextMock.mockReturnValue(streamResult([...typed(file), STOP]));
    const http = { provider: "openai", model: "m" } as const;
    const settings = {
      ...SETTINGS,
      ai: { ...SETTINGS.ai, ...http },
      reviewAi: { ...SETTINGS.reviewAi, ...http },
    };
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(settingsKeys.settings, settings);
    vi.mocked(loadSettings).mockResolvedValue(settings);
    render(
      <QueryClientProvider client={client}>
        <ConflictResolveView repoPath={REPO} path={PATH} />
      </QueryClientProvider>,
    );
    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: "Accept & stage" }));
    await waitFor(() => expect(resolveConflict).toHaveBeenCalledTimes(1));
    expect(vi.mocked(resolveConflict).mock.calls[0][2]).toBe(file);
  });
});
