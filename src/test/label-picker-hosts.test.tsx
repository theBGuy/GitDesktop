// The label picker in its three hosts: the detail views' LabelsPopover (the
// close-time commit, the Create row held when GitHub denies write access, an
// Activity hide, a pending edit), and the Create issue and Create pull request
// dialogs (toggles, chips and the names a create sends, and which dialog keys
// a press inside the picker never reaches).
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
import { Activity, createElement } from "react";
import { toast } from "sonner";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LabelsPopover } from "@/features/conversations/LabelsPopover";
import {
  LABEL_CREATE_NEEDS_WRITE,
  LABEL_LIST_BOUND,
  LABELS_REMOTE_CHANGED_NOTE,
  labelsNotAddedLine,
  labelsNotRemovedLine,
  unlistedLabelsLine,
  unloadedLabelsLine,
} from "@/features/conversations/label-picker-model";
import { CreateIssueDialog } from "@/features/issues/CreateIssueDialog";
import { CreatePrDialog } from "@/features/pulls/CreatePrDialog";
import {
  forgeCreateLabel,
  forgeEditLabels,
  forgeIssueCreate,
  forgePrsForBranch,
  forgeRepoLabels,
  forgeRepoWriteAccess,
  forgeStatus,
  gitBranchAhead,
  gitBranches,
  gitRemoteBranches,
  gitRemotes,
} from "@/lib/git/api";
import { beginRemoteWrite, repoLabelsOptions } from "@/lib/git/queries";
import type {
  Branch,
  CommitSummary,
  ForgeRepoWriteAccess,
  ForgeStatus,
  RemoteBranch,
  RepoLabel,
} from "@/lib/git/types";
import { SAVING_LAST_CHANGE_REASON } from "@/lib/offline-writes";
import { lensKey } from "@/lib/repo-lens/queries";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { usePrCreateStore } from "@/lib/stores/pr-create";
import { useUiStore } from "@/lib/stores/ui";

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
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
// The create's push api is spied, never imported: only useCreatePr may name it.
const forgePrCreate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/git/api", async (importOriginal) => {
  const pending = () => new Promise(() => undefined);
  return {
    ...(await importOriginal<typeof import("@/lib/git/api")>()),
    forgeStatus: vi.fn(),
    forgeRepoLabels: vi.fn(),
    forgeRepoWriteAccess: vi.fn(),
    forgeCreateLabel: vi.fn(),
    forgeEditLabels: vi.fn(),
    forgeIssueCreate: vi.fn(),
    forgePrCreate,
    gitBranchAhead: vi.fn(),
    gitBranches: vi.fn(),
    gitRemotes: vi.fn(),
    gitRemoteBranches: vi.fn(),
    // Reads the dialogs make that these cases never need answered.
    gitBranchDiff: vi.fn(pending),
    gitStatus: vi.fn(pending),
    gitDefaultBranch: vi.fn(pending),
    gitRemoteUrl: vi.fn(pending),
    forgeMilestones: vi.fn(pending),
    ghIssueTypes: vi.fn(pending),
    ghTokenScopes: vi.fn(pending),
    forgeAssignableUsers: vi.fn(pending),
    gitFetchRemote: vi.fn(async () => undefined),
    gitRemoteDefaultBranch: vi.fn(async () => "main"),
    forgePrsForBranch: vi.fn(async () => []),
    readRepoInstructions: vi.fn(async () => null),
    pathIsDir: vi.fn(async () => true),
  };
});
vi.mock("@/lib/attachments/use-attachment-support", () => ({
  useAttachmentSupport: () => null,
}));
vi.mock("@/lib/attachments/api", () => ({
  attachmentStage: vi.fn(),
  attachmentDiscard: vi.fn(async () => undefined),
}));
vi.mock("@/lib/ai/ignore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/ignore")>()),
  aiExcludePatterns: vi.fn(async () => []),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(() => new Promise(() => undefined)),
}));
vi.mock("@/lib/repo-lens/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-lens/store")>()),
  loadRepoLens: vi.fn(() => new Promise(() => undefined)),
}));
vi.mock("@/lib/jira/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/store")>()),
  getJiraLink: vi.fn(async () => null),
}));
vi.mock("@/lib/review-notes/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/review-notes/store")>()),
  getReviewNote: vi.fn(async () => null),
  deleteReviewNote: vi.fn(async () => undefined),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (repo: string) => repo,
}));
vi.mock("@/lib/automations/runner", () => ({ triggerAutomations: vi.fn() }));
vi.mock("@/lib/stores/pr-create-handoff", () => ({
  armPrCreateHandOff: vi.fn(),
}));
// Both drafters settle at once: a chord press counts only as a call here.
// `generating` never turns true, so no test here sees a run still streaming.
const issueDraft = vi.hoisted(() => ({ generate: vi.fn(), cancel: vi.fn() }));
vi.mock("@/features/issues/useGenerateIssueDraft", () => ({
  useGenerateIssueDraft: () => ({ ...issueDraft, generating: false }),
}));
const prDraft = vi.hoisted(() => ({
  generate: vi.fn(),
  generateFromDiff: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock("@/features/pulls/useGeneratePrDescription", () => ({
  useGeneratePrDescription: () => ({
    ...prDraft,
    generating: false,
    pickingLabels: false,
  }),
}));

const REPO = "C:/repo";
const LENS = "origin" as const;
const LABELS_KEY = repoLabelsOptions(REPO, LENS).queryKey;
const WRITE_ACCESS_KEY = ["repo", REPO, "write-access", LENS] as const;

const lbl = (name: string): RepoLabel => ({
  id: `id-${name}`,
  name,
  color: "0e8a16",
});

type User = ReturnType<typeof userEvent.setup>;

// The modifier flags of user-event's own Control chord, so the platform
// modifier is never spelled here.
const mod: KeyboardEventInit = {};
beforeAll(async () => {
  let chord: KeyboardEvent | undefined;
  const record = (e: KeyboardEvent) => {
    if (e.key === "k") chord = e;
  };
  window.addEventListener("keydown", record);
  await userEvent.setup().keyboard("{Control>}k{/Control}");
  window.removeEventListener("keydown", record);
  if (chord === undefined) throw new Error("no chord recorded");
  for (const flag of Object.getOwnPropertyNames(KeyboardEvent.prototype))
    if (flag.endsWith("Key"))
      Object.assign(mod, { [flag]: chord[flag as keyof KeyboardEvent] });
});

/** The default chords: Generate (mod+g), Expand (mod+shift+e), submit. */
const CHORDS = {
  generate: { key: "g", code: "KeyG" },
  expand: { key: "E", code: "KeyE", shiftKey: true },
  submit: { key: "Enter", code: "Enter" },
} satisfies Record<string, KeyboardEventInit>;
const press = (target: Element, chord: keyof typeof CHORDS) =>
  fireEvent.keyDown(target, { ...mod, ...CHORDS[chord] });

async function openPicker(user: User, trigger: string) {
  await user.click(
    screen.getByRole("combobox", { name: trigger, hidden: true }),
  );
  const popup = await screen.findByRole("dialog", { name: "Labels" });
  await waitFor(() =>
    expect(popup.contains(document.activeElement)).toBe(true),
  );
  return popup;
}

const search = (popup: HTMLElement) =>
  within(popup).getByRole("combobox", { name: "Search labels" });

const createRow = (popup: HTMLElement, name: string) =>
  within(popup).getByRole("option", { name: `Create label "${name}"` });

/** Types `name`, picks its Create row and waits for the form's Name field. */
async function openForm(user: User, popup: HTMLElement, name: string) {
  await user.type(search(popup), name);
  await user.click(createRow(popup, name));
  return within(popup).findByLabelText("Name");
}

/** Creates `name` through the form and waits for the list to come back. */
async function createLabel(user: User, popup: HTMLElement, name: string) {
  await openForm(user, popup, name);
  await user.click(within(popup).getByRole("button", { name: "Create label" }));
  await waitFor(() => expect(search(popup)).toHaveFocus());
}

/** Delivers a labels answer through the shared entry the picker and the host
 *  read, and waits out react-query's notify batch (a zero timeout). */
async function answerLabels(client: QueryClient, labels: RepoLabel[]) {
  await act(async () => {
    client.setQueryData(LABELS_KEY, labels);
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function closePicker(user: User) {
  await user.keyboard("{Escape}");
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Labels" })).toBeNull(),
  );
}

beforeEach(() => {
  for (const fn of [
    forgeStatus,
    forgeRepoLabels,
    forgeRepoWriteAccess,
    forgeCreateLabel,
    forgeEditLabels,
    forgeIssueCreate,
    forgePrCreate,
    gitBranchAhead,
    gitBranches,
    gitRemotes,
    gitRemoteBranches,
    issueDraft.generate,
    prDraft.generate,
  ])
    vi.mocked(fn).mockReset();
  vi.mocked(toast.info).mockReset();
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  useUiStore.setState({ repoPath: REPO });
  // A create in one case leaves its lane behind; every case starts with none.
  usePrCreateStore.setState({ byRepo: {} });
});

describe("detail labels popover", () => {
  function setup({
    provider = "github",
    canPush,
    applied = [],
    mode = "visible",
    authenticated = true,
    disabledReason,
    statusAnswered = true,
  }: {
    provider?: "github" | "gitlab";
    /** False leaves the forge status with no data (the "unknown" rule). */
    statusAnswered?: boolean;
    /** Absent leaves the write-access probe unanswered. */
    canPush?: boolean;
    applied?: RepoLabel[];
    mode?: "visible" | "hidden";
    authenticated?: boolean;
    disabledReason?: string;
  } = {}) {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // GitLab's labels carry no node id.
    const labels = [lbl("bug"), lbl("docs")].map((l) =>
      provider === "gitlab" ? { ...l, id: "" } : l,
    );
    client.setQueryData(LABELS_KEY, labels);
    vi.mocked(forgeRepoLabels).mockResolvedValue(labels);
    const status = { provider, authenticated } as ForgeStatus;
    if (statusAnswered) {
      client.setQueryData(["repo", REPO, "forge-status"], status);
      vi.mocked(forgeStatus).mockResolvedValue(status);
    } else {
      vi.mocked(forgeStatus).mockReturnValue(new Promise(() => undefined));
    }
    vi.mocked(forgeRepoWriteAccess).mockReturnValue(
      new Promise(() => undefined),
    );
    if (canPush !== undefined) {
      // Only the axes the hold reads; the rest of the probe's answer is unread.
      client.setQueryData(WRITE_ACCESS_KEY, {
        canPush,
        canTriage: true,
        role: null,
      } as ForgeRepoWriteAccess);
    }
    vi.mocked(forgeEditLabels).mockResolvedValue(undefined);
    const user = userEvent.setup();
    const tree = (m: "visible" | "hidden") => (
      <QueryClientProvider client={client}>
        {createElement(Activity, {
          mode: m,
          children: (
            <LabelsPopover
              repoPath={REPO}
              enabled
              number={7}
              target="issue"
              labelableId="I_7"
              labels={applied}
              lens={LENS}
              disabledReason={disabledReason}
            />
          ),
        })}
      </QueryClientProvider>
    );
    const view = render(tree(mode));
    return {
      client,
      user,
      setMode: (m: typeof mode) => view.rerender(tree(m)),
    };
  }

  const open = (user: User) => openPicker(user, "Edit labels");

  describe("the Create row's write-access hold", () => {
    it("GitHub with write access denied shows the row held with its reason", async () => {
      const { user } = setup({ canPush: false });
      const popup = await open(user);
      await user.type(search(popup), "needs");
      const row = createRow(popup, "needs");
      expect(row).toHaveAttribute("aria-disabled", "true");
      expect(row).toHaveAccessibleDescription(LABEL_CREATE_NEEDS_WRITE);
      await user.click(row);
      expect(within(popup).queryByLabelText("Name")).toBeNull();
    });

    it("an unanswered probe leaves the row enabled", async () => {
      const { user } = setup();
      const popup = await open(user);
      await user.type(search(popup), "needs");
      // The probe is in flight, not absent.
      expect(forgeRepoWriteAccess).toHaveBeenCalled();
      const row = createRow(popup, "needs");
      expect(row).not.toHaveAttribute("aria-disabled");
      expect(within(popup).queryByText(LABEL_CREATE_NEEDS_WRITE)).toBeNull();
      await user.click(row);
      expect(await within(popup).findByLabelText("Name")).toBeTruthy();
    });

    it("GitHub with write access granted leaves the row enabled", async () => {
      const { user } = setup({ canPush: true });
      const popup = await open(user);
      await user.type(search(popup), "needs");
      expect(createRow(popup, "needs")).not.toHaveAttribute("aria-disabled");
    });

    it("GitLab leaves the row enabled even with write access denied", async () => {
      const { user } = setup({ provider: "gitlab", canPush: false });
      const popup = await open(user);
      await user.type(search(popup), "needs");
      const row = createRow(popup, "needs");
      expect(row).not.toHaveAttribute("aria-disabled");
      expect(within(popup).queryByText(LABEL_CREATE_NEEDS_WRITE)).toBeNull();
    });

    it("opening the picker runs the probe, whose denial holds the row", async () => {
      const { user } = setup();
      vi.mocked(forgeRepoWriteAccess).mockResolvedValue({
        canPush: false,
        canTriage: true,
        role: null,
      } as ForgeRepoWriteAccess);
      expect(forgeRepoWriteAccess).not.toHaveBeenCalled();
      const popup = await open(user);
      await user.type(search(popup), "needs");
      await waitFor(() =>
        expect(createRow(popup, "needs")).toHaveAttribute(
          "aria-disabled",
          "true",
        ),
      );
      expect(forgeRepoWriteAccess).toHaveBeenCalledWith(REPO, LENS);
    });

    it("GitLab runs no probe when the picker opens", async () => {
      const { user } = setup({ provider: "gitlab" });
      const popup = await open(user);
      await user.type(search(popup), "needs");
      expect(createRow(popup, "needs")).not.toHaveAttribute("aria-disabled");
      expect(
        forgeRepoWriteAccess,
        "no write-access probe runs under GitLab's rule",
      ).not.toHaveBeenCalled();
    });

    it("a rejected probe leaves the row enabled", async () => {
      const { user, client } = setup();
      vi.mocked(forgeRepoWriteAccess).mockRejectedValue({
        kind: "gh",
        message: "boom",
      });
      const popup = await open(user);
      await user.type(search(popup), "needs");
      // Settled as a failure, not still pending: a pending probe also leaves
      // the row enabled.
      await waitFor(() =>
        expect(client.getQueryState(WRITE_ACCESS_KEY)?.status).toBe("error"),
      );
      const row = createRow(popup, "needs");
      expect(row).not.toHaveAttribute("aria-disabled");
      await user.click(row);
      expect(await within(popup).findByLabelText("Name")).toBeTruthy();
    });

    it("signed out, a cached denial leaves the row enabled", async () => {
      const { user } = setup({ canPush: false, authenticated: false });
      const popup = await open(user);
      await user.type(search(popup), "needs");
      const row = createRow(popup, "needs");
      expect(row).not.toHaveAttribute("aria-disabled");
      expect(within(popup).queryByText(LABEL_CREATE_NEEDS_WRITE)).toBeNull();
    });
  });

  describe("a held trigger", () => {
    it.each([
      ["ArrowDown", "{ArrowDown}"],
      ["Enter", "{Enter}"],
      ["Space", " "],
    ])("%s on it opens no picker", async (_name, key) => {
      const { user } = setup({ disabledReason: "Signed out." });
      const trigger = screen.getByRole("combobox", { name: "Edit labels" });
      trigger.focus();
      expect(trigger).toHaveFocus();
      await user.keyboard(key);
      await new Promise((r) => setTimeout(r, 50));
      expect(
        screen.queryByRole("dialog", { name: "Labels" }),
        "the held trigger opens no picker",
      ).toBeNull();
    });
  });

  describe("the close-time commit", () => {
    async function createThenClose(
      user: User,
      afterCreate?: () => Promise<void>,
    ) {
      const popup = await open(user);
      await createLabel(user, popup, "needs");
      await afterCreate?.();
      await closePicker(user);
    }

    it("commits a created label's id on GitHub", async () => {
      vi.mocked(forgeCreateLabel).mockResolvedValue(lbl("needs"));
      const { user } = setup({ applied: [lbl("bug")] });
      await createThenClose(user);
      await waitFor(() => expect(forgeEditLabels).toHaveBeenCalledTimes(1));
      expect(vi.mocked(forgeEditLabels).mock.calls[0].slice(1, 8)).toEqual([
        "issue",
        7,
        "I_7",
        ["id-needs"],
        [],
        ["needs"],
        [],
      ]);
    });

    it("a refetch without the label keeps its id", async () => {
      vi.mocked(forgeCreateLabel).mockResolvedValue(lbl("needs"));
      const { user, client } = setup();
      await createThenClose(user, async () => {
        // The forge read lags the create: it answers the old list.
        await client.refetchQueries({ queryKey: LABELS_KEY, exact: true });
        expect(forgeRepoLabels).toHaveBeenCalled();
      });
      await waitFor(() => expect(forgeEditLabels).toHaveBeenCalledTimes(1));
      expect(vi.mocked(forgeEditLabels).mock.calls[0][4]).toEqual(["id-needs"]);
    });

    it("commits a created label's name on GitLab, with no ids", async () => {
      vi.mocked(forgeCreateLabel).mockResolvedValue({
        id: "",
        name: "needs",
        color: "6e7781",
      });
      const { user } = setup({ provider: "gitlab" });
      await createThenClose(user);
      await waitFor(() => expect(forgeEditLabels).toHaveBeenCalledTimes(1));
      const call = vi.mocked(forgeEditLabels).mock.calls[0];
      expect(call[4]).toEqual([]);
      expect(call[6]).toEqual(["needs"]);
    });

    it("commits nothing when the draft equals the applied labels", async () => {
      const { user } = setup({ applied: [lbl("bug")] });
      const popup = await open(user);
      expect(search(popup)).toBeTruthy();
      await closePicker(user);
      expect(forgeEditLabels).not.toHaveBeenCalled();
    });

    /** A refetch answers the labels list without `name`, while the popup shows. */
    async function refetchWithout(client: QueryClient, name: string) {
      await act(async () => {
        client.setQueryData(LABELS_KEY, (prev: RepoLabel[] | undefined) =>
          (prev ?? []).filter((l) => l.name !== name),
        );
        await new Promise((r) => setTimeout(r, 0));
      });
    }

    const sent = () => {
      const call = vi.mocked(forgeEditLabels).mock.calls[0];
      return {
        addIds: call[4],
        removeIds: call[5],
        addNames: call[6],
        removeNames: call[7],
      };
    };

    it("GitHub: a label checked, then dropped by a refetch, goes out with the id its row showed", async () => {
      const { user, client } = setup({ canPush: true });
      const popup = await open(user);
      await user.click(within(popup).getByRole("option", { name: "docs" }));
      await refetchWithout(client, "docs");
      await closePicker(user);
      await waitFor(() => expect(forgeEditLabels).toHaveBeenCalledTimes(1));
      expect(sent()).toEqual({
        addIds: ["id-docs"],
        removeIds: [],
        addNames: ["docs"],
        removeNames: [],
      });
      expect(toast.info).not.toHaveBeenCalled();
    });

    it("GitHub: a departed applied label unchecked under a list at the walk's bound sends the remove id from its row", async () => {
      // Details-embedded labels carry an empty id.
      const { user, client } = setup({
        canPush: true,
        applied: [{ ...lbl("docs"), id: "" }],
      });
      const popup = await open(user);
      await refetchWithout(client, "docs");
      // A list that long may be cut, so the label may still exist past it.
      act(() => {
        client.setQueryData(LABELS_KEY, (prev: RepoLabel[] | undefined) => [
          ...(prev ?? []),
          ...Array.from(
            { length: LABEL_LIST_BOUND - (prev ?? []).length },
            (_, i) => lbl(`filler-${i}`),
          ),
        ]);
      });
      const docs = within(popup).getByRole("option", { name: "docs" });
      expect(docs).not.toHaveAttribute("aria-disabled");
      await user.click(docs);
      await closePicker(user);
      await waitFor(() => expect(forgeEditLabels).toHaveBeenCalledTimes(1));
      expect(sent()).toEqual({
        addIds: [],
        removeIds: ["id-docs"],
        addNames: [],
        removeNames: ["docs"],
      });
    });

    it("GitLab: a label checked, then dropped by a refetch, is reported and not sent", async () => {
      const { user, client } = setup({ provider: "gitlab" });
      const popup = await open(user);
      await user.click(within(popup).getByRole("option", { name: "docs" }));
      await refetchWithout(client, "docs");
      await closePicker(user);
      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(labelsNotAddedLine(["docs"])),
      );
      expect(forgeEditLabels).not.toHaveBeenCalled();
    });

    it("GitLab with no forge status yet: a listed label ticked goes out by name", async () => {
      const { user } = setup({ provider: "gitlab", statusAnswered: false });
      const popup = await open(user);
      await user.click(within(popup).getByRole("option", { name: "docs" }));
      await closePicker(user);
      await waitFor(() => expect(forgeEditLabels).toHaveBeenCalledTimes(1));
      expect(sent().addNames).toEqual(["docs"]);
      expect(sent().addIds).toEqual([]);
    });

    /** A refetch answers the labels list with `from` renamed `to`, id kept. */
    async function refetchRenamed(
      client: QueryClient,
      from: string,
      to: string,
    ) {
      await act(async () => {
        client.setQueryData(LABELS_KEY, (prev: RepoLabel[] | undefined) =>
          (prev ?? []).map((l) => (l.name === from ? { ...l, name: to } : l)),
        );
        await new Promise((r) => setTimeout(r, 0));
      });
    }

    it("GitHub: a label checked, then renamed by a refetch, is reported and its held id not sent", async () => {
      const { user, client } = setup({ canPush: true });
      const popup = await open(user);
      await user.click(within(popup).getByRole("option", { name: "bug" }));
      await user.click(within(popup).getByRole("option", { name: "docs" }));
      await refetchRenamed(client, "docs", "security");
      await closePicker(user);
      await waitFor(() => expect(forgeEditLabels).toHaveBeenCalledTimes(1));
      expect(sent()).toEqual({
        addIds: ["id-bug"],
        removeIds: [],
        addNames: ["bug"],
        removeNames: [],
      });
      expect(toast.info).toHaveBeenCalledWith(labelsNotAddedLine(["docs"]));
    });

    it("GitHub: an applied label renamed under a list at the walk's bound is not removed, and says so", async () => {
      const { user, client } = setup({
        canPush: true,
        applied: [lbl("docs")],
      });
      const popup = await open(user);
      await refetchRenamed(client, "docs", "security");
      act(() => {
        client.setQueryData(LABELS_KEY, (prev: RepoLabel[] | undefined) => [
          ...(prev ?? []),
          ...Array.from(
            { length: LABEL_LIST_BOUND - (prev ?? []).length },
            (_, i) => lbl(`filler-${i}`),
          ),
        ]);
      });
      await user.click(within(popup).getByRole("option", { name: "docs" }));
      await closePicker(user);
      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(labelsNotRemovedLine(["docs"])),
      );
      expect(forgeEditLabels).not.toHaveBeenCalled();
    });

    it("GitHub: an applied label renamed below the walk's bound is not removed, and says so", async () => {
      const { user, client } = setup({ canPush: true, applied: [lbl("docs")] });
      const popup = await open(user);
      await refetchRenamed(client, "docs", "security");
      await user.click(within(popup).getByRole("option", { name: "docs" }));
      await closePicker(user);
      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(labelsNotRemovedLine(["docs"])),
      );
      expect(forgeEditLabels).not.toHaveBeenCalled();
    });

    it("GitHub: an id-less applied label renamed below the bound is not removed under its row's id, and says so", async () => {
      // Details-embedded labels carry an empty id; the row hands over its own.
      const { user, client } = setup({
        canPush: true,
        applied: [{ ...lbl("docs"), id: "" }],
      });
      const popup = await open(user);
      await refetchRenamed(client, "docs", "security");
      await user.click(within(popup).getByRole("option", { name: "docs" }));
      await closePicker(user);
      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(labelsNotRemovedLine(["docs"])),
      );
      expect(forgeEditLabels).not.toHaveBeenCalled();
    });

    it("GitHub: an applied label renamed in case only below the bound is removed by its id", async () => {
      const { user, client } = setup({ canPush: true, applied: [lbl("docs")] });
      const popup = await open(user);
      await refetchRenamed(client, "docs", "Docs");
      await user.click(within(popup).getByRole("option", { name: "docs" }));
      await closePicker(user);
      await waitFor(() => expect(forgeEditLabels).toHaveBeenCalledTimes(1));
      expect(sent()).toEqual({
        addIds: [],
        removeIds: ["id-docs"],
        addNames: [],
        removeNames: ["docs"],
      });
      expect(toast.info).not.toHaveBeenCalled();
    });

    it("GitHub: a deleted applied label unchecked below the bound sends nothing and says nothing", async () => {
      const { user, client } = setup({ canPush: true, applied: [lbl("docs")] });
      const popup = await open(user);
      await refetchWithout(client, "docs");
      await user.click(within(popup).getByRole("option", { name: "docs" }));
      await closePicker(user);
      await act(() => new Promise((r) => setTimeout(r, 0)));
      expect(forgeEditLabels).not.toHaveBeenCalled();
      expect(toast.info).not.toHaveBeenCalled();
    });

    it("GitHub: an applied label whose id the list renamed, beside a new label of its name, is not removed, and says so", async () => {
      const { user, client } = setup({ canPush: true, applied: [lbl("docs")] });
      const popup = await open(user);
      await answerLabels(client, [
        lbl("bug"),
        { ...lbl("security"), id: "id-docs" },
        { ...lbl("docs"), id: "id-new" },
      ]);
      await user.click(within(popup).getByRole("option", { name: "docs" }));
      await closePicker(user);
      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(labelsNotRemovedLine(["docs"])),
      );
      expect(forgeEditLabels).not.toHaveBeenCalled();
    });

    it("GitHub: at the walk's bound, unchecking a label and checking its case-only rename sends nothing", async () => {
      const { user, client } = setup({ canPush: true, applied: [lbl("docs")] });
      const popup = await open(user);
      await refetchRenamed(client, "docs", "Docs");
      act(() => {
        client.setQueryData(LABELS_KEY, (prev: RepoLabel[] | undefined) => [
          ...(prev ?? []),
          ...Array.from(
            { length: LABEL_LIST_BOUND - (prev ?? []).length },
            (_, i) => lbl(`filler-${i}`),
          ),
        ]);
      });
      await user.click(within(popup).getByRole("option", { name: "docs" }));
      // A query change re-takes the rows from the renamed list.
      await user.type(search(popup), "Docs");
      await user.click(within(popup).getByRole("option", { name: "Docs" }));
      await closePicker(user);
      await act(() => new Promise((r) => setTimeout(r, 0)));
      expect(forgeEditLabels).not.toHaveBeenCalled();
      expect(toast.info).not.toHaveBeenCalled();
    });

    it("GitHub: a created label renamed by a real refetch is not added, and says so", async () => {
      const { user, client } = setup({ canPush: true });
      client.setQueryData(LABELS_KEY, [lbl("bug")]);
      vi.mocked(forgeRepoLabels).mockResolvedValue([lbl("bug")]);
      vi.mocked(forgeCreateLabel).mockResolvedValue(lbl("docs"));
      const popup = await open(user);
      await createLabel(user, popup, "docs");
      vi.mocked(forgeRepoLabels).mockResolvedValue([
        lbl("bug"),
        { ...lbl("security"), id: "id-docs" },
      ]);
      await act(() =>
        client.refetchQueries({ queryKey: LABELS_KEY, exact: true }),
      );
      expect(
        client.getQueryData<RepoLabel[]>(LABELS_KEY)?.map((l) => l.name),
        "the read holding the created label's id under another name drops its record",
      ).toEqual(["bug", "security"]);
      await closePicker(user);
      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(labelsNotAddedLine(["docs"])),
      );
      expect(
        vi.mocked(forgeEditLabels).mock.calls.flatMap((c) => c[4]),
      ).not.toContain("id-docs");
    });

    it("GitLab: an applied label renamed by a refetch still goes out by name", async () => {
      const { user, client } = setup({
        provider: "gitlab",
        applied: [{ ...lbl("docs"), id: "" }],
      });
      const popup = await open(user);
      await refetchRenamed(client, "docs", "security");
      await user.click(within(popup).getByRole("option", { name: "docs" }));
      await closePicker(user);
      await waitFor(() => expect(forgeEditLabels).toHaveBeenCalledTimes(1));
      expect(sent()).toEqual({
        addIds: [],
        removeIds: [],
        addNames: [],
        removeNames: ["docs"],
      });
      expect(toast.info).not.toHaveBeenCalled();
    });

    it("a remote write that settled before the picker opened leaves the edit to go out", async () => {
      const { user, client } = setup({ canPush: true });
      act(() => beginRemoteWrite(client, REPO)());
      const popup = await open(user);
      await user.click(within(popup).getByRole("option", { name: "docs" }));
      await closePicker(user);
      await waitFor(() => expect(forgeEditLabels).toHaveBeenCalledTimes(1));
      expect(sent().addIds).toEqual(["id-docs"]);
    });

    it("a remote change while the picker is open sends nothing and says so", async () => {
      const { user, client } = setup({ canPush: true });
      const popup = await open(user);
      await user.click(within(popup).getByRole("option", { name: "docs" }));
      act(() => beginRemoteWrite(client, REPO)());
      await closePicker(user);
      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(LABELS_REMOTE_CHANGED_NOTE),
      );
      expect(forgeEditLabels).not.toHaveBeenCalled();
    });

    it("a picker opened and closed inside one running remote write sends nothing and says so", async () => {
      const { user, client } = setup({ canPush: true });
      let settle: () => void = () => undefined;
      act(() => {
        settle = beginRemoteWrite(client, REPO);
      });
      const popup = await open(user);
      await user.click(within(popup).getByRole("option", { name: "docs" }));
      await closePicker(user);
      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(LABELS_REMOTE_CHANGED_NOTE),
      );
      expect(forgeEditLabels).not.toHaveBeenCalled();
      act(() => settle());
    });

    it("a remote change while the picker is open with nothing ticked says nothing", async () => {
      const { user, client } = setup({ canPush: true });
      await open(user);
      act(() => beginRemoteWrite(client, REPO)());
      await closePicker(user);
      await act(() => new Promise((r) => setTimeout(r, 0)));
      expect(toast.info).not.toHaveBeenCalled();
      expect(forgeEditLabels).not.toHaveBeenCalled();
    });

    it("an Activity hide and show commits nothing and keeps the open draft", async () => {
      const { user, setMode } = setup({ canPush: true });
      const popup = await open(user);
      await user.click(within(popup).getByRole("option", { name: "bug" }));
      setMode("hidden");
      setMode("visible");
      const shown = await screen.findByRole("dialog", { name: "Labels" });
      expect(forgeEditLabels).not.toHaveBeenCalled();
      expect(
        within(shown).getByRole("option", { name: "bug" }),
      ).toHaveAttribute("aria-selected", "true");
      // The kept toggle is what the close that follows sends.
      act(() => search(shown).focus());
      await closePicker(user);
      await waitFor(() => expect(forgeEditLabels).toHaveBeenCalledTimes(1));
      expect(vi.mocked(forgeEditLabels).mock.calls[0][6]).toEqual(["bug"]);
    });

    it("holds the trigger while a label edit is pending", async () => {
      const { user } = setup({ canPush: true });
      vi.mocked(forgeEditLabels).mockReturnValue(new Promise(() => undefined));
      const popup = await open(user);
      await user.click(within(popup).getByRole("option", { name: "bug" }));
      await closePicker(user);
      await waitFor(() => expect(forgeEditLabels).toHaveBeenCalledTimes(1));
      const trigger = screen.getByRole("combobox", { name: "Edit labels" });
      await waitFor(() =>
        expect(trigger).toHaveAttribute("aria-disabled", "true"),
      );
      expect(trigger).toHaveAccessibleDescription(SAVING_LAST_CHANGE_REASON);
      await user.click(trigger);
      expect(screen.queryByRole("dialog", { name: "Labels" })).toBeNull();
    });

    it("a key typed in the same tick as the close that sends the edit opens nothing", async () => {
      setup({ canPush: true });
      // No delay between keys: the second key lands before the mutation cache
      // notifies its subscribers, so only the close's own render can hold it.
      const user = userEvent.setup({ delay: null });
      vi.mocked(forgeEditLabels).mockReturnValue(new Promise(() => undefined));
      const popup = await open(user);
      await user.click(within(popup).getByRole("option", { name: "bug" }));
      act(() => search(popup).focus());
      let release!: () => void;
      const finished = new Promise<void>((r) => {
        release = r;
      });
      const spy = vi
        .spyOn(Element.prototype, "getAnimations")
        .mockReturnValue([{ finished } as unknown as Animation]);
      const trigger = screen.getByRole("combobox", { name: "Edit labels" });
      try {
        await user.keyboard("{Escape}d");
        await waitFor(() => expect(forgeEditLabels).toHaveBeenCalledTimes(1));
        expect(trigger, "the typed key opens nothing").toHaveAttribute(
          "aria-expanded",
          "false",
        );
      } finally {
        spy.mockRestore();
        await act(async () => {
          release();
          await finished;
        });
      }
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "Labels" })).toBeNull(),
      );
      await user.keyboard("{Escape}");
      expect(forgeEditLabels, "no second edit is sent").toHaveBeenCalledTimes(
        1,
      );
    });

    it("a key typed into the closing picker while the edit saves neither reopens nor sends a second edit", async () => {
      const { user } = setup({ canPush: true });
      vi.mocked(forgeEditLabels).mockReturnValue(new Promise(() => undefined));
      const popup = await open(user);
      await user.click(within(popup).getByRole("option", { name: "bug" }));
      act(() => search(popup).focus());
      // Every exit animation is held, so the closing popup stays mounted.
      let release!: () => void;
      const finished = new Promise<void>((r) => {
        release = r;
      });
      const spy = vi
        .spyOn(Element.prototype, "getAnimations")
        .mockReturnValue([{ finished } as unknown as Animation]);
      const trigger = screen.getByRole("combobox", { name: "Edit labels" });
      try {
        await user.keyboard("{Escape}");
        await waitFor(() =>
          expect(trigger).toHaveAttribute("aria-expanded", "false"),
        );
        await waitFor(() => expect(forgeEditLabels).toHaveBeenCalledTimes(1));
        await waitFor(() =>
          expect(trigger).toHaveAttribute("aria-disabled", "true"),
        );
        expect(search(popup), "the fading search keeps focus").toHaveFocus();
        await user.keyboard("d");
        expect(trigger, "the typed key opens nothing").toHaveAttribute(
          "aria-expanded",
          "false",
        );
      } finally {
        spy.mockRestore();
        await act(async () => {
          release();
          await finished;
        });
      }
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "Labels" })).toBeNull(),
      );
      await user.keyboard("{Escape}");
      expect(forgeEditLabels, "no second edit is sent").toHaveBeenCalledTimes(
        1,
      );
    });
  });
});

