// The Shared tab of Branch rules over a file that others change too: a save replaces the
// file only while it still holds the rules the dialog showed.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BranchRulesDialog } from "@/features/branch-rules/BranchRulesDialog";
import {
  branchRulesOptions,
  sharedBranchRulesOptions,
  useEffectiveBranchRules,
} from "@/lib/branch-rules/queries";
import { loadBranchRules } from "@/lib/branch-rules/store";
import {
  type BranchRulesConfig,
  EMPTY_BRANCH_RULES,
} from "@/lib/branch-rules/types";
import {
  forgeStatus,
  ghBranchProtections,
  readRepoBranchRules,
  writeRepoBranchRules,
} from "@/lib/git/api";
import type { ForgeStatus } from "@/lib/git/types/forge";
import type { GhBranchProtection } from "@/lib/git/types/repo-config";
import { useUiStore } from "@/lib/stores/ui";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  }),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  ghBranchProtections: vi.fn(),
  readRepoBranchRules: vi.fn(),
  writeRepoBranchRules: vi.fn(),
}));
vi.mock("@/lib/branch-rules/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/branch-rules/store")>()),
  loadBranchRules: vi.fn(),
}));

vi.setConfig({ testTimeout: 20_000 });

const REPO = "C:/repo";
const OTHER = "C:/other";
const REREAD_MS = 5_000;
const NOT_JSON = {
  title:
    "Couldn't save shared branch rules: .gitdesktop/branch-rules.json isn't valid JSON",
  description:
    "GitDesktop left the file as it is. Fix it, then open Branch rules again.",
};
const MISMATCH = {
  title:
    "Couldn't save shared branch rules: .gitdesktop/branch-rules.json doesn't match the rules you started from",
  description:
    "GitDesktop left the file as it is. Open Branch rules again to make your changes to its current rules.",
};

/** The committed file; null while there is none. */
let disk: string | null;
/** The same for the other repository. */
let otherDisk: string | null;
let client: QueryClient;

const protection = (pattern: string, id?: string) => ({
  ...(id && { id }),
  pattern,
  blockDeletion: true,
  blockForcePush: true,
  requirePr: false,
  allowedMergeMethods: ["merge", "squash", "rebase"],
});
const fileWith = (...protections: ReturnType<typeof protection>[]) =>
  `${JSON.stringify(
    {
      naming: EMPTY_BRANCH_RULES.naming,
      protections,
      promotionBranches: [],
    },
    null,
    2,
  )}\n`;
const MAIN = fileWith(protection("main", "a"));
const REPAIRED = fileWith(
  protection("main", "a"),
  protection("release/*", "b"),
);
const MARKERS = `<<<<<<< HEAD\n${MAIN}=======\n${REPAIRED}>>>>>>> topic\n`;

beforeEach(() => {
  disk = MAIN;
  otherDisk = null;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(loadBranchRules).mockReset().mockResolvedValue(EMPTY_BRANCH_RULES);
  vi.mocked(forgeStatus)
    .mockReset()
    .mockResolvedValue({ provider: "github" } as ForgeStatus);
  vi.mocked(readRepoBranchRules)
    .mockReset()
    .mockImplementation(async (repo) => (repo === OTHER ? otherDisk : disk));
  vi.mocked(writeRepoBranchRules)
    .mockReset()
    .mockImplementation(async (_repo, contents) => {
      disk = contents;
    });
  useUiStore.setState({ repoPath: REPO, repoName: "repo" });
});
afterEach(() => {
  vi.useRealTimers();
});

function Harness({ repo = REPO }: { repo?: string }) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Reopen
      </button>
      <BranchRulesDialog repoPath={repo} open={open} onOpenChange={setOpen} />
    </>
  );
}
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);
const mount = () => render(<Harness />, { wrapper });

type User = ReturnType<typeof userEvent.setup>;
const saveButton = () =>
  screen.getByRole("button", { name: "Save to repository" });
const save = (user: User) => user.click(saveButton());
const held = () => saveButton().getAttribute("aria-disabled") === "true";
const patterns = () =>
  screen
    .getAllByPlaceholderText("main")
    .map((el) => (el as HTMLInputElement).value);
const promotions = () =>
  screen
    .getAllByPlaceholderText("staging")
    .map((el) => (el as HTMLInputElement).value);
const showShared = (user: User) =>
  user.click(screen.getByRole("button", { name: "Shared with repository" }));
