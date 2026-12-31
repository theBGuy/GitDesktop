// The Shared tab of Branch rules over a file that others change too: a save replaces the
// file only while it still holds the rules the dialog showed.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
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
  isDeletionBlocked,
  isPromotionBranch,
  namingRequirement,
} from "@/lib/branch-rules/match";
import {
  branchRulesOptions,
  effectiveBranchRulesNow,
  sharedBranchRulesOptions,
  useEffectiveBranchRules,
} from "@/lib/branch-rules/queries";
import { loadBranchRules, saveBranchRules } from "@/lib/branch-rules/store";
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
  saveBranchRules: vi.fn(),
}));

vi.setConfig({ testTimeout: 20_000 });

const REPO = "C:/repo";
const OTHER = "C:/other";
const REREAD_MS = 5_000;
const nothing = () => undefined;
const NOT_JSON = {
  title:
    "Couldn't save shared branch rules: .gitdesktop/branch-rules.json isn't valid JSON",
  description: "GitDesktop left the file as it is. Fix it, then save again.",
};
const notValid = (where: string) => ({
  title: `Couldn't save shared branch rules: in .gitdesktop/branch-rules.json, ${where}`,
  description: NOT_JSON.description,
});
const noteOf = (where: string) =>
  `Fix .gitdesktop/branch-rules.json before you save here: ${where}.`;
/** The note that a value in the file isn't valid, wherever that is. */
const note = () =>
  screen.queryByText(/^Fix \.gitdesktop\/branch-rules\.json/)?.textContent ??
  null;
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
  vi.mocked(saveBranchRules).mockReset().mockResolvedValue(undefined);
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

  it("keep their own entries through a save and the next, after a pull swapped their ids", async () => {
    const withIds = (first: string, second: string) =>
      JSON.stringify({
        protections: [
          { ...protection("main", first), note: "main's" },
          { ...protection("dev", second), note: "dev's" },
        ],
      });
    disk = withIds("a", "b");
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main", "dev"]));
    // Two rules that do the same now, so that only their ids tell them apart.
    const [, second] = screen.getAllByPlaceholderText("main");
    await user.clear(second);
    await user.type(second, "main");
    disk = withIds("b", "a");
    let land: () => void = nothing;
    vi.mocked(writeRepoBranchRules).mockImplementationOnce(
      (_repo, contents) =>
        new Promise((resolve) => {
          land = () => {
            disk = contents;
            resolve();
          };
        }),
    );
    await save(user);
    await waitFor(() => expect(writeRepoBranchRules).toHaveBeenCalledTimes(1));
    // The same draft goes on, over what that save writes.
    await user.click(screen.getAllByRole("button", { name: "Remove" })[1]);
    await act(async () => land());
    await waitFor(() => expect(held()).toBe(false));
    expect(patterns()).toEqual(["main"]);
    await save(user);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onDisk().protections).toEqual([
      expect.objectContaining({ note: "main's" }),
    ]);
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

describe("saves that overlap, from two mounts", () => {
  const inForce = () => {
    const { config } = effectiveBranchRulesNow(client, REPO);
    return {
      patterns: config.protections.map((p) => p.pattern),
      promotions: config.promotionBranches,
    };
  };
  const idle = () =>
    waitFor(() => expect(client.isMutating() + client.isFetching()).toBe(0));
  const sharedStatus = () =>
    client.getQueryState(sharedBranchRulesOptions(REPO).queryKey)?.status;
  /** Keeps the next read of the file, a save's own, open until it is called. */
  function holdNextRead() {
    let release: () => void = nothing;
    vi.mocked(readRepoBranchRules).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(disk);
        }),
    );
    return () => act(async () => release());
  }
  /** Shows the Shared tab in a new mount, adds a promotion branch and saves. */
  async function saveFromNewMount(user: User, name: string, rules: string[]) {
    const page = mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(rules));
    await promote(user, name);
    return { page, press: () => save(user) };
  }

  it("fall back to the rules read last when both are refused", async () => {
    const user = userEvent.setup();
    const first = await saveFromNewMount(user, "staging", ["main"]);
    const release = holdNextRead();
    await first.press();
    first.page.unmount();
    const second = await saveFromNewMount(user, "qa", ["main"]);
    await second.press();
    expect(inForce().promotions).toEqual(["staging", "qa"]);

    disk = MARKERS;
    await release();
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
    await idle();
    expect(sharedStatus()).toBe("error");
    expect(inForce()).toEqual({ patterns: ["main"], promotions: [] });
    expect(disk).toBe(MARKERS);
  });

  it("give way to rules that a pull brought meanwhile, once both are refused", async () => {
    const user = userEvent.setup();
    const first = await saveFromNewMount(user, "staging", ["main"]);
    const release = holdNextRead();
    await first.press();
    first.page.unmount();
    disk = REPAIRED;
    await reread();
    expect(inForce()).toEqual({ patterns: ["main"], promotions: ["staging"] });
    const second = await saveFromNewMount(user, "qa", ["main"]);
    await second.press();

    await release();
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
    await idle();
    expect(inForce()).toEqual({
      patterns: ["main", "release/*"],
      promotions: [],
    });
    expect(disk).toBe(REPAIRED);
  });

  it("fall back to the first one's rules when only the second is refused", async () => {
    let land: () => void = nothing;
    vi.mocked(writeRepoBranchRules).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          land = resolve;
        }),
    );
    const user = userEvent.setup();
    const first = await saveFromNewMount(user, "staging", ["main"]);
    await first.press();
    await waitFor(() => expect(writeRepoBranchRules).toHaveBeenCalledTimes(1));
    first.page.unmount();
    const second = await saveFromNewMount(user, "qa", ["main"]);
    await second.press();

    disk = MARKERS;
    await act(async () => land());
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    await idle();
    expect(sharedStatus()).toBe("error");
    expect(inForce()).toEqual({ patterns: ["main"], promotions: ["staging"] });
  });

  it.each([
    ["one refused personal save", ["staging"]],
    ["two refused personal saves", ["staging", "qa"]],
  ])("%s: the rules read last are back", async (_label, names) => {
    vi.mocked(loadBranchRules).mockResolvedValue({
      ...EMPTY_BRANCH_RULES,
      promotionBranches: ["live"],
    });
    const refuse: (() => void)[] = [];
    vi.mocked(saveBranchRules).mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          refuse.push(() => reject(new Error("Disk full")));
        }),
    );
    const user = userEvent.setup();
    for (const [i, name] of names.entries()) {
      const page = mount();
      await waitFor(() => expect(promotions()).toHaveLength(i + 1));
      await promote(user, name);
      await user.click(screen.getByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(refuse).toHaveLength(i + 1));
      page.unmount();
    }
    expect(inForce().promotions).toEqual(["live", ...names]);

    vi.mocked(loadBranchRules).mockRejectedValue(new Error("Locked"));
    for (const one of refuse) await act(async () => one());
    await idle();
    expect(inForce().promotions).toEqual(["live"]);
  });
});

