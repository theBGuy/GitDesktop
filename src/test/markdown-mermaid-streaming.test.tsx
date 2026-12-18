import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "@/components/markdown/markdown";
import { MERMAID_SETTLE_MS } from "@/components/markdown/markdown-mermaid";
import { renderMermaidSvg } from "@/components/markdown/markdown-mermaid-engine";
import { AgentTranscript } from "@/features/sessions/AgentTranscript";
import { SessionConversation } from "@/features/sessions/SessionConversation";
import type {
  AgentSession,
  SessionTurn,
  TurnStatus,
} from "@/features/sessions/store";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import {
  diagramsIn,
  fence,
  flowchart,
  flush,
  installPalette,
  MERMAID_SVG,
  renderWithClient,
  settle,
} from "./markdown-mermaid-fixtures";

vi.mock("@/components/markdown/markdown-mermaid-engine", async (orig) => ({
  ...(await orig<
    typeof import("@/components/markdown/markdown-mermaid-engine")
  >()),
  renderMermaidSvg: vi.fn(),
}));
// The session view's own reads, as find-in-page-session.test.tsx stubs them.
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/features/sessions/persistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/sessions/persistence")>()),
  loadPersistedSessions: vi.fn(async () => []),
}));
vi.mock("@/lib/ai/sandbox-queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/sandbox-queries")>()),
  useContainerStatus: () => ({ data: undefined, isError: false }),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (path: string) => path,
  repoIdentityStrict: async (path: string) => path,
}));
vi.mock("@/lib/git/api/repo-files", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api/repo-files")>()),
  readAgentCommands: async () => [],
}));

Element.prototype.scrollIntoView ??= () => undefined;

