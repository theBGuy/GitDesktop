// The views keep their Edit and Delete dialogs mounted across a switch, so a
// press while one animates out would act on the next item: a Save would carry
// one item's text onto it, a Delete would remove it. The remote
// pull request's case is in pr-detail-short-window.test.tsx.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { LocalIssueView } from "@/features/issues/LocalIssueView";
import { RemoteIssueView } from "@/features/issues/RemoteIssueView";
import { LocalPrView } from "@/features/pulls/LocalPrView";
import {
  loadBranchRules,
  loadSharedBranchRules,
} from "@/lib/branch-rules/store";
import { EMPTY_BRANCH_RULES } from "@/lib/branch-rules/types";
import { forgeIssueDelete, forgeIssueView, forgeStatus } from "@/lib/git/api";
import { issueDetailsOptions } from "@/lib/git/queries";
import type { ForgeStatus, IssueDetails } from "@/lib/git/types";
import {
  deleteLocalIssue,
  type LocalIssue,
  listLocalIssues,
} from "@/lib/issues/local";
import { getJiraLink } from "@/lib/jira/store";
import { type LocalPr, listLocalPrs } from "@/lib/pulls/local";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { holdExitAnimations } from "./hold-exit-animations";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
// Every other read is never answered: these cases need the item alone.
vi.mock("@/lib/git/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/git/api")>();
  const never = () => vi.fn(() => new Promise(() => undefined));
  return {
    ...Object.fromEntries(
      Object.entries(real).map(([name, value]) => [
        name,
        typeof value === "function" ? never() : value,
      ]),
    ),
  };
});
vi.mock("@/lib/issues/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/issues/local")>()),
  listLocalIssues: vi.fn(),
  updateLocalIssue: vi.fn(async () => undefined),
  deleteLocalIssue: vi.fn(),
}));
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  listLocalPrs: vi.fn(),
  updateLocalPr: vi.fn(async () => undefined),
}));
vi.mock("@/lib/jira/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/store")>()),
  getJiraLink: vi.fn(),
}));
vi.mock("@/features/sessions/persistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/sessions/persistence")>()),
  loadPersistedSessions: vi.fn(async () => []),
}));
vi.mock("@/lib/branch-rules/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/branch-rules/store")>()),
  loadBranchRules: vi.fn(),
  loadSharedBranchRules: vi.fn(),
}));

Element.prototype.scrollIntoView ??= () => undefined;

const REPO = "C:/repo";
const CREATED = "2026-01-01T00:00:00Z";
const GITHUB = {
  provider: "github",
  installed: true,
  authenticated: true,
  repo: "owner/repo",
  host: "github.com",
  login: "me",
  capabilities: {},
  implemented: new Proxy({}, { get: () => true }),
} as unknown as ForgeStatus;

const remoteIssue = (number: number): IssueDetails => ({
  id: `I_${number}`,
  number,
  title: `Record ${number}`,
  body: "",
  author: "me",
  authorAvatarUrl: "",
  state: "OPEN",
  createdAt: CREATED,
  url: `https://github.com/owner/repo/issues/${number}`,
  assignees: [],
  milestone: null,
  issueType: null,
  isPinned: false,
  locked: false,
  lockUnknown: false,
  activeLockReason: null,
  confidential: false,
  dueDate: null,
  comments: [],
  labels: [],
});
const localIssue = (id: string): LocalIssue => ({
  id,
  title: `Record ${id}`,
  body: "",
  status: "open",
  labels: [],
  comments: [],
  createdAt: CREATED,
});
const localPr = (id: string): LocalPr => ({
  id,
  title: `Record ${id}`,
  body: "",
  base: "main",
  head: `feature-${id}`,
  status: "open",
  approved: false,
  labels: [],
  comments: [],
  createdAt: CREATED,
});