describe("the note over a value that isn't valid", () => {
  /** The same rules with and without a null among the protections, and without ids. */
  const WHOLE = fileWith(protection("main"));
  const BROKEN = WHOLE.replace('"protections": [', '"protections": [null,');
  const WHERE = "protections[0] isn't an object";
  const retry = () => screen.getByRole("button", { name: "Retry" });
  async function showNote(user: User) {
    disk = BROKEN;
    mount();
    await showShared(user);
    await waitFor(() => expect(note()).toBe(noteOf(WHERE)));
    expect(patterns()).toEqual(["main"]);
  }

  it("comes over an edited draft, and goes, without touching either", async () => {
    disk = WHOLE;
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main"]));
    expect(note()).toBeNull();
    await promote(user, "staging");
    const field = screen.getByPlaceholderText("staging");
    const row = screen.getByPlaceholderText("main");
    for (const [text, says] of [
      [BROKEN, noteOf(WHERE)],
      [WHOLE, null],
      [BROKEN, noteOf(WHERE)],
    ] as const) {
      disk = text;
      await reread();
      await waitFor(() => expect(note()).toBe(says));
      expect(field).toHaveFocus();
      expect(field).toHaveValue("staging");
      expect(screen.getByPlaceholderText("main")).toBe(row);
    }

    // Repaired: the draft saves, though the note still shows what was read before.
    disk = WHOLE;
    await save(user);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onDisk().promotionBranches).toEqual(["staging"]);
    expect(toast.error).not.toHaveBeenCalled();
    await reopen(user);
    await waitFor(() => expect(promotions()).toEqual(["staging"]));
    expect(note()).toBeNull();
  });

  it("keeps the row on screen, and its focus, when only the note goes", async () => {
    const user = userEvent.setup();
    await showNote(user);
    const row = screen.getByPlaceholderText("main");
    await user.click(row);
    disk = WHOLE;
    await reread();
    await waitFor(() => expect(note()).toBeNull());
    expect(screen.getByPlaceholderText("main")).toBe(row);
    expect(row).toHaveFocus();
    expect(held()).toBe(true);
  });

  it("keeps the row and its focus when the repair brings another rule", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await showNote(user);
    const row = screen.getByPlaceholderText("main");
    await user.click(row);
    disk = fileWith(protection("main"), protection("dev"));
    await act(() => vi.advanceTimersByTimeAsync(REREAD_MS + 100));
    await waitFor(() => expect(patterns()).toEqual(["main", "dev"]));
    expect(screen.getAllByPlaceholderText("main")[0]).toBe(row);
    expect(row).toHaveFocus();
  });

  it("lets nothing read the old file while a save writes the new one", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await showNote(user);
    await promote(user, "staging");
    // Repaired, but not read again yet.
    disk = WHOLE;
    let land: () => void = nothing;
    vi.mocked(writeRepoBranchRules).mockImplementationOnce(
      (_repo, contents) =>
        new Promise((resolve) => {
          land = () => {
            disk = contents;
            resolve();
          };
        }),
    );
    await save(user);
    await waitFor(() => expect(writeRepoBranchRules).toHaveBeenCalledTimes(1));
    const reads = vi.mocked(readRepoBranchRules).mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(3 * REREAD_MS));
    await user.click(retry());
    // What warms the shell of a repository that comes back on screen.
    await act(() =>
      client.prefetchQuery({ ...sharedBranchRulesOptions(REPO), staleTime: 0 }),
    );
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(readRepoBranchRules).toHaveBeenCalledTimes(reads);
    const inForce = () => effectiveBranchRulesNow(client, REPO).config;
    expect(inForce().promotionBranches).toEqual(["staging"]);

    await act(async () => land());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(readRepoBranchRules).toHaveBeenCalledTimes(reads + 1);
    expect(inForce().promotionBranches).toEqual(["staging"]);
  });

  it("is no edit of its own: a draft put back as it was has nothing to save", async () => {
    const user = userEvent.setup();
    await showNote(user);
    const box = screen.getByRole("checkbox", { name: "Require pull request" });
    await user.click(box);
    disk = WHOLE;
    await user.click(retry());
    await waitFor(() => expect(note()).toBeNull());
    expect(held()).toBe(false);
    await user.click(box);
    expect(held()).toBe(true);
  });

  it("goes by itself once the file is repaired, and the repaired rule counts", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await showNote(user);
    const blocks = (branch: string) =>
      isDeletionBlocked(effectiveBranchRulesNow(client, REPO).config, branch);
    expect([blocks("main"), blocks("dev")]).toEqual([true, false]);
    disk = fileWith(protection("dev"), protection("main"));
    await act(() => vi.advanceTimersByTimeAsync(REREAD_MS + 100));
    await waitFor(() => expect(note()).toBeNull());
    expect(patterns()).toEqual(["dev", "main"]);
    expect([blocks("main"), blocks("dev")]).toEqual([true, true]);

    // Nothing is left to wait for.
    const reads = vi.mocked(readRepoBranchRules).mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(3 * REREAD_MS));
    expect(readRepoBranchRules).toHaveBeenCalledTimes(reads);
  });

  it.each([
    ["that the draft was started from", BROKEN],
    ["that broke later", WHOLE],
  ])("stays through a save over a file %s", async (_label, first) => {
    const user = userEvent.setup();
    disk = first;
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main"]));
    await promote(user, "staging");
    disk = BROKEN;
    await reread();
    await waitFor(() => expect(note()).toBe(noteOf(WHERE)));
    let refuse: () => void = nothing;
    vi.mocked(readRepoBranchRules).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          refuse = () => resolve(disk);
        }),
    );
    const before = retry();
    await save(user);
    await settle();
    expect(client.isMutating()).toBe(1);
    expect(note()).toBe(noteOf(WHERE));
    await act(async () => refuse());
    await expectRefused(1, notValid(WHERE));
    await settle();
    expect(note()).toBe(noteOf(WHERE));
    expect(retry()).toBe(before);
    expect(disk).toBe(BROKEN);
  });

  it("isn't taken for repaired by a file that is empty for a moment", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await showNote(user);
    disk = "";
    await act(() => vi.advanceTimersByTimeAsync(REREAD_MS + 100));
    disk = fileWith(protection("main"), protection("dev"));
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    await waitFor(() => expect(note()).toBeNull());
    expect(patterns()).toEqual(["main", "dev"]);

    // One that stays away holds no rules.
    disk = null;
    await act(async () => {
      void client.invalidateQueries({
        queryKey: sharedBranchRulesOptions(REPO).queryKey,
      });
      await vi.advanceTimersByTimeAsync(1_000);
    });
    await waitFor(() => expect(cached()).toEqual([]));
    const reads = vi.mocked(readRepoBranchRules).mock.calls.length;
    await reread();
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(readRepoBranchRules).toHaveBeenCalledTimes(reads + 1);
  });

  it("keeps an edit in its row though its text is the old one for a moment", async () => {
    const list = (...promotionBranches: unknown[]) =>
      JSON.stringify({ promotionBranches });
    disk = list(null, "qa");
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() => expect(promotions()).toEqual(["qa"]));
    const field = screen.getByPlaceholderText("staging");
    await user.type(field, "{Backspace}");
    disk = list("rc", "qa");
    await user.click(retry());
    await waitFor(() => expect(note()).toBeNull());
    await user.type(field, "a-2");
    expect(promotions()).toEqual(["qa-2"]);
    await save(user);
    await expectRefused(1, MISMATCH);
  });

  it("still goes by itself after a save that was refused", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await showNote(user);
    await promote(user, "staging");
    await save(user);
    await expectRefused(1, notValid(WHERE));
    expect(note()).toBe(noteOf(WHERE));
    disk = WHOLE;
    await act(() => vi.advanceTimersByTimeAsync(REREAD_MS + 100));
    await waitFor(() => expect(note()).toBeNull());
    expect(promotions()).toEqual(["staging"]);
  });

  it("isn't on the Personal tab", async () => {
    const user = userEvent.setup();
    await showNote(user);
    await user.click(screen.getByRole("button", { name: "Personal" }));
    expect(note()).toBeNull();
    expect(screen.getByText("After merging")).toBeInTheDocument();
  });

  it("is gone from the rules that a later save falls back to", async () => {
    const user = userEvent.setup();
    await showNote(user);
    await promote(user, "staging");
    disk = WHOLE;
    let land: () => void = nothing;
    vi.mocked(writeRepoBranchRules).mockImplementationOnce(
      (_repo, contents) =>
        new Promise((resolve) => {
          land = () => {
            disk = contents;
            resolve();
          };
        }),
    );
    await save(user);
    await waitFor(() => expect(writeRepoBranchRules).toHaveBeenCalledTimes(1));
    cleanup();
    // A second save waits for the first, and is refused over a file that breaks then.
    mount();
    await showShared(user);
    await waitFor(() => expect(promotions()).toEqual(["staging"]));
    await promote(user, "qa");
    await save(user);
    vi.mocked(readRepoBranchRules).mockImplementationOnce(async () => MARKERS);
    // Its re-read, held so that the rules it falls back to stay on screen.
    let answer: () => void = nothing;
    vi.mocked(readRepoBranchRules).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve(disk);
        }),
    );
    expect(note()).toBe(noteOf(WHERE));
    await act(async () => land());
    await waitFor(() => expect(note()).toBeNull());
    await act(async () => answer());
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
  });
});