// The two create dialogs. A picker press is checked against a first press of
// the same chord in the Title field, which must take effect.
type Place = "search" | "name";
const PLACES: Place[] = ["search", "name"];

/** Opens the picker and focuses the place a chord is pressed in. */
async function focusPlace(user: User, place: Place) {
  const popup = await openPicker(user, "Add labels");
  if (place === "search") return search(popup);
  return openForm(user, popup, "needs");
}

/** Types in the picker's search while the labels read is still loading, so no
 *  row can be highlighted, presses Enter there and checks the picker stayed. */
async function enterWhileLabelsLoad(user: User) {
  const popup = await openPicker(user, "Add labels");
  await user.type(search(popup), "bu");
  expect(
    within(popup).queryAllByRole("option"),
    "no row to highlight",
  ).toHaveLength(0);
  await user.keyboard("{Enter}");
  await act(() => new Promise((r) => setTimeout(r, 50)));
  expect(
    screen.getByRole("dialog", { name: "Labels" }),
    "the picker stays open",
  ).toBe(popup);
  expect(search(popup)).toHaveValue("bu");
}

/** Opens the picker's form, then presses Escape twice: the first returns to
 *  the list, the second closes the picker, and neither reaches the dialog
 *  (no close and no discard prompt). */
async function escapeOneLayerAtATime(
  user: User,
  onOpenChange: ReturnType<typeof vi.fn>,
) {
  const popup = await openPicker(user, "Add labels");
  await within(popup).findByRole("option", { name: "bug" });
  const name = await openForm(user, popup, "needs");
  await waitFor(() => expect(name).toHaveFocus());
  await user.keyboard("{Escape}");
  await waitFor(() => expect(search(popup)).toHaveFocus());
  expect(within(popup).queryByLabelText("Name"), "the form left").toBeNull();
  expect(screen.getByRole("dialog", { name: "Labels" })).toBe(popup);
  await closePicker(user);
  await act(() => new Promise((r) => setTimeout(r, 50)));
  expect(onOpenChange, "no close reached the dialog").not.toHaveBeenCalled();
  expect(
    screen.queryByRole("alertdialog", { hidden: true }),
    "no discard prompt",
  ).toBeNull();
}

