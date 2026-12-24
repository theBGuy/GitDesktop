import { act, cleanup } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "@/components/markdown/markdown";
import { MERMAID_SETTLE_MS } from "@/components/markdown/markdown-mermaid";
import { renderMermaidSvg } from "@/components/markdown/markdown-mermaid-engine";
import type { Item } from "@/features/agent/contract";
import {
  type StepScope,
  StepScopeContext,
} from "@/features/agent/conversation/context";
import { PlanCard } from "@/features/agent/conversation/items/Artifacts";
import { TextItem } from "@/features/agent/conversation/items/TextItem";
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
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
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

describe("an agent session's text", () => {
  const SCOPE: StepScope = {
    sessionId: "s",
    folder: "C:/repo",
    folders: ["C:/repo"],
    canStopItem: false,
    rewindHold: null,
    forkHold: null,
    isCommitting: false,
  };
  type ItemOf<T extends Item["type"]> = Extract<Item, { type: T }>;
  const text = (final: boolean, source: string): ItemOf<"text"> => ({
    id: "i1",
    type: "text",
    text: fence(source),
    final,
  });
  const plan = (state: "draft" | "ready", source: string): ItemOf<"plan"> => ({
    id: "i2",
    type: "plan",
    title: "The plan",
    markdown: fence(source),
    state,
    missingPaths: [],
  });
  const inScope = (row: ReactNode) => (
    <StepScopeContext value={SCOPE}>{row}</StepScopeContext>
  );

  it.each(["edit", "research"] as const)(
    "holds its fences while it grows, then draws (%s)",
    async (access) => {
      const source = fresh();
      const view = renderWithClient(
        inScope(<TextItem item={text(false, source)} access={access} live />),
      );
      await quietPeriods();
      expect(engine).not.toHaveBeenCalled();
      view.rerender(
        inScope(<TextItem item={text(true, source)} access={access} live />),
      );
      await settle();
      expect(engine).toHaveBeenCalledTimes(1);
      expect(diagramsIn(view.container)).toHaveLength(1);
    },
  );

  it("draws once its turn broke off, though it never got final", async () => {
    const source = fresh();
    const view = renderWithClient(
      inScope(<TextItem item={text(false, source)} access="edit" live />),
    );
    await quietPeriods();
    expect(engine).not.toHaveBeenCalled();
    view.rerender(
      inScope(
        <TextItem item={text(false, source)} access="edit" live={false} />,
      ),
    );
    await settle();
    expect(diagramsIn(view.container)).toHaveLength(1);
  });

  it("holds a plan's fences while it is a draft, then draws", async () => {
    const source = fresh();
    const view = renderWithClient(
      inScope(<PlanCard item={plan("draft", source)} access="plan" live />),
    );
    await quietPeriods();
    expect(engine).not.toHaveBeenCalled();
    view.rerender(
      inScope(<PlanCard item={plan("ready", source)} access="plan" live />),
    );
    await settle();
    expect(diagramsIn(view.container)).toHaveLength(1);
  });
});
