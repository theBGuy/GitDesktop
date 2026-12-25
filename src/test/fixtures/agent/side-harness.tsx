// The whole Agent screen with a session and its side chats, over the real store. A test
// file mocks the panel's other panes and the width itself, since `vi.mock` is hoisted.
import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { AgentScreen } from "@/features/agent/AgentScreen";
import type { SessionSummary, Snapshot } from "@/features/agent/contract";
import { endSideAsk } from "@/features/agent/panel/ask-side";
import { useAgentStore } from "@/features/agent/store";
import { setMaximized, useFront } from "@/features/agent/store/front";
import { useSideChats } from "@/features/agent/store/side";
import { resetFindStoreForTests } from "@/features/find/find-store";
import { composerClient } from "./composer-client";
import { flush, resetComposer } from "./composer-harness";
import { session, turn } from "./composer-sessions";
import { channelOf, emit } from "./store-harness";
import { NO_WORKSPACE, REPO, summary } from "./summaries";

Element.prototype.scrollTo ??= () => undefined;
Element.prototype.scrollBy ??= () => undefined;
// jsdom lays nothing out.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;

export async function resetSide() {
  await resetComposer();
  resetFindStoreForTests();
  endSideAsk();
  useSideChats.setState({ picked: {}, wanted: null, asking: {} });
}

export const said = (text: string) =>
  ({ type: "text", id: `text-${text}`, text, final: true }) as const;

/** A side chat's row. */
export const chatRow = (
  id: string,
  parentId: string,
  change: Partial<SessionSummary> = {},
) =>
  summary(id, {
    title: `Chat ${id}`,
    access: "plan",
    workspace: NO_WORKSPACE,
    changes: undefined,
    last: { outcome: "done", endedAt: 2000, access: "plan" },
    links: [{ type: "sideOf", sessionId: parentId }],
    ...change,
  });

/** What its channel answers. */
export const chat = (id: string, change: Parameters<typeof session>[1] = {}) =>
  session(id, {
    turns: [
      turn(`${id}-t1`, { access: "plan", items: [said(`Answer of ${id}`)] }),
    ],
    ...change,
    record: { access: "plan", workspace: NO_WORKSPACE, ...change.record },
  });

/** Everything the backend can answer an open with, by the session. */
const shelf = new Map<string, Snapshot>();
export const shelve = (...all: Snapshot[]) => {
  for (const one of all) shelf.set(one.record.id, one);
};

/** Answers every open that waits. */
export const openAll = () =>
  act(async () => {
    for (let i = 0; i < 4; i++) {
      await flush();
      for (const id of [
        useAgentStore.getState().activeId,
        useAgentStore.getState().sideId,
      ]) {
        const snapshot = id === null ? undefined : shelf.get(id);
        if (id === null || !snapshot || useAgentStore.getState().open[id])
          continue;
        try {
          await channelOf(id).open(snapshot);
        } catch {
          // Not asked for yet.
        }
      }
    }
    await flush();
  });

export async function drawSide(
  rows: SessionSummary[],
  snapshots: Snapshot[],
  { active = rows[0].id }: { active?: string } = {},
) {
  shelf.clear();
  useFront.setState({}, true);
  setMaximized(false);
  shelve(...snapshots);
  const user = userEvent.setup();
  const view = render(
    <QueryClientProvider client={composerClient()}>
      <AgentScreen repoPath={REPO} />
      <ConfirmDialogHost />
    </QueryClientProvider>,
  );
  await act(async () => {
    emit({ kind: "all", summaries: rows });
    useAgentStore.getState().setActive(active);
    await flush();
  });
  await openAll();
  return { ...view, user };
}

export const reports = (...rows: SessionSummary[]) =>
  act(async () => {
    for (const one of rows) emit({ kind: "upserted", summary: one });
    await flush();
  });

export const pane = () => {
  const found = document.querySelector<HTMLElement>("[data-agent-pane]");
  if (!found) throw new Error("no side chat pane");
  return found;
};
export const isPaneShown = () =>
  document.querySelector("[data-agent-pane]") !== null;
/** The box of the session's own half. */
export const mainBox = () =>
  screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "Message to the agent",
  });
export const newBox = () =>
  screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Ask a question" });
export const chatBox = () =>
  screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "Ask another question",
  });