describe("a protection copied by hand, id included", () => {
  async function showCopies(user: User) {
    disk = fileWith(protection("main", "a"), protection("dev", "a"));
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main", "dev"]));
  }

  it("is edited alone, and saved with an id of its own", async () => {
    const user = userEvent.setup();
    await showCopies(user);
    await user.type(screen.getAllByPlaceholderText("main")[1], "/*");
    await user.click(
      screen.getAllByRole("checkbox", { name: "Require pull request" })[0],
    );
    expect(patterns()).toEqual(["main", "dev/*"]);
    await save(user);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(toast.error).not.toHaveBeenCalled();
    const saved = onDisk().protections;
    expect(saved).toMatchObject([
      { id: "a", pattern: "main", requirePr: true },
      { pattern: "dev/*", requirePr: false },
    ]);
    expect(saved[1].id).not.toBe("a");
  });

  it("is removed alone", async () => {
    const user = userEvent.setup();
    await showCopies(user);
    await user.click(screen.getAllByRole("button", { name: "Remove" })[1]);
    expect(patterns()).toEqual(["main"]);
  });
});

describe("an edit made while a save runs", () => {
  /** The saves that still run, oldest first. */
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
    vi.mocked(saveBranchRules).mockImplementation(
      (_repo, config) =>
        new Promise<void>((resolve) => {
          land.push(() => {
            vi.mocked(loadBranchRules).mockResolvedValue(config);
            resolve();
          });
        }),
    );
  });

  it.each([
    ["Shared with repository", "Save to repository", () => onDisk()],
    [
      "Personal",
      "Save changes",
      () => vi.mocked(saveBranchRules).mock.lastCall?.[1],
    ],
  ])("on %s stays, and the next save takes it", async (tab, name, stored) => {
    const user = userEvent.setup();
    mount();
    await user.click(screen.getByRole("button", { name: tab }));
    await screen.findByText("Promotion branches");
    await promote(user, "staging");
    const press = () => user.click(screen.getByRole("button", { name }));
    await press();
    await waitFor(() => expect(land).toHaveLength(1));
    await promote(user, "qa");
    const field = screen.getAllByPlaceholderText("staging")[1];

    await act(async () => land[0]());
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    // The settle's own re-read brings the saved rules.
    await settle();
    expect(promotions()).toEqual(["staging", "qa"]);
    expect(field).toHaveFocus();

    await press();
    await waitFor(() => expect(land).toHaveLength(2));
    await act(async () => land[1]());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(stored()?.promotionBranches).toEqual(["staging", "qa"]);
    expect(toast.success).toHaveBeenCalledTimes(2);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([
    ["Shared with repository", "Save to repository"],
    ["Personal", "Save changes"],
  ])("on %s stays when it undoes what is being saved", async (tab, name) => {
    vi.mocked(loadBranchRules).mockResolvedValue({
      ...EMPTY_BRANCH_RULES,
      protections: [
        { ...protection("main"), id: "a", allowedMergeMethods: ["squash"] },
      ],
    });
    const user = userEvent.setup();
    mount();
    await user.click(screen.getByRole("button", { name: tab }));
    const box = await screen.findByRole("checkbox", { name: "Block deletion" });
    expect(box).toBeChecked();
    const field = screen.getAllByPlaceholderText("main")[0];
    await user.type(field, "{Backspace}");
    await user.click(box);
    await user.click(screen.getByRole("button", { name }));
    await waitFor(() => expect(land).toHaveLength(1));
    await user.click(box);
    await user.type(field, "n-2");
    expect(field).toHaveValue("main-2");
    await act(async () => land[0]());
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    await settle();
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(field).toHaveValue("main-2");
    expect(box).toBeChecked();
  });

  it("that was taken back lets the dialog close", async () => {
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main"]));
    await promote(user, "staging");
    await save(user);
    await waitFor(() => expect(land).toHaveLength(1));
    await user.type(screen.getByPlaceholderText("staging"), "x{Backspace}");
    await act(async () => land[0]());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

it("a merge method ticked back is no edit, whatever order the file lists them in", async () => {
  const listed = ["rebase", "merge", "squash"];
  disk = fileWith({ ...protection("main", "a"), allowedMergeMethods: listed });
  const user = userEvent.setup();
  mount();
  await showShared(user);
  const box = await screen.findByRole("checkbox", { name: "Squash" });
  await user.click(box);
  expect(held()).toBe(false);
  await user.click(box);
  expect(held()).toBe(true);
});

it("a refused personal save falls back to the rules of one that landed before it", async () => {
  const answers: { land: () => void; refuse: () => void }[] = [];
  vi.mocked(saveBranchRules).mockImplementation(
    () =>
      new Promise<void>((resolve, reject) => {
        answers.push({
          land: resolve,
          refuse: () => reject(new Error("Disk full")),
        });
      }),
  );
  const user = userEvent.setup();
  for (const [i, name] of ["staging", "qa"].entries()) {
    const page = mount();
    await screen.findByText("Promotion branches");
    await waitFor(() =>
      expect(screen.queryAllByPlaceholderText("staging")).toHaveLength(i),
    );
    await promote(user, name);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(answers).toHaveLength(i + 1));
    page.unmount();
  }

  vi.mocked(loadBranchRules).mockRejectedValue(new Error("Locked"));
  await act(async () => answers[0].land());
  await act(async () => answers[1].refuse());
  await waitFor(() =>
    expect(client.isMutating() + client.isFetching()).toBe(0),
  );
  expect(
    effectiveBranchRulesNow(client, REPO).config.promotionBranches,
  ).toEqual(["staging"]);
});

/** The Shared tab's first read, in the two states that seed no draft. */
const UNSEEDED: [string, () => void, () => Promise<unknown>][] = [
  [
    "still waits for its rules",
    () =>
      vi
        .mocked(readRepoBranchRules)
        .mockImplementation(() => new Promise(nothing)),
    () => waitFor(() => expect(screen.queryByText("After merging")).toBeNull()),
  ],
  [
    "can't read its rules",
    () => {
      disk = MARKERS;
    },
    () => screen.findByText("Couldn't load branch rules."),
  ],
];

it.each(UNSEEDED)(
  "a personal save leaves the dialog open on a Shared tab that %s",
  async (_label, arrange, shows) => {
    arrange();
    let land: () => void = nothing;
    vi.mocked(saveBranchRules).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          land = resolve;
        }),
    );
    const user = userEvent.setup();
    mount();
    await screen.findByText(/^No protected branches/);
    await promote(user, "staging");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saveBranchRules).toHaveBeenCalledTimes(1));
    await showShared(user);
    await shows();
    await act(async () => land());
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    await settle();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(saveButton()).toBeInTheDocument();
  },
);