beforeEach(() => {
  // A delete stays in flight unless a case settles it.
  vi.mocked(forgeIssueDelete)
    .mockReset()
    .mockImplementation(() => new Promise(() => undefined));
  vi.mocked(deleteLocalIssue)
    .mockReset()
    .mockImplementation(() => new Promise(() => undefined));
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue(GITHUB);
  vi.mocked(forgeIssueView).mockImplementation(async (_repo, number) =>
    remoteIssue(number),
  );
  vi.mocked(listLocalIssues).mockResolvedValue([
    localIssue("7"),
    localIssue("8"),
  ]);
  vi.mocked(listLocalPrs).mockResolvedValue([localPr("7"), localPr("8")]);
  vi.mocked(getJiraLink).mockResolvedValue(null);
  vi.mocked(loadBranchRules).mockResolvedValue(EMPTY_BRANCH_RULES);
  vi.mocked(loadSharedBranchRules).mockResolvedValue(EMPTY_BRANCH_RULES);
});

interface EditVars {
  number?: number;
  id?: string;
  title?: string;
  mutate?: (cur: { title: string }) => { title: string };
}

/** Every edit asked for so far: the item it addresses and the title it sends. */
const edits = (c: QueryClient) =>
  c
    .getMutationCache()
    .getAll()
    .map((m) => m.state.variables as EditVars)
    .map((v) => ({
      item: String(v.number ?? v.id),
      title: v.title ?? v.mutate?.({ title: "" }).title,
    }));

