// Draws the session list over the real store and the api that answers when told. A test
// file mocks the modules itself, since `vi.mock` is hoisted per file.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import type { SessionSummary } from "@/features/agent/contract";
import { AgentSidebar } from "@/features/agent/list/AgentSidebar";
import { useAgentStore } from "@/features/agent/store";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { clearStorage } from "./storage";
import { emit, fake, freshFake, settle } from "./store-harness";
import { NOW, REPO } from "./summaries";

// jsdom lays nothing out, so it has none.
Element.prototype.scrollIntoView ??= () => undefined;

/** An empty page of the shop repository, at `NOW`. */
export async function resetList() {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  clearStorage();
  // One left open by the last test, and its close.
  useConfirm.setState((s) => ({
    request: null,
    closesCompleted: s.closesCompleted + 1,
  }));
  useUiStore.setState({
    repoPath: REPO,
    repoName: "shop",
    repoTab: "agent",
    view: "repo",
  });
  useUiStore.getState().setListFilter(REPO, "sessionsSearch", "");
  emit({ kind: "all", summaries: [] });
  useAgentStore.getState().setActive(null);
  // One open runs at a time, so one left unanswered would hold up the next test's.
  for (const channel of fake.channels) await channel.open();
  Object.assign(fake, freshFake());
  fake.answers = { watch: undefined };
}

export const show = (summaries: SessionSummary[]) =>
  act(async () => {
    emit({ kind: "all", summaries });
    await settle();
  });

export const upsert = (summary: SessionSummary) =>
  act(async () => {
    emit({ kind: "upserted", summary });
    await settle();
  });

export const drop = (id: string) =>
  act(async () => {
    emit({ kind: "removed", id });
    await settle();
  });

/** The list of the repository on screen, as the app draws it. */
function OpenRepo() {
  const repoPath = useUiStore((s) => s.repoPath);
  return repoPath === null ? null : <AgentSidebar repoPath={repoPath} />;
}

/** Another repository comes on screen, as a landing puts it there. */
export const goTo = (repoPath: string) =>
  act(async () => {
    useUiStore.setState((s) => ({ repoPath, repoVisit: s.repoVisit + 1 }));
    await settle();
  });

export function draw({
  strict = false,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
} = {}) {
  const list = (
    <QueryClientProvider client={client}>
      <OpenRepo />
      <ConfirmDialogHost />
    </QueryClientProvider>
  );
  return render(strict ? <StrictMode>{list}</StrictMode> : list);
}

/** The list with these sessions in it. */
export async function drawList(summaries: SessionSummary[]) {
  const user = userEvent.setup();
  const view = draw();
  await show(summaries);
  return { ...view, user };
}

const list = () => screen.getByRole("group", { name: "Sessions" });

export function row(id: string): HTMLElement {
  const found = list().querySelector<HTMLElement>(`[data-row="${id}"]`);
  if (!found) throw new Error(`no row ${id}`);
  return found;
}

/** What the list shows, in order: "Needs you 2", then the ids under it. */
export const drawn = () =>
  [...list().querySelectorAll<HTMLElement>("h3, [data-row]")].map(
    (one) => one.dataset.row ?? one.textContent,
  );

export const rowIds = () =>
  [...list().querySelectorAll<HTMLElement>("[data-row]")].map(
    (one) => one.dataset.row ?? "",
  );

export const heading = (name: RegExp) =>
  within(list()).getByRole("button", { name, expanded: undefined });

export const focusedRow = () =>
  (document.activeElement as HTMLElement | null)?.dataset.row;

export const searchField = () =>
  screen.getByRole("textbox", { name: "Search sessions" });