describe.each(UNSEEDED)(
  "a personal save answered after a visit to a Shared tab that %s",
  (_label, arrange, shows) => {
    let answer: { land: () => void; refuse: () => void };
    async function saveAndReturn() {
      arrange();
      vi.mocked(saveBranchRules).mockImplementation(
        () =>
          new Promise<void>((resolve, reject) => {
            answer = {
              land: resolve,
              refuse: () => reject(new Error("Disk full")),
            };
          }),
      );
      const user = userEvent.setup();
      mount();
      await screen.findByText(/^No protected branches/);
      await promote(user, "staging");
      await user.click(screen.getByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(saveBranchRules).toHaveBeenCalledTimes(1));
      await showShared(user);
      await shows();
      await user.click(screen.getByRole("button", { name: "Personal" }));
      await waitFor(() => expect(promotions()).toEqual(["staging"]));
    }

    it("closes the dialog when it lands", async () => {
      await saveAndReturn();
      await act(async () => answer.land());
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(toast.success).toHaveBeenCalledTimes(1);
    });

    it("says that the changes are still here when it is refused", async () => {
      await saveAndReturn();
      await act(async () => answer.refuse());
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          "Couldn't save branch rules: Disk full",
          expect.objectContaining({
            description: "Your changes are still here. Save again to retry.",
          }),
        ),
      );
      expect(promotions()).toEqual(["staging"]);
    });
  },
);