/** Adds a promotion branch, the dialog's shortest edit. */
async function promote(user: User, name: string) {
  const rows = screen.queryAllByPlaceholderText("staging").length;
  await user.click(screen.getAllByRole("button", { name: "Add" })[1]);
  await user.type(
    screen.getByLabelText(`Promotion branch pattern ${rows + 1}`),
    name,
  );
}
async function close(user: User) {
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}
const onDisk = () => JSON.parse(disk ?? "null") as BranchRulesConfig;
const reread = () =>
  act(() =>
    client.invalidateQueries({
      queryKey: sharedBranchRulesOptions(REPO).queryKey,
    }),
  );
const reopen = (user: User) =>
  user.click(screen.getByRole("button", { name: "Reopen" }));
/** What the query holds, whatever the form shows. */
const cached = () =>
  client
    .getQueryData<BranchRulesConfig>(sharedBranchRulesOptions(REPO).queryKey)
    ?.protections.map((p) => p.pattern);
/** Lets every read that was started answer, and its render follow. */
const settle = () => act(() => new Promise((r) => setTimeout(r, 30)));
async function expectRefused(
  nth: number,
  { title, description }: typeof MISMATCH,
) {
  await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(nth));
  expect(toast.error).toHaveBeenLastCalledWith(
    title,
    expect.objectContaining({ description }),
  );
  expect(writeRepoBranchRules).not.toHaveBeenCalled();
}

describe("saving shared branch rules", () => {
  it("never replaces a conflicted file, nor the repaired one with the old draft", async () => {
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main"]));

    disk = MARKERS;
    await promote(user, "staging");
    await save(user);
    await expectRefused(1, NOT_JSON);
    expect(disk).toBe(MARKERS);
    expect(promotions()).toEqual(["staging"]);

    // The re-read moves the query's rules on, not the draft's.
    disk = REPAIRED;
    await reread();
    await waitFor(() => expect(held()).toBe(false));
    expect(
      client.getQueryData(sharedBranchRulesOptions(REPO).queryKey),
    ).toMatchObject({ protections: [{ id: "a" }, { id: "b" }] });
    expect(patterns()).toEqual(["main"]);
    await save(user);
    await expectRefused(2, MISMATCH);
    expect(disk).toBe(REPAIRED);
    expect(promotions()).toEqual(["staging"]);

    await close(user);
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(patterns()).toEqual(["main", "release/*"]));
    await promote(user, "qa");
    await save(user);
    await waitFor(() => expect(writeRepoBranchRules).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onDisk().protections.map((p) => p.pattern)).toEqual([
      "main",
      "release/*",
    ]);
    expect(onDisk().promotionBranches).toEqual(["qa"]);
  });

  it("refuses a file that changed since the last read", async () => {
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main"]));
    disk = REPAIRED;
    await promote(user, "staging");
    await save(user);
    await expectRefused(1, MISMATCH);
    expect(disk).toBe(REPAIRED);

    await close(user);
    await reopen(user);
    await waitFor(() => expect(patterns()).toEqual(["main", "release/*"]));
  });

  it("reads the file again after a refusal, with the dialog left open", async () => {
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main"]));
    disk = REPAIRED;
    await promote(user, "staging");
    await save(user);
    await expectRefused(1, MISMATCH);
    await waitFor(() => expect(cached()).toEqual(["main", "release/*"]));
    expect(patterns()).toEqual(["main"]);
  });

  it("saves over a hand-written file without ids, also after a re-read", async () => {
    disk = fileWith(protection("main"), protection("dev"));
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main", "dev"]));
    await promote(user, "staging");
    await reread();
    await save(user);
    await waitFor(() => expect(writeRepoBranchRules).toHaveBeenCalledTimes(1));
    expect(onDisk().protections.map((p) => p.pattern)).toEqual(["main", "dev"]);
    expect(onDisk().promotionBranches).toEqual(["staging"]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("keeps the retry line for a save that failed for another reason", async () => {
    vi.mocked(writeRepoBranchRules).mockRejectedValue(new Error("Disk full"));
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main"]));
    await promote(user, "staging");
    await save(user);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Couldn't save shared branch rules: Disk full",
        expect.objectContaining({
          description: "Your changes are still here. Save again to retry.",
        }),
      ),
    );
  });
});