const expandToggle = () =>
  screen.getByRole("button", {
    name: /^(Expand|Collapse) editor$/,
    hidden: true,
  });

describe("Create issue dialog", () => {
  function mount({
    labelsLoading = false,
    labelsRead,
    seeded,
  }: {
    labelsLoading?: boolean;
    /** The labels read's answer, delivered when the caller resolves it. */
    labelsRead?: Promise<RepoLabel[]>;
    /** Labels the dialog opens with, as a duplicate seeds them. */
    seeded?: string[];
  } = {}) {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(lensKey(REPO), "origin");
    // No forge answer: the dialog's forge-gated reads stay off.
    vi.mocked(forgeStatus).mockReturnValue(new Promise(() => undefined));
    vi.mocked(gitRemotes).mockReturnValue(new Promise(() => undefined));
    if (labelsRead) vi.mocked(forgeRepoLabels).mockReturnValue(labelsRead);
    else if (labelsLoading)
      vi.mocked(forgeRepoLabels).mockReturnValue(new Promise(() => undefined));
    else
      vi.mocked(forgeRepoLabels).mockResolvedValue([lbl("bug"), lbl("docs")]);
    vi.mocked(forgeCreateLabel).mockResolvedValue(lbl("needs"));
    vi.mocked(forgeIssueCreate).mockReturnValue(new Promise(() => undefined));
    issueDraft.generate.mockImplementation(
      async (args: {
        onResult: (d: { title: string; body: string }) => void;
      }) => args.onResult({ title: "Drafted title", body: "Drafted body" }),
    );
    useUiStore.setState({ selectIssueWithAlign: vi.fn() });
    const onOpenChange = vi.fn();
    render(
      <QueryClientProvider client={client}>
        <CreateIssueDialog
          repoPath={REPO}
          lens="origin"
          open
          onOpenChange={onOpenChange}
          host="issues-panel"
          initialDraft={
            seeded ? { title: "Seeded", body: "", labels: seeded } : undefined
          }
        />
      </QueryClientProvider>,
    );
    return { client, onOpenChange, user: userEvent.setup() };
  }

  const sentLabels = () =>
    vi.mocked(forgeIssueCreate).mock.calls[0][3] as string[];
  const status = () =>
    within(dialog())
      .getAllByRole("status", { hidden: true })
      .find((el) => el.tagName === "P" && el.textContent?.includes("loaded"));

  it("a pick the loaded list no longer holds loses its chip, stays unsent and is named", async () => {
    const { user, client } = mount();
    await user.type(titleBox(), "Broken build");
    const popup = await openPicker(user, "Add labels");
    await user.click(await within(popup).findByRole("option", { name: "bug" }));
    await user.click(within(popup).getByRole("option", { name: "docs" }));
    await closePicker(user);
    await answerLabels(client, [lbl("bug")]);
    expect(within(dialog()).getByText("bug")).toBeTruthy();
    expect(within(dialog()).queryByText("docs")).toBeNull();
    expect(
      within(dialog()).getByText(unlistedLabelsLine(["docs"])),
    ).toHaveAttribute("role", "status");
    await user.click(createButton());
    await waitFor(() => expect(forgeIssueCreate).toHaveBeenCalledTimes(1));
    expect(sentLabels()).toEqual(["bug"]);
  });

  it("seeded labels with no labels answer show neutral chips and go out as seeded", async () => {
    const { user } = mount({ labelsLoading: true, seeded: ["bug", "docs"] });
    expect(await within(dialog()).findByText("bug")).toBeTruthy();
    expect(within(dialog()).getByText("docs")).toBeTruthy();
    expect(status(), "no status line without a labels answer").toBeUndefined();
    await user.click(createButton());
    await waitFor(() => expect(forgeIssueCreate).toHaveBeenCalledTimes(1));
    expect(sentLabels()).toEqual(["bug", "docs"]);
  });

  it("seeded labels re-judged when the read answers without one", async () => {
    let answer!: (labels: RepoLabel[]) => void;
    const labelsRead = new Promise<RepoLabel[]>((r) => {
      answer = r;
    });
    const { user } = mount({ labelsRead, seeded: ["bug", "docs"] });
    expect(await within(dialog()).findByText("docs")).toBeTruthy();
    await act(async () => {
      answer([lbl("bug")]);
    });
    await waitFor(() =>
      expect(within(dialog()).queryByText("docs")).toBeNull(),
    );
    expect(within(dialog()).getByText("bug")).toBeTruthy();
    expect(
      within(dialog()).getByText(unlistedLabelsLine(["docs"])),
    ).toBeTruthy();
    await user.click(createButton());
    await waitFor(() => expect(forgeIssueCreate).toHaveBeenCalledTimes(1));
    expect(sentLabels()).toEqual(["bug"]);
  });

  const dialog = () =>
    screen.getByRole("dialog", { name: "Create issue", hidden: true });
  const titleBox = () =>
    within(dialog()).getByRole("textbox", { name: "Title", hidden: true });
  const createButton = () =>
    within(dialog()).getByRole("button", {
      name: /Create issue$/,
      hidden: true,
    });

  it("a toggle and a created label show their chips and go out on submit", async () => {
    const { user } = mount();
    await user.type(titleBox(), "Broken build");
    const popup = await openPicker(user, "Add labels");
    await user.click(await within(popup).findByRole("option", { name: "bug" }));
    await createLabel(user, popup, "needs");
    await closePicker(user);
    expect(within(dialog()).getByText("bug")).toBeTruthy();
    expect(within(dialog()).getByText("needs")).toBeTruthy();
    await user.click(createButton());
    await waitFor(() => expect(forgeIssueCreate).toHaveBeenCalledTimes(1));
    expect(
      [...(vi.mocked(forgeIssueCreate).mock.calls[0][3] as string[])].sort(),
    ).toEqual(["bug", "needs"]);
  });

  it("Enter in the label form does not create the issue", async () => {
    const { user } = mount();
    await user.type(titleBox(), "Broken build");
    const name = await focusPlace(user, "name");
    expect(name).toHaveFocus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(forgeCreateLabel).toHaveBeenCalledTimes(1));
    expect(
      forgeIssueCreate,
      "the label form's submit creates no issue",
    ).not.toHaveBeenCalled();
  });

  it("Escape closes one layer: the form back to the list, then the picker, never the dialog", async () => {
    // A clean form: a dirty one would turn a leaked Escape into a discard
    // prompt instead of a close.
    const { user, onOpenChange } = mount();
    await escapeOneLayerAtATime(user, onOpenChange);
    expect(dialog(), "the dialog stays").toBeTruthy();
  });

  it("Enter after typing in the picker's search acts in the picker and leaves the dialog alone", async () => {
    const { user, onOpenChange } = mount();
    await user.type(titleBox(), "Broken build");
    const popup = await openPicker(user, "Add labels");
    await within(popup).findByRole("option", { name: "bug" });
    await user.type(search(popup), "bu");
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(
        within(popup).getByRole("option", { name: "bug" }),
      ).toHaveAttribute("aria-selected", "true"),
    );
    await user.clear(search(popup));
    await user.type(search(popup), "zz");
    await user.keyboard("{Enter}");
    expect(await within(popup).findByLabelText("Name")).toHaveValue("zz");
    expect(screen.getByRole("dialog", { name: "Labels" })).toBe(popup);
    expect(dialog()).toBeTruthy();
    expect(
      forgeIssueCreate,
      "Enter in the picker creates no issue",
    ).not.toHaveBeenCalled();
    expect(onOpenChange, "the dialog stays open").not.toHaveBeenCalledWith(
      false,
    );
  });

  it("Enter in the picker's search while labels load neither submits nor closes anything", async () => {
    const { user, onOpenChange } = mount({ labelsLoading: true });
    await user.type(titleBox(), "Broken build");
    await enterWhileLabelsLoad(user);
    expect(forgeIssueCreate, "no issue is created").not.toHaveBeenCalled();
    expect(onOpenChange, "the dialog stays open").not.toHaveBeenCalled();
  });

  it.each(PLACES)(
    "Generate pressed in the picker's %s field runs nothing",
    async (place) => {
      const { user } = mount();
      await user.type(titleBox(), "Broken build");
      press(titleBox(), "generate");
      await waitFor(() => expect(issueDraft.generate).toHaveBeenCalledTimes(1));
      // The Title press settled: Generate is enabled again.
      await waitFor(() =>
        expect(
          within(dialog()).getByRole("button", {
            name: "Draft with AI",
            hidden: true,
          }),
        ).toBeEnabled(),
      );
      const calls = issueDraft.generate.mock.calls.length;
      press(await focusPlace(user, place), "generate");
      await act(() => new Promise((r) => setTimeout(r, 50)));
      expect(
        issueDraft.generate.mock.calls.length,
        "a press in the picker starts no generation",
      ).toBe(calls);
    },
  );

  it.each(PLACES)(
    "Expand pressed in the picker's %s field leaves the size alone",
    async (place) => {
      const { user } = mount();
      press(titleBox(), "expand");
      await waitFor(() =>
        expect(expandToggle()).toHaveAccessibleName("Collapse editor"),
      );
      press(titleBox(), "expand");
      await waitFor(() =>
        expect(expandToggle()).toHaveAccessibleName("Expand editor"),
      );
      press(await focusPlace(user, place), "expand");
      await act(() => new Promise((r) => setTimeout(r, 50)));
      expect(expandToggle()).toHaveAccessibleName("Expand editor");
    },
  );
});

