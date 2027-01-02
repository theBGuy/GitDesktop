// Where the focus goes once a dialog closes and its button has gone: one element that shows,
// whatever of the session is on screen. The real message box, unlike the other tests of
// the screen.
import "./fixtures/agent/composer-mocks";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentScreen } from "@/features/agent/AgentScreen";
import type { Snapshot } from "@/features/agent/contract";
import { AgentDialogsHost } from "@/features/agent/dialogs/AgentDialogsHost";
import type { SidePanelProps } from "@/features/agent/panel/SidePanel";
import { useAgentStore } from "@/features/agent/store";
import { setMaximized, useFront } from "@/features/agent/store/front";
import { isRendered } from "@/lib/focus-lost";
import { composerClient } from "./fixtures/agent/composer-client";
import { flush, resetComposer, show } from "./fixtures/agent/composer-harness";
import { session } from "./fixtures/agent/composer-sessions";
import { callsOf, commitsAre, emit } from "./fixtures/agent/store-harness";
import { NOW, REPO, summary } from "./fixtures/agent/summaries";

const { size } = vi.hoisted(() => ({ size: { width: 1200 } }));
vi.mock("@/lib/use-container-width", () => {
  const ref = () => undefined;
  return { useContainerWidth: () => [ref, size.width] };
});
// A side chat's box stands in the panel, as the real one has it.
vi.mock("@/features/agent/panel/SidePanel", async () => {
  const { Composer } = await import("@/features/agent/composer/Composer");
  return {
    openTerminal: () => undefined,
    SidePanel: ({ tab }: SidePanelProps) =>
      tab === "side" ? (
        <div data-agent-pane="">
          <Composer repoPath={REPO} sessionId="chat" asideOf="s" />
        </div>
      ) : null,
  };
});

// Its first load can take longer than a query waits.
beforeAll(() => import("@/features/agent/dialogs/AgentDialogs"));

beforeEach(async () => {
  Element.prototype.scrollTo ??= () => undefined;
  size.width = 1200;
  useFront.setState({}, true);
  setMaximized(false);
  await resetComposer();
});

/** The screen with this session on it; `isOpen` false = its conversation is still read. */
async function draw(one: Snapshot, { isOpen = true } = {}) {
  render(
    <QueryClientProvider client={composerClient()}>
      <AgentScreen repoPath={REPO} />
      <AgentDialogsHost />
    </QueryClientProvider>,
  );
  const { record, heldElsewhere } = one;
  await act(async () => {
    emit({
      kind: "all",
      summaries: [
        summary("s", {
          kept: record.kept,
          workspace: record.workspace,
          removingSince: record.removingSince,
          heldElsewhere,
        }),
        summary("chat", {
          links: [{ type: "sideOf", sessionId: "s" }],
        }),
      ],
    });
    await flush();
  });
  if (isOpen) await show(one);
  else act(() => useAgentStore.getState().setActive("s"));
  await act(flush);
}

const marked = () =>
  [...document.querySelectorAll("[data-create-pr-return]")].filter(isRendered);
const host = () => document.querySelector("[data-agent-screen]");
const box = () => screen.getByRole("textbox", { name: "Message to the agent" });

describe("the mark for the focus", () => {
  it("marks one rendered element in an open session", async () => {
    await draw(session("s"));
    expect(marked()).toEqual([box()]);
  });

  it("marks the session's box beside a side chat's", async () => {
    await draw(session("s"));
    await act(async () => {
      useAgentStore.setState((s) => ({
        open: { ...s.open, chat: session("chat") },
      }));
      const { openSideBox } = await import("@/features/agent/panel/ask-side");
      openSideBox("s");
      await flush();
    });
    expect(
      document.querySelectorAll("[data-agent-composer-input]"),
    ).toHaveLength(2);
    expect(marked()).toEqual([box()]);
  });

  it.each<[string, Parameters<typeof session>[1]]>([
    ["is kept", { record: { kept: true } }],
    ["is in another window", { heldElsewhere: true }],
    [
      "has a folder that is only partly there",
      { record: { removingSince: NOW, removingBy: "keep" } },
    ],
  ])("marks the screen of a session that %s", async (_, state) => {
    await draw(session("s", state));
    expect(marked()).toEqual([host()]);
  });

  it("marks the screen while the session is still opened", async () => {
    await draw(session("s"), { isOpen: false });
    expect(marked()).toEqual([host()]);
  });

  it.each([
    ["in a narrow window", 700],
    ["maximized", 1200],
  ])(
    "marks the screen while a pane covers the conversation, %s",
    async (_, width) => {
      size.width = width;
      await draw(session("s"));
      expect(marked()).toEqual([box()]);
      const own = box();
      act(() => {
        if (width === 700) useFront.setState({ s: "terminal" });
        else setMaximized(true);
      });
      expect(own.isConnected).toBe(true);
      expect(marked()).toEqual([host()]);
      act(() => {
        useFront.setState({}, true);
        setMaximized(false);
      });
      expect(marked()).toEqual([own]);
    },
  );
});

describe("the focus after a Keep", () => {
  it("is on the screen, since nobody can type in the kept session", async () => {
    const own = session("s");
    commitsAre({});
    await draw(own);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Keep" }));
    await screen.findByRole("dialog", { name: "Keep this session" });
    const press = () =>
      screen
        .getAllByRole("button", { name: "Keep" })
        .find((one) => one.closest("[role=dialog]")) as HTMLElement;
    await waitFor(() => expect(press()).not.toHaveAccessibleDescription());
    await user.click(press());
    await waitFor(() => expect(callsOf("keepSessionAs")).toHaveLength(1));
    await act(async () => {
      const { summaries, open } = useAgentStore.getState();
      const record = { ...own.record, kept: true };
      useAgentStore.setState({
        summaries: { ...summaries, s: { ...summaries.s, kept: true } },
        open: { ...open, s: { ...open.s, record } },
      });
      await callsOf("keepSessionAs")[0].resolve({
        branch: "fix",
        head: "c",
        joined: false,
        warning: null,
      });
      await flush();
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(box()).toHaveAttribute("readonly");
    await waitFor(() => expect(host()).toHaveFocus());
  });
});