describe("the rules a dialog shows", () => {
  it("are the file's as it is now, over rules read long ago", async () => {
    await client.prefetchQuery(sharedBranchRulesOptions(REPO));
    disk = REPAIRED;
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main", "release/*"]));
    await promote(user, "staging");
    await save(user);
    await waitFor(() => expect(writeRepoBranchRules).toHaveBeenCalledTimes(1));
    expect(onDisk()).toMatchObject({
      protections: [{ pattern: "main" }, { pattern: "release/*" }],
      promotionBranches: ["staging"],
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("are read again on an opening with the Shared tab selected", async () => {
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main"]));
    await close(user);
    disk = REPAIRED;
    await reopen(user);
    await waitFor(() => expect(patterns()).toEqual(["main", "release/*"]));
  });

  it("follow a re-read while nobody has edited them", async () => {
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main"]));
    disk = REPAIRED;
    await reread();
    await waitFor(() => expect(patterns()).toEqual(["main", "release/*"]));
    expect(held()).toBe(true);
  });

  it("stay as edited when a re-read brings others", async () => {
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main"]));
    await promote(user, "staging");
    disk = REPAIRED;
    await reread();
    await settle();
    expect(cached()).toEqual(["main", "release/*"]);
    expect(patterns()).toEqual(["main"]);
    expect(promotions()).toEqual(["staging"]);
  });

  it("follow the personal rules too while nobody has edited them", async () => {
    mount();
    await screen.findByText(/^No protected branches/);
    vi.mocked(loadBranchRules).mockResolvedValue({
      ...EMPTY_BRANCH_RULES,
      promotionBranches: ["qa"],
    });
    await act(() =>
      client.invalidateQueries({ queryKey: branchRulesOptions(REPO).queryKey }),
    );
    await waitFor(() => expect(promotions()).toEqual(["qa"]));
  });

  it("keep a focused field over a re-read of a file without ids", async () => {
    disk = fileWith(protection("main"));
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main"]));
    const field = screen.getByPlaceholderText("main");
    await user.click(field);
    await reread();
    await settle();
    expect(screen.getByPlaceholderText("main")).toBe(field);
    expect(field).toHaveFocus();
    expect(held()).toBe(true);
  });

  it("are the other repository's after a switch, with nothing to save", async () => {
    otherDisk = fileWith(protection("trunk", "t"));
    await client.prefetchQuery(sharedBranchRulesOptions(OTHER));
    otherDisk = fileWith(protection("trunk", "t"), protection("dev", "d"));
    const user = userEvent.setup();
    const page = mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main"]));
    await promote(user, "staging");

    page.rerender(<Harness repo={OTHER} />);
    await waitFor(() => expect(patterns()).toEqual(["trunk", "dev"]));
    expect(screen.queryByPlaceholderText("staging")).toBeNull();
    expect(held()).toBe(true);
    await save(user);
    expect(writeRepoBranchRules).not.toHaveBeenCalled();
  });
});

describe("a dialog reopened during a save", () => {
  let land: (() => void)[];
  beforeEach(() => {
    land = [];
    vi.mocked(writeRepoBranchRules).mockImplementation(
      (_repo, contents) =>
        new Promise<void>((resolve) => {
          land.push(() => {
            disk = contents;
            resolve();
          });
        }),
    );
  });

  it("lands its own save after the running one, on that one's rules", async () => {
    const user = userEvent.setup();
    const first = mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main"]));
    await promote(user, "staging");
    await save(user);
    await waitFor(() => expect(land).toHaveLength(1));

    // A new mount holds no Save back: only the scope orders the two writes.
    first.unmount();
    mount();
    await showShared(user);
    await waitFor(() => expect(promotions()).toEqual(["staging"]));
    await promote(user, "qa");
    await save(user);
    await act(() => new Promise((r) => setTimeout(r, 30)));
    expect(land).toHaveLength(1);
    expect(toast.error).not.toHaveBeenCalled();

    await act(async () => land[0]());
    await waitFor(() => expect(land).toHaveLength(2));
    expect(onDisk().promotionBranches).toEqual(["staging"]);
    await act(async () => land[1]());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onDisk().promotionBranches).toEqual(["staging", "qa"]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("saves again once the running save of the same dialog has landed", async () => {
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main"]));
    await promote(user, "staging");
    await save(user);
    await waitFor(() => expect(land).toHaveLength(1));
    await close(user);
    await reopen(user);
    await waitFor(() => expect(promotions()).toEqual(["staging"]));
    // The opening's re-read would bring the file as it was before the save.
    await settle();
    expect(promotions()).toEqual(["staging"]);
    await promote(user, "qa");
    expect(held()).toBe(true);

    await act(async () => land[0]());
    await waitFor(() => expect(held()).toBe(false));
    await save(user);
    await waitFor(() => expect(land).toHaveLength(2));
    await act(async () => land[1]());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onDisk().promotionBranches).toEqual(["staging", "qa"]);
    expect(toast.error).not.toHaveBeenCalled();
  });
});

it("a save that lands after a repository switch leaves the dialog open", async () => {
  const land: (() => void)[] = [];
  vi.mocked(writeRepoBranchRules).mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        land.push(resolve);
      }),
  );
  otherDisk = fileWith(protection("trunk", "t"));
  const user = userEvent.setup();
  const page = mount();
  await showShared(user);
  await waitFor(() => expect(patterns()).toEqual(["main"]));
  await promote(user, "staging");
  await save(user);
  await waitFor(() => expect(writeRepoBranchRules).toHaveBeenCalledTimes(1));
  // The store still names the first repository, so only the session tells them apart.
  page.rerender(<Harness repo={OTHER} />);
  await waitFor(() => expect(patterns()).toEqual(["trunk"]));
  await act(async () => land[0]());
  await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
  await settle();
  expect(patterns()).toEqual(["trunk"]);
});

describe("an import from GitHub", () => {
  const FROM_GITHUB: GhBranchProtection = {
    pattern: "live",
    allowsDeletions: false,
    allowsForcePushes: false,
    requiresLinearHistory: false,
    requiresApprovingReviews: false,
  };
  let answer: {
    resolve: (found: GhBranchProtection[]) => void;
    reject: (e: Error) => void;
  };
  async function startImport(user: User) {
    vi.mocked(ghBranchProtections).mockReturnValue(
      new Promise((resolve, reject) => {
        answer = { resolve, reject };
      }),
    );
    vi.mocked(forgeStatus).mockResolvedValue({
      provider: "github",
      installed: true,
      authenticated: true,
      repo: "o/r",
      implemented: { repoActions: true },
    } as unknown as ForgeStatus);
    mount();
    await user.click(
      await screen.findByRole("button", { name: "Import from GitHub" }),
    );
  }

  it("adds its rules to the draft that asked for them", async () => {
    const user = userEvent.setup();
    await startImport(user);
    answer.resolve([FROM_GITHUB]);
    await waitFor(() => expect(patterns()).toEqual(["live"]));
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["rules", () => answer.resolve([FROM_GITHUB])],
    ["no rules", () => answer.resolve([])],
    ["a failure", () => answer.reject(new Error("Not Found"))],
  ])("drops %s that come after a switch", async (_label, respond) => {
    const user = userEvent.setup();
    await startImport(user);
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main"]));
    const button = screen.getByRole("button", { name: "Import from GitHub" });
    expect(button).toBeDisabled();
    respond();
    await waitFor(() => expect(button).toBeEnabled());
    expect(patterns()).toEqual(["main"]);
    expect(held()).toBe(true);
    for (const shown of [toast.success, toast.info, toast.error])
      expect(shown).not.toHaveBeenCalled();
  });
});

describe("a shared file that can't be read as rules", () => {
  it("stands in for the form, and gives way to the repaired rules by itself", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    disk = MARKERS;
    mount();
    await showShared(user);
    await screen.findByText("Couldn't load branch rules.");
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByText("Protected branches")).toBeNull();
    expect(held()).toBe(true);

    disk = REPAIRED;
    await act(() => vi.advanceTimersByTimeAsync(REREAD_MS + 100));
    await waitFor(() => expect(patterns()).toEqual(["main", "release/*"]));
    expect(screen.queryByText("Couldn't load branch rules.")).toBeNull();
  });

  it("leaves the rules read before in force", async () => {
    const { result } = renderHook(() => useEffectiveBranchRules(REPO), {
      wrapper,
    });
    const effective = () => result.current.protections.map((p) => p.pattern);
    await waitFor(() => expect(effective()).toEqual(["main"]));

    disk = MARKERS;
    await reread();
    expect(
      client.getQueryState(sharedBranchRulesOptions(REPO).queryKey)?.status,
    ).toBe("error");
    expect(effective()).toEqual(["main"]);

    disk = REPAIRED;
    await reread();
    await waitFor(() => expect(effective()).toEqual(["main", "release/*"]));
  });
});
