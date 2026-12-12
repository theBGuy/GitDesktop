// Squash dialog: every user close asks before dropping a changed commit
// message (generated text included), the message is read-only while the
// rewrite runs, and a close asked then says the squash carries on.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { SquashDialog } from "@/features/history/RewriteDialogs";
import { createAiClient } from "@/lib/ai/client";
import {
  gitBranchDiff,
  gitOpState,
  gitRecentCommits,
  gitRewriteCommits,
  readRepoInstructions,
} from "@/lib/git/api";
import type { RepoOpState, StagedDiff } from "@/lib/git/types";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { type Feed, feedingClient } from "./ai-feed-client";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(async () => structuredClone(DEFAULT_SETTINGS)),
}));
vi.mock("@/lib/ai/ignore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/ignore")>()),
  aiExcludePatterns: vi.fn(async () => []),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitBranchDiff: vi.fn(),
  gitRecentCommits: vi.fn(),
  readRepoInstructions: vi.fn(),
  gitRewriteCommits: vi.fn(),
  gitOpState: vi.fn(),
}));
vi.mock("@/lib/ai/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/client")>()),
  createAiClient: vi.fn(),
}));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    dismiss: vi.fn(),
  }),
}));

const RUNNING =
  "The squash is already running and will carry on. If it fails, this message won't come back.";
const DRAFT_BODY = "What you've entered here will be lost.";
const realAsk = useConfirm.getState().ask;

const diffOf = (text: string): StagedDiff => ({
  text,
  truncated: false,
  files: [],
  excludedFiles: 0,
  unreadableFiles: 0,
});

let signals: AbortSignal[] = [];
let feeds: Feed[] = [];
const feedClient = feedingClient(
  (signal) => signals.push(signal),
  (feed) => feeds.push(feed),
);

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Unmounts the dialog on any close, as HistoryPanel does. */
function SquashHost({ onDone }: { onDone: () => void }) {
  const [open, setOpen] = useState(true);
  if (!open) return null;
  return (
    <SquashDialog
      repoPath="/repo"
      base={"f".repeat(40)}
      steps={[{ hashes: ["a".repeat(40), "b".repeat(40)] }]}
      count={2}
      defaultMessage="First"
      open
      onOpenChange={setOpen}
      onDone={onDone}
    />
  );
}

/** Keeps the dialog mounted closed, so only `onDiscard` can stop a stream. */
function KeptHost() {
  const [open, setOpen] = useState(true);
  return (
    <SquashDialog
      repoPath="/repo"
      base={"f".repeat(40)}
      steps={[{ hashes: ["a".repeat(40), "b".repeat(40)] }]}
      count={2}
      defaultMessage="First"
      open={open}
      onOpenChange={setOpen}
      onDone={vi.fn()}
    />
  );
}

function mount(kept = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const onDone = vi.fn();
  render(
    <QueryClientProvider client={client}>
      {kept ? <KeptHost /> : <SquashHost onDone={onDone} />}
      <ConfirmDialogHost />
    </QueryClientProvider>,
  );
  return { user: userEvent.setup(), onDone };
}

beforeEach(() => {
  vi.clearAllMocks();
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  useUiStore.setState({ repoPath: "/repo" });
  signals = [];
  feeds = [];
  vi.mocked(gitBranchDiff).mockResolvedValue(diffOf("diff --git a/x b/x\n"));
  vi.mocked(gitRecentCommits).mockResolvedValue([]);
  vi.mocked(readRepoInstructions).mockResolvedValue(null);
  vi.mocked(createAiClient).mockResolvedValue(feedClient);
});

const box = () =>
  screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Commit message" });
const squashDialog = () => screen.queryByRole("dialog", { name: /^Squash/ });
const prompts = () => screen.queryAllByRole("dialog", { name: /^Discard/ });
const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));

/** A key meant for the prompt reaches it only once it holds focus. */
async function promptTakesFocus() {
  const prompt = await screen.findByRole("dialog", {
    name: "Discard this draft?",
  });
  await waitFor(() =>
    expect(prompt).toContainElement(document.activeElement as HTMLElement),
  );
  return prompt;
}

async function typeMessage(
  user: ReturnType<typeof userEvent.setup>,
  text: string,
) {
  await screen.findByRole("dialog", { name: /^Squash/ });
  await user.clear(box());
  await user.type(box(), text);
}

async function escapeFromBox(user: ReturnType<typeof userEvent.setup>) {
  await user.click(box());
  await user.keyboard("{Escape}");
}

/** Escape closes at once: no prompt, dialog gone. */
async function expectClosedWithoutPrompt() {
  await waitFor(() => expect(squashDialog()).toBeNull());
  await flush();
  expect(prompts()).toHaveLength(0);
}

async function startSquash(user: ReturnType<typeof userEvent.setup>) {
  const run = deferred<void>();
  vi.mocked(gitRewriteCommits).mockReturnValue(run.promise);
  await user.click(screen.getByRole("button", { name: "Squash commits" }));
  await waitFor(() => expect(gitRewriteCommits).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(box()).toHaveAttribute("readonly"));
  return run;
}