describe.each([
  [
    "a remote issue",
    "issue",
    (n: string) => <RemoteIssueView repoPath={REPO} number={Number(n)} />,
    { kind: "remote" },
  ],
  [
    "a local issue",
    "issue",
    (n: string) => <LocalIssueView repoPath={REPO} id={n} />,
    { kind: "local" },
  ],
  [
    "a local pull request",
    "pull request",
    (n: string) => <LocalPrView repoPath={REPO} id={n} />,
    { kind: "local" },
  ],
] as const)("the Edit dialog of %s", (_name, noun, view, { kind }) => {
  async function open() {
    const user = userEvent.setup();
    const c = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    onTestFinished(() => c.clear());
    // Read already, so the switch paints it at once: with no answer yet, the
    // remote view's loading frame takes the dialog away.
    c.setQueryData(
      issueDetailsOptions(REPO, 8, "origin").queryKey,
      remoteIssue(8),
    );
    const ui = (n: string): ReactNode => (
      <QueryClientProvider client={c}>{view(n)}</QueryClientProvider>
    );
    const select = (id: string) =>
      useUiStore.setState({
        repoPath: REPO,
        selectedIssue: { kind, id },
        selectedPr: { kind, id },
      });
    act(() => select("7"));
    const { rerender } = render(ui("7"));
    await screen.findByRole("heading", { name: /Record 7/ });
    const show = (id: string) =>
      act(async () => {
        select(id);
        rerender(ui(id));
      });
    const openEdit = async () => {
      await user.click(await screen.findByRole("button", { name: "Edit" }));
      const title = await screen.findByRole("textbox", { name: /Title/ });
      await user.type(title, " edited");
      return title.closest("form") as HTMLFormElement;
    };
    return { user, c, show, openEdit };
  }

  // Control: drop the shared hook's owner check; red: an edit of 8 carrying 7's
  // title.
  it("saves nothing onto the next item when Save is pressed while it animates out", async () => {
    const error = vi.spyOn(toast, "error");
    onTestFinished(() => error.mockRestore());
    const { c, show, openEdit } = await open();
    const form = await openEdit();
    holdExitAnimations();
    await show("8");
    expect(form.isConnected, "the closing dialog is still up").toBe(true);
    await act(async () => {
      fireEvent.submit(form);
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(edits(c)).toEqual([]);
    expect(error).toHaveBeenCalledWith(
      `Your edit wasn't saved because another ${noun} was opened meanwhile.`,
    );
  }, 30_000);

  it("saves the item it was opened on, before and after a switch", async () => {
    const { user, c, show, openEdit } = await open();
    await openEdit();
    await user.click(screen.getByRole("button", { name: /^Save/ }));
    await waitFor(() =>
      expect(edits(c)).toEqual([{ item: "7", title: "Record 7 edited" }]),
    );
    c.getMutationCache().clear();
    await show("8");
    await screen.findByRole("heading", { name: /Record 8/ });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await openEdit();
    await user.click(screen.getByRole("button", { name: /^Save/ }));
    await waitFor(() =>
      expect(edits(c)).toEqual([{ item: "8", title: "Record 8 edited" }]),
    );
  }, 30_000);
});

type User = ReturnType<typeof userEvent.setup>;

describe.each([
  {
    name: "a remote issue",
    kind: "remote" as const,
    view: (n: string) => <RemoteIssueView repoPath={REPO} number={Number(n)} />,
    openDelete: async (user: User) => {
      await user.click(
        await screen.findByRole("button", { name: "More actions" }),
      );
      await user.click(
        await screen.findByRole("menuitem", { name: /^Delete issue/ }),
      );
    },
    confirm: "Delete issue",
    failNext: () =>
      vi.mocked(forgeIssueDelete).mockRejectedValueOnce(new Error("boom")),
    closesOnFailure: true,
  },
  {
    name: "a local issue",
    kind: "local" as const,
    view: (n: string) => <LocalIssueView repoPath={REPO} id={n} />,
    openDelete: async (user: User) =>
      user.click(await screen.findByRole("button", { name: "Delete" })),
    confirm: "Delete",
    failNext: () =>
      vi.mocked(deleteLocalIssue).mockRejectedValueOnce(new Error("boom")),
    closesOnFailure: false,
  },
])("the Delete dialog of $name", (row) => {
  async function open() {
    const user = userEvent.setup();
    const c = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    onTestFinished(() => c.clear());
    // Read already, so the switch paints it at once, as in the edit cases.
    c.setQueryData(
      issueDetailsOptions(REPO, 8, "origin").queryKey,
      remoteIssue(8),
    );
    const ui = (n: string): ReactNode => (
      <QueryClientProvider client={c}>{row.view(n)}</QueryClientProvider>
    );
    const select = (id: string) =>
      useUiStore.setState({
        repoPath: REPO,
        selectedIssue: { kind: row.kind, id },
      });
    act(() => select("7"));
    const { rerender } = render(ui("7"));
    await screen.findByRole("heading", { name: /Record 7/ });
    const show = (id: string) =>
      act(async () => {
        select(id);
        rerender(ui(id));
      });
    const openDelete = async () => {
      await row.openDelete(user);
      const dialog = await screen.findByRole("dialog");
      return within(dialog).getByRole("button", { name: row.confirm });
    };
    /** The items every delete so far was sent for. */
    const deletes = () =>
      c
        .getMutationCache()
        .getAll()
        .map((m) => String(m.state.variables));
    return { user, show, openDelete, deletes };
  }

  it("deletes nothing when Delete is pressed while it animates out", async () => {
    const { show, openDelete, deletes } = await open();
    const confirm = await openDelete();
    holdExitAnimations();
    await show("8");
    expect(confirm.isConnected, "the closing dialog is still up").toBe(true);
    await act(async () => {
      fireEvent.click(confirm);
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(deletes()).toEqual([]);
  }, 30_000);

  it("deletes the item it was opened on, before and after a switch", async () => {
    const { user, show, openDelete, deletes } = await open();
    await user.click(await openDelete());
    await waitFor(() => expect(deletes()).toEqual(["7"]));
    await show("8");
    await screen.findByRole("heading", { name: /Record 8/ });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await user.click(await openDelete());
    await waitFor(() => expect(deletes()).toEqual(["7", "8"]));
  }, 30_000);

  it("deletes again after a first try failed", async () => {
    row.failNext();
    const { user, openDelete, deletes } = await open();
    const confirm = await openDelete();
    await user.click(confirm);
    await waitFor(() => expect(deletes()).toEqual(["7"]));
    if (row.closesOnFailure) {
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await user.click(await openDelete());
    } else {
      await waitFor(() =>
        expect(confirm).not.toHaveAttribute("aria-disabled", "true"),
      );
      await user.click(confirm);
    }
    await waitFor(() => expect(deletes()).toEqual(["7", "7"]));
  }, 30_000);
});
