import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EffortPick } from "@/features/agent/composer/AgentModel";
import type { Isolation } from "@/features/agent/contract";
import {
  type AgentKind,
  type EffortSupport,
  listAgentEffortLevels,
} from "@/lib/ai/agent";
import { EFFORT_DEFAULT_USED } from "@/lib/ai/effort-levels";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/agent")>()),
  listAgentEffortLevels: vi.fn(),
}));

const listMock = vi.mocked(listAgentEffortLevels);
const LEVELS = ["low", "medium", "high", "xhigh"] as const;
const LEVEL_REASON = "Not offered by m1 in opencode.";
const NOT_FOUND =
  "opencode CLI not found. Install it or set its path in Settings.";

const withoutMax: EffortSupport = {
  perModel: true,
  levels: LEVELS.map((level) =>
    level === "xhigh"
      ? { level, variant: null, reason: LEVEL_REASON }
      : { level, variant: level, reason: null },
  ),
  reason: null,
};

type Props = {
  effort: string;
  model?: string;
  isolation?: Isolation;
  agent?: AgentKind;
};

function setup(initial: Props) {
  const client = new QueryClient();
  const ui = ({
    effort,
    model = "m1",
    isolation = "host",
    agent = "opencode",
  }: Props) => (
    <QueryClientProvider client={client}>
      <EffortPick
        agent={agent}
        model={model}
        isolation={isolation}
        effort={effort}
        onEffort={() => undefined}
      />
    </QueryClientProvider>
  );
  const view = render(ui(initial));
  return { rerender: (p: Props) => view.rerender(ui(p)) };
}

const picker = () => screen.getByRole("combobox", { name: "Reasoning effort" });

beforeEach(() => {
  listMock.mockReset();
  unmockedCommands.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  expect(unmockedCommands).toEqual([]);
});

describe("the composer's effort pick", () => {
  it.each([
    ["host", "worktree"],
    ["container", "container"],
  ] as const)(
    "asks with what the run passes, on the %s",
    async (isolation, sent) => {
      listMock.mockResolvedValue({ perModel: false, levels: [], reason: null });
      setup({ effort: "", isolation });
      await waitFor(() => expect(listMock).toHaveBeenCalledTimes(1));
      expect(listMock).toHaveBeenCalledWith({
        kind: "opencode",
        binPath: null,
        model: "m1",
        isolation: sent,
      });
      expect(picker()).not.toHaveAttribute("aria-describedby");
    },
  );

  it("keeps a stored level the model lacks, and its line says it isn't sent", async () => {
    listMock.mockResolvedValue(withoutMax);
    setup({ effort: "xhigh" });
    const line = await screen.findByText(
      `Max: ${LEVEL_REASON} ${EFFORT_DEFAULT_USED}`,
    );
    expect(picker()).toHaveTextContent("Max (unavailable)");
    expect(picker()).toHaveAttribute("aria-describedby", line.closest("p")?.id);
  });

  it("leaves the picker as it is while a call never settles", async () => {
    listMock.mockReturnValue(new Promise(() => undefined));
    setup({ effort: "high" });
    await waitFor(() => expect(listMock).toHaveBeenCalled());
    expect(picker()).not.toHaveAttribute("aria-disabled");
    expect(picker()).not.toHaveAttribute("aria-describedby");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("is held after a rejection, whose summary is the line", async () => {
    listMock.mockRejectedValue({ kind: "command", message: NOT_FOUND });
    setup({ effort: "high" });
    const line = await screen.findByText(NOT_FOUND);
    expect(picker()).toHaveAttribute("aria-disabled", "true");
    expect(picker()).toHaveAttribute("aria-describedby", line.closest("p")?.id);
  });

  it("never shows an answer for another model", async () => {
    listMock.mockImplementation(({ model }) =>
      model === "m1"
        ? Promise.resolve(withoutMax)
        : new Promise(() => undefined),
    );
    const { rerender } = setup({ effort: "" });
    const said = `Max: ${LEVEL_REASON}`;
    await screen.findByText(said);
    rerender({ effort: "", model: "m2" });
    expect(screen.queryByText(said)).toBeNull();
    await waitFor(() =>
      expect(listMock).toHaveBeenCalledWith(
        expect.objectContaining({ model: "m2" }),
      ),
    );
    expect(screen.queryByText(said)).toBeNull();
  });

  it("makes one call for three quick model edits, for the last model", async () => {
    listMock.mockResolvedValue(withoutMax);
    const { rerender } = setup({ effort: "" });
    await screen.findByText(`Max: ${LEVEL_REASON}`);
    expect(listMock).toHaveBeenCalledTimes(1);
    // The debounce timers start after the switch, so they run on fake time.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    for (const model of ["a", "ab", "abc"]) {
      rerender({ effort: "", model });
      await act(() => vi.advanceTimersByTimeAsync(100));
    }
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(listMock).toHaveBeenCalledTimes(2);
    expect(listMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: "abc" }),
    );
  });
});