describe("Squash dialog discard guard", () => {
  it("a: Escape over a typed message asks; Keep editing keeps it; Discard closes", async () => {
    const { user } = mount();
    await typeMessage(user, "Second");
    await escapeFromBox(user);
    const prompt = await promptTakesFocus();
    expect(prompt).toHaveTextContent(DRAFT_BODY);
    await user.click(
      within(prompt).getByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() => expect(prompts()).toHaveLength(0));
    expect(box()).toHaveValue("Second");
    await escapeFromBox(user);
    const again = await promptTakesFocus();
    await user.click(
      within(again).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(squashDialog()).toBeNull());
  });

  it("b: Cancel over a typed message asks", async () => {
    const { user } = mount();
    await typeMessage(user, "Second");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await promptTakesFocus();
    // The modal prompt hides the dialog behind it from the accessibility tree.
    expect(
      screen.getByRole("dialog", { name: /^Squash/, hidden: true }),
    ).toBeInTheDocument();
  });

  it("c: the untouched seed, and a message typed back to it, close with no prompt", async () => {
    const first = mount();
    await screen.findByRole("dialog", { name: /^Squash/ });
    await escapeFromBox(first.user);
    await expectClosedWithoutPrompt();
    cleanup();

    const second = mount();
    await typeMessage(second.user, "Firstx");
    await second.user.type(box(), "{Backspace}");
    expect(box()).toHaveValue("First");
    await escapeFromBox(second.user);
    await expectClosedWithoutPrompt();
  });

  it("d: generated text counts", async () => {
    const { user } = mount();
    await user.click(await screen.findByRole("button", { name: /^Generate/ }));
    await waitFor(() => expect(feeds).toHaveLength(1));
    await act(async () => feeds[0].push("Squash the fixups"));
    await act(async () => feeds[0].end());
    await waitFor(() => expect(box()).toHaveValue("Squash the fixups"));
    await escapeFromBox(user);
    await promptTakesFocus();
  });

  it("e: Keep editing lets a stream run on; Discard stops it", async () => {
    const { user } = mount(true);
    await user.click(await screen.findByRole("button", { name: /^Generate/ }));
    await waitFor(() => expect(feeds).toHaveLength(1));
    await act(async () => feeds[0].push("Gen"));
    await waitFor(() => expect(box()).toHaveValue("Gen"));
    await escapeFromBox(user);
    const prompt = await promptTakesFocus();
    await user.click(
      within(prompt).getByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() => expect(prompts()).toHaveLength(0));
    await act(async () => feeds[0].push(" more"));
    await waitFor(() => expect(box()).toHaveValue("Gen more"));
    await escapeFromBox(user);
    const again = await promptTakesFocus();
    await user.click(
      within(again).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(squashDialog()).toBeNull());
    expect(signals[0].aborted).toBe(true);
  });

  it("f: during the run the message is read-only and a close says the squash carries on", async () => {
    const { user } = mount();
    await typeMessage(user, "Second");
    const run = await startSquash(user);
    await user.type(box(), "X");
    expect(box()).toHaveValue("Second");
    await escapeFromBox(user);
    const prompt = await promptTakesFocus();
    expect(prompt).toHaveTextContent(RUNNING);
    await user.click(
      within(prompt).getByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() => expect(prompts()).toHaveLength(0));
    expect(box()).toHaveValue("Second");
    await act(async () => run.resolve());
    await waitFor(() => expect(squashDialog()).toBeNull());
    expect(toast.success).toHaveBeenCalledWith("Squashed 2 commits into one");
  });

  it("f: Discard during the run closes the dialog and the squash still finishes", async () => {
    const { user, onDone } = mount();
    await typeMessage(user, "Second");
    const run = await startSquash(user);
    await escapeFromBox(user);
    const prompt = await promptTakesFocus();
    expect(prompt).toHaveTextContent(RUNNING);
    await user.click(
      within(prompt).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(squashDialog()).toBeNull());
    await act(async () => run.resolve());
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Squashed 2 commits into one"),
    );
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("g: the run over the untouched seed closes with no prompt", async () => {
    const { user } = mount();
    await screen.findByRole("dialog", { name: /^Squash/ });
    await startSquash(user);
    await escapeFromBox(user);
    await expectClosedWithoutPrompt();
  });

  it("h: once the rewrite failed, the op-state read asks with the draft body", async () => {
    const { user } = mount();
    await typeMessage(user, "Second");
    const opState = deferred<RepoOpState>();
    vi.mocked(gitOpState).mockReturnValue(opState.promise);
    const run = await startSquash(user);
    await act(async () => run.reject(new Error("conflict")));
    await waitFor(() => expect(gitOpState).toHaveBeenCalledTimes(1));
    await escapeFromBox(user);
    const prompt = await promptTakesFocus();
    expect(prompt).toHaveTextContent(DRAFT_BODY);
    expect(prompt).not.toHaveTextContent(RUNNING);
    await user.click(
      within(prompt).getByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() => expect(prompts()).toHaveLength(0));
    await act(async () =>
      opState.resolve({ rebasing: false } as unknown as RepoOpState),
    );
    await waitFor(() => expect(box()).not.toHaveAttribute("readonly"));
    expect(squashDialog()).not.toBeNull();
    await user.type(box(), "!");
    expect(box()).toHaveValue("Second!");
  });
});