/** The Personal tab's first read, in the two states that seed no draft. */
const PERSONAL_UNSEEDED: [string, () => void][] = [
  [
    "still waits for its rules",
    () =>
      vi.mocked(loadBranchRules).mockImplementation(() => new Promise(nothing)),
  ],
  [
    "can't read its rules",
    () => vi.mocked(loadBranchRules).mockRejectedValue(new Error("Locked")),
  ],
];

describe("a save that lands behind a tab without rules", () => {
  /** The saves that still run, oldest first. */
  let land: (() => void)[];
  beforeEach(() => {
    land = [];
    vi.mocked(writeRepoBranchRules).mockImplementation(
      (repo, contents) =>
        new Promise<void>((resolve) => {
          land.push(() => {
            if (repo === OTHER) otherDisk = contents;
            else disk = contents;
            resolve();
          });
        }),
    );
    vi.mocked(saveBranchRules).mockImplementation(
      (_repo, config) =>
        new Promise<void>((resolve) => {
          land.push(() => {
            vi.mocked(loadBranchRules).mockResolvedValue(config);
            resolve();
          });
        }),
    );
  });
  const showPersonal = (user: User) =>
    user.click(screen.getByRole("button", { name: "Personal" }));
  /** Lands save number `nth`, with the re-read that follows it. */
  async function landSave(nth: number) {
    await waitFor(() => expect(land).toHaveLength(nth));
    await act(async () => land[nth - 1]());
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(nth));
    await settle();
  }
  /** Starts the save of a promotion branch on the Shared tab. */
  async function startShared(arrange: () => void = nothing) {
    arrange();
    const user = userEvent.setup();
    const page = mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main"]));
    await promote(user, "staging");
    await save(user);
    await waitFor(() => expect(land).toHaveLength(1));
    return { user, page };
  }

  describe.each(PERSONAL_UNSEEDED)(
    "a Personal tab that %s",
    (_label, arrange) => {
      it.each([
        ["unchanged", ["staging"]],
        ["changed", ["staging", "live"]],
      ])(
        "leaves the %s draft ready for the next save",
        async (_state, kept) => {
          const { user } = await startShared(arrange);
          for (const name of kept.slice(1)) await promote(user, name);
          await showPersonal(user);
          expect(screen.queryByText("After merging")).toBeNull();
          await landSave(1);
          expect(screen.getByRole("dialog")).toBeInTheDocument();

          await showShared(user);
          await waitFor(() => expect(promotions()).toEqual(kept));
          await promote(user, "qa");
          await save(user);
          await landSave(2);
          expect(screen.queryByRole("dialog")).toBeNull();
          expect(onDisk().promotionBranches).toEqual([...kept, "qa"]);
          expect(toast.error).not.toHaveBeenCalled();
        },
      );
    },
  );

  it.each([
    ["nobody touched", ""],
    ["got an edit that was undone", "x{Backspace}"],
  ])("a draft that %s follows the file on return", async (_label, keys) => {
    const { user } = await startShared(PERSONAL_UNSEEDED[0][1]);
    if (keys) await user.type(screen.getByPlaceholderText("staging"), keys);
    await showPersonal(user);
    await landSave(1);
    const { promotionBranches } = onDisk();
    disk = JSON.stringify({ ...JSON.parse(REPAIRED), promotionBranches });
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main", "release/*"]));
    expect(promotions()).toEqual(["staging"]);
    expect(held()).toBe(true);
  });

  it.each(UNSEEDED)(
    "a personal draft follows its rules after a Shared tab that %s",
    async (_label, arrange, shows) => {
      arrange();
      const user = userEvent.setup();
      mount();
      await screen.findByText(/^No protected branches/);
      await promote(user, "staging");
      await user.click(screen.getByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(land).toHaveLength(1));
      await showShared(user);
      await shows();
      await landSave(1);
      expect(screen.getByRole("dialog")).toBeInTheDocument();
      await showPersonal(user);
      await waitFor(() => expect(promotions()).toEqual(["staging"]));

      vi.mocked(loadBranchRules).mockResolvedValue({
        ...EMPTY_BRANCH_RULES,
        promotionBranches: ["staging", "qa"],
      });
      await act(() =>
        client.invalidateQueries({
          queryKey: branchRulesOptions(REPO).queryKey,
        }),
      );
      await waitFor(() => expect(promotions()).toEqual(["staging", "qa"]));
    },
  );

  it("leaves another repository's draft on its own rules", async () => {
    otherDisk = fileWith(protection("trunk", "t"));
    const { user, page } = await startShared();
    // The store still names the first repository, so only the session tells them apart.
    page.rerender(<Harness repo={OTHER} />);
    await waitFor(() => expect(patterns()).toEqual(["trunk"]));
    await promote(user, "live");
    await landSave(1);

    await save(user);
    await landSave(2);
    expect(JSON.parse(otherDisk ?? "null")).toMatchObject({
      protections: [{ pattern: "trunk" }],
      promotionBranches: ["live"],
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("closes nothing once the app shows another repository", async () => {
    await startShared();
    // The store moves first; the dialog's own repository follows with the render.
    act(() => useUiStore.setState({ repoPath: OTHER, repoName: "other" }));
    await landSave(1);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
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
  beforeEach(() => {
    vi.mocked(forgeStatus).mockResolvedValue({
      provider: "github",
      installed: true,
      authenticated: true,
      repo: "o/r",
      implemented: { repoActions: true },
    } as unknown as ForgeStatus);
  });
  async function startImport(user: User) {
    vi.mocked(ghBranchProtections).mockReturnValue(
      new Promise((resolve, reject) => {
        answer = { resolve, reject };
      }),
    );
    mount();
    await user.click(
      await screen.findByRole("button", { name: "Import from GitHub" }),
    );
  }

  it("keeps what a newer GitDesktop wrote into the rule it replaces", async () => {
    const [main] = JSON.parse(MAIN).protections;
    const listed = [...main.allowedMergeMethods, "queue"];
    disk = JSON.stringify({
      protections: [{ ...main, label: "Main", allowedMergeMethods: listed }],
    });
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main"]));
    vi.mocked(ghBranchProtections).mockResolvedValue([
      {
        pattern: "main",
        allowsDeletions: true,
        allowsForcePushes: false,
        requiresApprovingReviews: true,
        requiresLinearHistory: true,
      } as GhBranchProtection,
    ]);
    await user.click(
      await screen.findByRole("button", { name: "Import from GitHub" }),
    );
    await waitFor(() => expect(held()).toBe(false));
    await save(user);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onDisk().protections).toEqual([
      {
        id: "a",
        label: "Main",
        pattern: "main",
        blockDeletion: false,
        blockForcePush: true,
        requirePr: true,
        allowedMergeMethods: ["squash", "rebase", "queue"],
      },
    ]);
  });

  it("leaves every other rule, two for the same branch included", async () => {
    const twins = [
      protection("release/*", "a"),
      {
        ...protection("release/*", "b"),
        blockDeletion: false,
        requirePr: true,
      },
    ];
    disk = JSON.stringify({ protections: twins });
    vi.mocked(ghBranchProtections).mockResolvedValue([FROM_GITHUB]);
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toHaveLength(2));
    await user.click(
      await screen.findByRole("button", { name: "Import from GitHub" }),
    );
    await waitFor(() =>
      expect(patterns()).toEqual(["release/*", "release/*", "live"]),
    );
    await save(user);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onDisk().protections.slice(0, 2)).toEqual(twins);
  });

  it("adds its rules to the draft that asked for them", async () => {
    const user = userEvent.setup();
    await startImport(user);
    answer.resolve([FROM_GITHUB]);
    await waitFor(() => expect(patterns()).toEqual(["live"]));
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it("that answers while a save runs keeps the dialog open with its rules", async () => {
    let land: () => void = nothing;
    vi.mocked(saveBranchRules).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          land = resolve;
        }),
    );
    const user = userEvent.setup();
    await startImport(user);
    await promote(user, "staging");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(saveBranchRules).toHaveBeenCalledTimes(1));
    await act(async () => answer.resolve([FROM_GITHUB]));
    await waitFor(() => expect(patterns()).toEqual(["live"]));
    await act(async () => land());
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
    await settle();
    expect(patterns()).toEqual(["live"]);
    expect(promotions()).toEqual(["staging"]);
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

  it.each(UNSEEDED)(
    "still adds its rules after a visit to a Shared tab that %s",
    async (_label, arrange, shows) => {
      arrange();
      const user = userEvent.setup();
      await startImport(user);
      await showShared(user);
      await shows();
      await user.click(screen.getByRole("button", { name: "Personal" }));
      await screen.findByText(/^No protected branches/);
      await act(async () => answer.resolve([FROM_GITHUB]));
      await waitFor(() => expect(patterns()).toEqual(["live"]));
      expect(toast.success).toHaveBeenCalledTimes(1);
    },
  );

  it.each(UNSEEDED)(
    "adds nothing after a switch to a Shared tab that %s",
    async (_label, arrange, shows) => {
      arrange();
      const user = userEvent.setup();
      await startImport(user);
      await showShared(user);
      await shows();
      await act(async () => answer.resolve([FROM_GITHUB]));
      await settle();
      for (const shown of [toast.success, toast.info, toast.error])
        expect(shown).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Personal" }));
      await screen.findByText(/^No protected branches/);
      expect(
        screen.getByRole("button", { name: "Import from GitHub" }),
      ).toBeEnabled();
    },
  );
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

  it("stands in for rules read before too, through every re-read", async () => {
    await client.prefetchQuery(sharedBranchRulesOptions(REPO));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    disk = MARKERS;
    mount();
    await showShared(user);
    await screen.findByText("Couldn't load branch rules.");
    const retry = screen.getByRole("button", { name: "Retry" });
    const expectStandIn = () => {
      // The same node: the form never came back in between.
      expect(screen.getByRole("button", { name: "Retry" })).toBe(retry);
      expect(screen.queryByText("Protected branches")).toBeNull();
      expect(held()).toBe(true);
      expect(saveButton()).toHaveAccessibleDescription(
        "Couldn't load branch rules",
      );
      expect(
        effectiveBranchRulesNow(client, REPO).config.protections,
      ).toMatchObject([{ pattern: "main" }]);
    };
    expectStandIn();

    let answer: () => void = nothing;
    vi.mocked(readRepoBranchRules).mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = () => resolve(disk);
        }),
    );
    const reads = () => vi.mocked(readRepoBranchRules).mock.calls.length;
    for (const again of [
      () => act(() => vi.advanceTimersByTimeAsync(REREAD_MS + 100)),
      () => user.click(retry),
    ]) {
      const before = reads();
      await again();
      await waitFor(() => expect(reads()).toBe(before + 1));
      expectStandIn();
      await act(async () => {
        answer();
        await vi.advanceTimersByTimeAsync(50);
      });
      expectStandIn();
    }

    expect(retry).toHaveFocus();
    disk = REPAIRED;
    await user.click(retry);
    await act(async () => answer());
    await waitFor(() => expect(patterns()).toEqual(["main", "release/*"]));
    expect(screen.queryByText("Couldn't load branch rules.")).toBeNull();
    // Retry left with its focus, which the dialog's body took over.
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
    expect(document.activeElement).toContainElement(
      screen.getByText("Protected branches"),
    );
  });

  it.each([
    ["at the last read", 0],
    ["at the first try of the same read", 1],
  ])(
    "isn't taken for one without rules while it is empty, when it couldn't be read %s",
    async (_label, retry) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      client = new QueryClient({
        defaultOptions: { queries: { retry, retryDelay: REREAD_MS } },
      });
      const { queryKey } = sharedBranchRulesOptions(REPO);
      const state = () => client.getQueryState(queryKey);
      disk = retry ? MARKERS : null;
      mount();
      if (retry)
        await waitFor(() => expect(state()?.fetchFailureCount).toBe(1));
      else {
        await waitFor(() => expect(cached()).toEqual([]));
        disk = MARKERS;
        await reread();
        await waitFor(() => expect(state()?.status).toBe("error"));
      }
      disk = "";
      await act(() => vi.advanceTimersByTimeAsync(REREAD_MS + 100));
      disk = MAIN;
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(cached()).toEqual(["main"]);
    },
  );

  it("stands above an edited draft until the file reads again", async () => {
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main"]));
    await promote(user, "staging");
    const field = screen.getByPlaceholderText("staging");
    const expectForm = () => {
      expect(screen.getByPlaceholderText("staging")).toBe(field);
      expect(field).toHaveValue("staging");
      expect(patterns()).toEqual(["main"]);
      expect(held()).toBe(false);
    };
    disk = MARKERS;
    for (let i = 0; i < 2; i += 1) {
      await reread();
      const message = await screen.findByText("Couldn't load branch rules.");
      expect(
        message.compareDocumentPosition(field) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(field).toHaveFocus();
      expectForm();
    }

    disk = MAIN;
    await reread();
    await waitFor(() =>
      expect(screen.queryByText("Couldn't load branch rules.")).toBeNull(),
    );
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(field).toHaveFocus();
    expectForm();
  });

  it("leaves a form alone whose text is the file's for a moment", async () => {
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main"]));
    const field = screen.getByPlaceholderText("main");
    await user.type(field, "{Backspace}");
    disk = MARKERS;
    await reread();
    await screen.findByText("Couldn't load branch rules.");
    await user.type(field, "n-2");
    expect(field).toHaveFocus();
    expect(field).toHaveValue("main-2");
  });

  it("hands the focus of a Retry above an edited draft to the dialog", async () => {
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() => expect(patterns()).toEqual(["main"]));
    await promote(user, "staging");
    disk = MARKERS;
    await reread();
    const retry = await screen.findByRole("button", { name: "Retry" });
    disk = MAIN;
    await user.click(retry);
    await waitFor(() => expect(retry).not.toBeInTheDocument());
    expect(promotions()).toEqual(["staging"]);
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
    expect(document.activeElement).toContainElement(
      screen.getByText("Protected branches"),
    );
  });

  it("leaves the Personal tab's form on screen", async () => {
    await client.prefetchQuery(sharedBranchRulesOptions(REPO));
    disk = MARKERS;
    mount();
    await screen.findByText(/^No protected branches/);
    await reread();
    await settle();
    expect(screen.queryByText("Couldn't load branch rules.")).toBeNull();
    expect(screen.getByText("After merging")).toBeInTheDocument();
  });

  const blocked = (pattern: unknown) => ({ pattern, blockDeletion: true });
  it.each([
    [
      "a number for the name pattern",
      {
        naming: { enabled: true, pattern: 5 },
        protections: [blocked("release")],
      },
      ["release"],
      "naming.pattern isn't text",
    ],
    [
      "a list before a valid pattern",
      { protections: [blocked(["main"]), blocked("release")] },
      ["", "release"],
      "protections[0].pattern isn't text",
    ],
    [
      "a number after a valid pattern",
      { protections: [blocked("release"), blocked(5)] },
      ["release", ""],
      "protections[1].pattern isn't text",
    ],
    [
      "text in place of a protection",
      { protections: ["main", blocked("release")] },
      ["release"],
      "protections[0] isn't an object",
    ],
    [
      "null in place of a protection",
      { protections: [null, blocked("release")] },
      ["release"],
      "protections[0] isn't an object",
    ],
    [
      "text for the promotion branches",
      { protections: [blocked("release")], promotionBranches: "staging" },
      ["release"],
      "promotionBranches isn't a list",
    ],
  ])(
    "keeps the other rules in force over %s, and says so before a save",
    async (_label, file, rows, where) => {
      const raw = JSON.stringify(file);
      disk = raw;
      const user = userEvent.setup();
      mount();
      await showShared(user);
      await waitFor(() => expect(patterns()).toEqual(rows));
      await waitFor(() => expect(note()).toBe(noteOf(where)));
      expect(screen.queryByText("Couldn't load branch rules.")).toBeNull();
      const { config } = effectiveBranchRulesNow(client, REPO);
      expect(isDeletionBlocked(config, "release")).toBe(true);
      expect(isDeletionBlocked(config, "main")).toBe(false);
      expect(namingRequirement(config)).toBeNull();

      await promote(user, "staging");
      await save(user);
      await expectRefused(1, notValid(where));
      expect(disk).toBe(raw);
      expect(note()).toBe(noteOf(where));

      await close(user);
      await reopen(user);
      await waitFor(() => expect(patterns()).toEqual(rows));
      // An untouched draft follows the repaired file, and saves again.
      disk = REPAIRED;
      await user.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(patterns()).toEqual(["main", "release/*"]));
      expect(note()).toBeNull();
      // Retry left with its focus, which the dialog's body took over.
      expect(document.activeElement).toHaveAttribute("tabindex", "-1");
      await promote(user, "qa");
      await save(user);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(onDisk().promotionBranches).toEqual(["qa"]);
      expect(toast.error).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps the name rule and the promotion branches over protections of another shape", async () => {
    disk = JSON.stringify({
      naming: { enabled: true, pattern: "x/*" },
      protections: { pattern: "main" },
      promotionBranches: ["staging"],
    });
    const user = userEvent.setup();
    mount();
    await showShared(user);
    await waitFor(() =>
      expect(note()).toBe(noteOf("protections isn't a list")),
    );
    expect(promotions()).toEqual(["staging"]);
    const { config } = effectiveBranchRulesNow(client, REPO);
    expect(namingRequirement(config)).toBe('Branch names must match "x/*"');
    expect(isPromotionBranch(config, "staging")).toBe(true);
    expect(config.protections).toEqual([]);
  });

  it("leaves the personal name rule in force over a broken shared pattern", async () => {
    vi.mocked(loadBranchRules).mockResolvedValue({
      ...EMPTY_BRANCH_RULES,
      naming: { enabled: true, pattern: "feature/*", hint: "" },
    });
    const required = async (pattern: unknown) => {
      disk = JSON.stringify({ naming: { enabled: true, pattern } });
      await client.fetchQuery(branchRulesOptions(REPO));
      await client.fetchQuery({
        ...sharedBranchRulesOptions(REPO),
        staleTime: 0,
      });
      return namingRequirement(effectiveBranchRulesNow(client, REPO).config);
    };
    expect(await required(5)).toBe('Branch names must match "feature/*"');
    // An empty one is the file's own choice, and still wins.
    expect(await required("")).toBeNull();
  });

  it.each([
    [
      "a number for the name pattern and the hint, with naming off",
      {
        naming: { enabled: false, pattern: 5, hint: 5 },
        protections: [blocked("release")],
      },
    ],
    [
      "null for a protection's pattern",
      { protections: [blocked(null), blocked("release")] },
    ],
  ])("blocks a deletion on a first read beside %s", async (_label, file) => {
    disk = JSON.stringify(file);
    await client.fetchQuery(sharedBranchRulesOptions(REPO));
    const { config } = effectiveBranchRulesNow(client, REPO);
    expect(isDeletionBlocked(config, "release")).toBe(true);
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