describe("Create pull request dialog", () => {
  const GITHUB = {
    provider: "github",
    installed: true,
    authenticated: true,
    repo: "me/project",
    host: "github.com",
    login: "me",
    capabilities: {},
    implemented: { mrLabels: true },
  } as unknown as ForgeStatus;
  const COMMIT = {
    hash: "a".repeat(40),
    shortHash: "aaaaaaa",
    subject: "feature work",
  } as unknown as CommitSummary;

  async function mount({ labelsLoading = false } = {}) {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    vi.mocked(forgeStatus).mockResolvedValue(GITHUB);
    vi.mocked(gitRemotes).mockResolvedValue(["origin"]);
    vi.mocked(gitBranches).mockResolvedValue(
      ["main", "feat"].map(
        (name) =>
          ({ name, isCurrent: name === "feat", archived: false }) as Branch,
      ),
    );
    vi.mocked(gitRemoteBranches).mockResolvedValue([] as RemoteBranch[]);
    vi.mocked(gitBranchAhead).mockResolvedValue([COMMIT]);
    if (labelsLoading)
      vi.mocked(forgeRepoLabels).mockReturnValue(new Promise(() => undefined));
    else
      vi.mocked(forgeRepoLabels).mockResolvedValue([lbl("bug"), lbl("docs")]);
    vi.mocked(forgeRepoWriteAccess).mockReturnValue(
      new Promise(() => undefined),
    );
    vi.mocked(forgeCreateLabel).mockResolvedValue(lbl("needs"));
    forgePrCreate.mockReturnValue(new Promise(() => undefined));
    prDraft.generate.mockResolvedValue(undefined);
    const onOpenChange = vi.fn();
    const tree = (repoPath: string) => (
      <QueryClientProvider client={client}>
        <CreatePrDialog
          repoPath={repoPath}
          defaultHead="feat"
          defaultBase="main"
          open
          onOpenChange={onOpenChange}
          host="compare"
        />
      </QueryClientProvider>
    );
    const view = render(tree(REPO));
    expect(await screen.findByText("1 commit to merge.")).toBeInTheDocument();
    await screen.findByRole("combobox", { name: "Add labels", hidden: true });
    return {
      client,
      onOpenChange,
      user: userEvent.setup(),
      /** Re-renders the open dialog on another checkout: its label picks
       *  carry over, since only the dialog's own reseed clears them. */
      moveTo: (repoPath: string) => view.rerender(tree(repoPath)),
    };
  }

  const titleBox = () =>
    screen.getByRole("textbox", { name: "Title", hidden: true });
  const prLabels = () => forgePrCreate.mock.calls[0][7] as string[];

  it("a created label keeps its chip and goes out after a refetch without it", async () => {
    const { user, client } = await mount();
    await user.type(titleBox(), "A title");
    const popup = await openPicker(user, "Add labels");
    await user.click(within(popup).getByRole("option", { name: "bug" }));
    await createLabel(user, popup, "needs");
    await closePicker(user);
    // The forge read lags the create: it answers the old list.
    await client.refetchQueries({ queryKey: LABELS_KEY, exact: true });
    expect(forgeRepoLabels).toHaveBeenCalledTimes(2);
    expect(screen.getByText("needs")).toBeTruthy();
    expect(screen.getByText("bug")).toBeTruthy();
    await user.click(
      screen.getByRole("button", { name: "Create pull request", hidden: true }),
    );
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    expect([...prLabels()].sort()).toEqual(["bug", "needs"]);
  });

  it("a pick the loaded list no longer holds loses its chip, stays unsent and is named", async () => {
    const { user, client } = await mount();
    await user.type(titleBox(), "A title");
    const popup = await openPicker(user, "Add labels");
    await user.click(within(popup).getByRole("option", { name: "bug" }));
    await user.click(within(popup).getByRole("option", { name: "docs" }));
    await closePicker(user);
    await answerLabels(client, [lbl("bug")]);
    expect(screen.getByText("bug")).toBeTruthy();
    expect(screen.queryByText("docs")).toBeNull();
    expect(screen.getByText(unlistedLabelsLine(["docs"]))).toHaveAttribute(
      "role",
      "status",
    );
    await user.click(
      screen.getByRole("button", { name: "Create pull request", hidden: true }),
    );
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    expect(prLabels()).toEqual(["bug"]);
  });

  it("a pick a refetch drops while the duplicate re-check runs stays unsent", async () => {
    const { user, client } = await mount();
    await user.type(titleBox(), "A title");
    const popup = await openPicker(user, "Add labels");
    await user.click(within(popup).getByRole("option", { name: "bug" }));
    await user.click(within(popup).getByRole("option", { name: "docs" }));
    await closePicker(user);
    // The duplicate probe goes stale with its re-read held open, so the submit
    // awaits it.
    let release: (rows: never[]) => void = () => undefined;
    vi.mocked(forgePrsForBranch).mockImplementationOnce(
      () =>
        new Promise((r) => {
          release = r;
        }),
    );
    const probes = vi.mocked(forgePrsForBranch).mock.calls.length;
    act(() => {
      void client.invalidateQueries({
        queryKey: ["repo", REPO, "prs", LENS, "feat"],
        exact: true,
      });
    });
    await waitFor(() =>
      expect(vi.mocked(forgePrsForBranch).mock.calls.length).toBe(probes + 1),
    );
    await user.click(
      screen.getByRole("button", { name: "Create pull request", hidden: true }),
    );
    await answerLabels(client, [lbl("bug")]);
    expect(screen.getByText(unlistedLabelsLine(["docs"]))).toBeTruthy();
    expect(forgePrCreate).not.toHaveBeenCalled();
    await act(async () => release([]));
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    expect(prLabels()).toEqual(["bug"]);
  });

  it("a pick made while the duplicate re-check runs stays out of that submit", async () => {
    const { user, client } = await mount();
    await user.type(titleBox(), "A title");
    let popup = await openPicker(user, "Add labels");
    await user.click(within(popup).getByRole("option", { name: "bug" }));
    await closePicker(user);
    let release: (rows: never[]) => void = () => undefined;
    vi.mocked(forgePrsForBranch).mockImplementationOnce(
      () =>
        new Promise((r) => {
          release = r;
        }),
    );
    const probes = vi.mocked(forgePrsForBranch).mock.calls.length;
    act(() => {
      void client.invalidateQueries({
        queryKey: ["repo", REPO, "prs", LENS, "feat"],
        exact: true,
      });
    });
    await waitFor(() =>
      expect(vi.mocked(forgePrsForBranch).mock.calls.length).toBe(probes + 1),
    );
    await user.click(
      screen.getByRole("button", { name: "Create pull request", hidden: true }),
    );
    popup = await openPicker(user, "Add labels");
    await user.click(within(popup).getByRole("option", { name: "docs" }));
    await closePicker(user);
    expect(screen.getByText("docs"), "the later pick shows").toBeTruthy();
    expect(forgePrCreate).not.toHaveBeenCalled();
    await act(async () => release([]));
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    expect(prLabels()).toEqual(["bug"]);
  });

  it("a pick carried onto a checkout whose labels read never answers shows no chip, is named as not added and sends no labels", async () => {
    const OTHER = "C:/other";
    const { user, moveTo } = await mount();
    const popup = await openPicker(user, "Add labels");
    await user.click(within(popup).getByRole("option", { name: "bug" }));
    await closePicker(user);
    expect(
      screen.getByText("bug"),
      "the pick shows under its own list",
    ).toBeTruthy();
    vi.mocked(forgeRepoLabels).mockImplementation((repo) =>
      repo === OTHER
        ? new Promise(() => undefined)
        : Promise.resolve([lbl("bug"), lbl("docs")]),
    );
    act(() => useUiStore.setState({ repoPath: OTHER }));
    moveTo(OTHER);
    await waitFor(() =>
      expect(
        vi.mocked(forgeRepoLabels).mock.calls.some(([r]) => r === OTHER),
        "the new checkout's labels read started",
      ).toBe(true),
    );
    await user.type(titleBox(), "A title");
    expect(screen.queryByText("bug"), "no chip without a labels answer").toBe(
      null,
    );
    expect(screen.getByText(unloadedLabelsLine(["bug"]))).toHaveAttribute(
      "role",
      "status",
    );
    await user.click(
      screen.getByRole("button", { name: "Create pull request", hidden: true }),
    );
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
    expect(forgePrCreate.mock.calls[0][0]).toBe(OTHER);
    // An omitted `labels` key reaches the api as `undefined` at its position.
    expect(prLabels()).toBeUndefined();
  });

  it("a suggested label the list now holds is no longer reported; a still-missing one is", async () => {
    const { client } = await mount();
    prDraft.generate.mockResolvedValueOnce({
      droppedLabels: ["Needs", "gone"],
      pickedLabels: [],
    });
    press(titleBox(), "generate");
    expect(
      await screen.findByText(
        `Suggested labels "Needs" and "gone" aren't repo labels.`,
      ),
    ).toBeInTheDocument();
    vi.mocked(forgeRepoLabels).mockResolvedValue([
      lbl("bug"),
      lbl("docs"),
      lbl("needs"),
    ]);
    await act(() => client.refetchQueries({ queryKey: LABELS_KEY }));
    expect(
      await screen.findByText(`Suggested label "gone" isn't a repo label.`),
    ).toBeInTheDocument();
    expect(screen.queryByText(/"Needs"/)).toBeNull();
  });

  it("a suggested name the parse couldn't match stays reported when only a looser reading would match", async () => {
    await mount();
    // The parse dropped `** "bug!" **` against a list holding `bug`: its forms
    // were the raw text, `"bug!"` and `bug!`.
    prDraft.generate.mockResolvedValueOnce({
      droppedLabels: ['"bug!"'],
      pickedLabels: [],
    });
    press(titleBox(), "generate");
    expect(
      await screen.findByText(`Suggested label ""bug!"" isn't a repo label.`),
    ).toBeInTheDocument();
  });

  it("with no list, a suggested name held as a pick is named once, by the unloaded line", async () => {
    const { user, client } = await mount();
    prDraft.generate.mockResolvedValueOnce({
      droppedLabels: ["needs", "gone"],
      pickedLabels: [],
    });
    press(titleBox(), "generate");
    expect(
      await screen.findByText(
        `Suggested labels "needs" and "gone" aren't repo labels.`,
      ),
    ).toBeInTheDocument();
    const popup = await openPicker(user, "Add labels");
    await createLabel(user, popup, "needs");
    await closePicker(user);
    vi.mocked(forgeRepoLabels).mockReturnValue(new Promise(() => undefined));
    await act(async () => {
      void client.resetQueries({ queryKey: LABELS_KEY });
    });
    const line = await screen.findByText(/won't be added while/);
    expect(line).toHaveAttribute("role", "status");
    expect(
      line.textContent,
      "the held pick is named once, by the unloaded line",
    ).toBe(
      `${unloadedLabelsLine(["needs"])} Suggested label "gone" isn't a repo label.`,
    );
  });

  it.each(PLACES)(
    "Generate pressed in the picker's %s field runs nothing",
    async (place) => {
      const { user } = await mount();
      press(titleBox(), "generate");
      await waitFor(() => expect(prDraft.generate).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: /^Generate/, hidden: true }),
        ).toBeEnabled(),
      );
      const calls = prDraft.generate.mock.calls.length;
      press(await focusPlace(user, place), "generate");
      await act(() => new Promise((r) => setTimeout(r, 50)));
      expect(prDraft.generate.mock.calls.length).toBe(calls);
    },
  );

  it.each(PLACES)(
    "Expand pressed in the picker's %s field leaves the size alone",
    async (place) => {
      const { user } = await mount();
      press(titleBox(), "expand");
      await waitFor(() =>
        expect(expandToggle()).toHaveAccessibleName("Collapse editor"),
      );
      press(titleBox(), "expand");
      await waitFor(() =>
        expect(expandToggle()).toHaveAccessibleName("Expand editor"),
      );
      press(await focusPlace(user, place), "expand");
      await act(() => new Promise((r) => setTimeout(r, 50)));
      expect(expandToggle()).toHaveAccessibleName("Expand editor");
    },
  );

  it("Escape closes one layer: the form back to the list, then the picker, never the dialog", async () => {
    const { user, onOpenChange } = await mount();
    await escapeOneLayerAtATime(user, onOpenChange);
    expect(
      screen.getByRole("dialog", {
        name: /^Create pull request/,
        hidden: true,
      }),
      "the dialog stays",
    ).toBeTruthy();
  });

  it("the submit chord in the Title field creates the pull request", async () => {
    const { user } = await mount();
    await user.type(titleBox(), "A title");
    press(titleBox(), "submit");
    await waitFor(() => expect(forgePrCreate).toHaveBeenCalledTimes(1));
  });

  it("the submit chord in the picker's search field creates nothing", async () => {
    const { user } = await mount();
    await user.type(titleBox(), "A title");
    press(await focusPlace(user, "search"), "submit");
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(forgePrCreate).not.toHaveBeenCalled();
  });

  it("Enter in the picker's search while labels load neither submits nor closes anything", async () => {
    const { user, onOpenChange } = await mount({ labelsLoading: true });
    await user.type(titleBox(), "A title");
    await enterWhileLabelsLoad(user);
    expect(forgePrCreate, "no pull request is created").not.toHaveBeenCalled();
    expect(onOpenChange, "the dialog stays open").not.toHaveBeenCalled();
  });

  it("the submit chord in the label form creates the label, not the pull request", async () => {
    const { user } = await mount();
    await user.type(titleBox(), "A title");
    press(await focusPlace(user, "name"), "submit");
    await waitFor(() => expect(forgeCreateLabel).toHaveBeenCalledTimes(1));
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(forgePrCreate).not.toHaveBeenCalled();
  });
});