const engine = vi.mocked(renderMermaidSvg);
let removePalette: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  removePalette = installPalette();
  engine.mockReset();
  engine.mockResolvedValue(MERMAID_SVG);
  useUiStore.setState(useUiStore.getInitialState(), true);
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
});
afterEach(() => {
  cleanup();
  removePalette();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

let seq = 0;
const fresh = () => flowchart(`S${++seq}`);
const quietPeriods = () =>
  act(() => vi.advanceTimersByTimeAsync(MERMAID_SETTLE_MS * 4));

describe("a streaming body", () => {
  it("stays code: no call, no block, no class observer", async () => {
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    const view = renderWithClient(
      <Markdown streaming>{fence(fresh())}</Markdown>,
    );
    await quietPeriods();
    expect(engine).not.toHaveBeenCalled();
    expect(view.container.querySelector("[data-mermaid-block]")).toBeNull();
    expect(
      view.container.querySelector("pre[data-mermaid-source]"),
    ).not.toBeNull();
    expect(
      observe.mock.calls.filter(
        ([target]) => target === document.documentElement,
      ),
    ).toEqual([]);
  });

  it.each([
    ["drawn", () => engine.mockResolvedValueOnce(MERMAID_SVG)],
    ["failed", () => engine.mockRejectedValueOnce(new Error("bad"))],
  ])("shows code even over a cached %s verdict", async (_, seed) => {
    const source = fresh();
    seed();
    const other = renderWithClient(<Markdown>{fence(source)}</Markdown>);
    await settle();
    expect(engine).toHaveBeenCalledTimes(1);
    other.unmount();
    const view = renderWithClient(
      <Markdown streaming>{fence(source)}</Markdown>,
    );
    await quietPeriods();
    expect(view.container.querySelector("[data-mermaid-block]")).toBeNull();
    expect(
      view.container.querySelector("pre[data-mermaid-source]"),
    ).not.toBeNull();
    expect(engine).toHaveBeenCalledTimes(1);
  });

  it("draws at once when the flag drops over an old fence", async () => {
    const source = fresh();
    const view = renderWithClient(
      <Markdown streaming>{fence(source)}</Markdown>,
    );
    await quietPeriods();
    view.rerender(<Markdown>{fence(source)}</Markdown>);
    expect(engine).toHaveBeenCalledTimes(1);
    await flush();
    expect(diagramsIn(view.container)).toHaveLength(1);
  });

  it("draws at once when text and flag change together, final text only", async () => {
    let text = "graph TD";
    const view = renderWithClient(<Markdown streaming>{fence(text)}</Markdown>);
    for (const part of ["\n  A", " -->", ` S${++seq}`]) {
      text += part;
      view.rerender(<Markdown streaming>{fence(text)}</Markdown>);
      await act(() => vi.advanceTimersByTimeAsync(50));
    }
    text += "\n  B --> C";
    view.rerender(<Markdown>{fence(text)}</Markdown>);
    expect(engine).toHaveBeenCalledTimes(1);
    expect(engine.mock.calls[0][0]).toBe(text);
    await flush();
    expect(diagramsIn(view.container)).toHaveLength(1);
  });

  it("keeps a drawn block when the flag rises over its unchanged fence", async () => {
    const source = fresh();
    const view = renderWithClient(<Markdown>{fence(source)}</Markdown>);
    await settle();
    const [img] = diagramsIn(view.container);
    view.rerender(<Markdown streaming>{fence(source)}</Markdown>);
    expect(diagramsIn(view.container)).toEqual([img]);
    // A fence being written after it stays code, however long it pauses.
    const growing = `${fence(source)}\n\n${"```"}mermaid\ngraph TD\n  A`;
    view.rerender(<Markdown streaming>{growing}</Markdown>);
    await quietPeriods();
    expect(diagramsIn(view.container)).toEqual([img]);
    expect(
      view.container.querySelectorAll("pre[data-mermaid-source]"),
    ).toHaveLength(1);
    expect(engine).toHaveBeenCalledTimes(1);
  });

  it("puts a drawn block back to code when its fence changes while streaming", async () => {
    const source = fresh();
    const view = renderWithClient(<Markdown>{fence(source)}</Markdown>);
    await settle();
    view.rerender(<Markdown streaming>{fence(`${source}\n  Z`)}</Markdown>);
    expect(view.container.querySelector("[data-mermaid-block]")).toBeNull();
    expect(
      view.container.querySelector("pre[data-mermaid-source]"),
    ).not.toBeNull();
  });

  it("holds a drawn fence that leaves and comes back while streaming", async () => {
    const source = fresh();
    const view = renderWithClient(<Markdown>{fence(source)}</Markdown>);
    await settle();
    view.rerender(<Markdown streaming>{fence(fresh())}</Markdown>);
    view.rerender(<Markdown streaming>{fence(source)}</Markdown>);
    await quietPeriods();
    expect(view.container.querySelector("[data-mermaid-block]")).toBeNull();
    expect(
      view.container.querySelector("pre[data-mermaid-source]"),
    ).not.toBeNull();
  });
});

describe("the agent views", () => {
  it.each([true, false])(
    "draw a transcript without the flag after the quiet period (fileLinks %s)",
    async (fileLinks) => {
      const view = renderWithClient(
        <AgentTranscript
          fileLinks={fileLinks}
          segments={[{ type: "text", text: fence(fresh()) }]}
        />,
      );
      await act(() => vi.advanceTimersByTimeAsync(MERMAID_SETTLE_MS - 1));
      expect(engine).not.toHaveBeenCalled();
      await settle();
      expect(engine).toHaveBeenCalledTimes(1);
      expect(diagramsIn(view.container)).toHaveLength(1);
    },
  );

  const turn = (
    prompt: string,
    text: string,
    status: TurnStatus,
    segmented: boolean,
  ): SessionTurn => ({
    prompt,
    narration: text,
    status,
    statusText: "",
    segments: segmented ? [{ type: "text", text }] : undefined,
    commitHash: null,
    costUsd: null,
    error: null,
  });

  const session = (turns: SessionTurn[]): AgentSession =>
    ({
      id: "s1",
      repoPath: "C:/repo",
      worktreePath: "C:/repo-wt",
      branch: "gd/session/s1",
      base: "abc",
      headHash: "abc",
      claudeSessionId: "c1",
      model: "",
      effort: "",
      isolation: "worktree",
      agent: "claude",
      running: turns.at(-1)?.status === "running",
      kept: false,
      turns,
    }) as AgentSession;

  const statuses: TurnStatus[] = ["running", "committing", "done", "error"];
  for (const segmented of [true, false])
    it.each(statuses)(
      `hold a reply's fences while its turn is %s (${segmented ? "segments" : "narration"})`,
      async (status) => {
        const earlier = fresh();
        const last = fresh();
        const view = renderWithClient(
          <SessionConversation
            session={session([
              turn("First", fence(earlier), "done", segmented),
              turn("Second", fence(last), status, segmented),
            ])}
            repoPath="C:/repo"
            terminalOpen
          />,
        );
        await quietPeriods();
        await flush();
        const asked = engine.mock.calls.map(([source]) => source);
        expect(asked).toContain(earlier);
        if (status === "running") expect(asked).not.toContain(last);
        else expect(asked).toContain(last);
        expect(diagramsIn(view.container)).toHaveLength(
          status === "running" ? 1 : 2,
        );
      },
    );
});
