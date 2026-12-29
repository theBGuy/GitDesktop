import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type StashReapplyRecovery,
  type StashReapplyRequest,
  useStashReapplyRecovery,
} from "@/features/repository/useStashReapplyRecovery";
import {
  type AutostashOutcome,
  gitMergeAutostash,
  gitPullAutostash,
} from "@/lib/git/api";
import { AUTOSTASH_WRITES_FAMILY } from "@/lib/git/queries";
import { loadSettings, saveSettingsMerged } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import { unmockedCommands } from "./setup";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { info: vi.fn(), success: vi.fn() }),
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsMerged: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitMergeAutostash: vi.fn(),
  gitPullAutostash: vi.fn(),
}));

const REPO = "C:/repo";
const OTHER_REPO = "C:/other";
const REAPPLIED = { kind: "reapplied" } as AutostashOutcome;
const SPEC = {
  operationLabel: "update",
  detail: "main",
  reappliedMessage: "Updated and reapplied.",
  plainMessage: "Updated.",
  run: { op: "merge", ref: "main" },
} satisfies StashReapplyRequest;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((r, j) => {
    resolve = r;
    reject = j;
  });
  return { promise, resolve, reject };
}

let client: QueryClient;
let recovery: StashReapplyRecovery;
function Host({ repo }: { repo: string }) {
  recovery = useStashReapplyRecovery(repo);
  return recovery.dialog;
}

const settle = () => act(() => new Promise((r) => setTimeout(r, 30)));

async function mount() {
  const ui = (repo: string) => (
    <QueryClientProvider client={client}>
      <Host repo={repo} />
    </QueryClientProvider>
  );
  const view = render(ui(REPO));
  await waitFor(() =>
    expect(client.getQueryData(settingsKeys.settings)).toBeDefined(),
  );
  // The read has answered; this lets the render that shows it land.
  await settle();
  /** The same mounted surface over another repository. */
  return (repo: string) => {
    act(() => useUiStore.setState({ repoPath: repo }));
    view.rerender(ui(repo));
  };
}
const button = (name: string | RegExp) => screen.getByRole("button", { name });
/** Its name gains the spinner's while a check or a run is under way. */
const CONFIRM = /Stash and reapply$/;
const press = (name: string | RegExp) => act(async () => button(name).click());
/** Compounds started so far, settled ones included. */
const started = () =>
  client.getMutationCache().findAll({ mutationKey: [AUTOSTASH_WRITES_FAMILY] })
    .length;

beforeEach(() => {
  vi.clearAllMocks();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  useUiStore.setState({ repoPath: REPO });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(gitMergeAutostash).mockResolvedValue(REAPPLIED);
  vi.mocked(gitPullAutostash).mockResolvedValue(REAPPLIED);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("a stash-and-reapply request with a check of its own", () => {
  it("is asked at Confirm, holds as a run does, and lets the run go on", async () => {
    const answer = deferred<boolean>();
    const mayStillRun = vi.fn(() => answer.promise);
    await mount();
    act(() => recovery.begin({ ...SPEC, mayStillRun }));
    expect(mayStillRun).not.toHaveBeenCalled();
    await press(CONFIRM);
    expect(mayStillRun).toHaveBeenCalledTimes(1);
    expect(recovery.pending).toBe(true);
    expect(recovery.running).toBe(false);
    expect(button(CONFIRM)).toHaveAttribute("aria-disabled", "true");
    await settle();
    expect(gitMergeAutostash).not.toHaveBeenCalled();

    const compound = deferred<AutostashOutcome>();
    vi.mocked(gitMergeAutostash).mockReturnValue(compound.promise);
    // Every render from the answer to the compound's end reads as pending.
    const seen: boolean[] = [];
    const stop = client
      .getMutationCache()
      .subscribe(() => seen.push(recovery.pending));
    await act(async () => answer.resolve(true));
    await waitFor(() => expect(recovery.running).toBe(true));
    expect(recovery.pending).toBe(true);
    stop();
    expect(seen).not.toContain(false);
    expect(gitMergeAutostash).toHaveBeenCalledWith(REPO, "main", undefined);
    await act(async () => compound.resolve(REAPPLIED));
    await waitFor(() => expect(recovery.pending).toBe(false));
    expect(toast.success).toHaveBeenCalledWith("Updated and reapplied.");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("two confirms before a render ask once, run once and save the preference once", async () => {
    const answer = deferred<boolean>();
    const mayStillRun = vi.fn(() => answer.promise);
    vi.mocked(saveSettingsMerged).mockResolvedValue(DEFAULT_SETTINGS);
    await mount();
    act(() => recovery.begin({ ...SPEC, mayStillRun }));
    await act(async () => screen.getByRole("checkbox").click());
    const confirm = button(CONFIRM);
    await act(async () => {
      confirm.click();
      confirm.click();
    });
    await act(async () => answer.resolve(true));
    await settle();
    expect(mayStillRun).toHaveBeenCalledTimes(1);
    expect(saveSettingsMerged).toHaveBeenCalledTimes(1);
    expect(gitMergeAutostash).toHaveBeenCalledTimes(1);
  });

  it.each(["false", "a rejection"])(
    "%s runs nothing, closes the prompt and frees the surface",
    async (kind) => {
      const unread = new Error("store unreadable");
      const mayStillRun = () =>
        kind === "false" ? Promise.resolve(false) : Promise.reject(unread);
      await mount();
      act(() => recovery.begin({ ...SPEC, mayStillRun }));
      await press(CONFIRM);
      await waitFor(() => expect(recovery.pending).toBe(false));
      expect(started()).toBe(0);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      if (kind === "false") expect(toastError).not.toHaveBeenCalled();
      else expect(vi.mocked(toastError).mock.calls).toEqual([[unread]]);
      // The next request is served as usual.
      act(() => recovery.begin(SPEC));
      await press(CONFIRM);
      expect(gitMergeAutostash).toHaveBeenCalledTimes(1);
    },
  );

  it("a Cancel while it is asked runs nothing", async () => {
    const answer = deferred<boolean>();
    await mount();
    act(() => recovery.begin({ ...SPEC, mayStillRun: () => answer.promise }));
    await press(CONFIRM);
    await press("Cancel");
    await act(async () => answer.resolve(true));
    await settle();
    expect(started()).toBe(0);
    expect(toastError).not.toHaveBeenCalled();
    expect(recovery.pending).toBe(false);
  });

  it.each([
    ["Enter", "{Enter}", true],
    ["Space", " ", true],
    ["Escape", "{Escape}", false],
  ])(
    "%s on the held Confirm, which keeps its focus, starts nothing",
    async (_name, key, open) => {
      const answer = deferred<boolean>();
      const mayStillRun = vi.fn(() => answer.promise);
      const user = userEvent.setup();
      await mount();
      act(() => recovery.begin({ ...SPEC, mayStillRun }));
      await user.click(button(CONFIRM));
      // Focusable while held: a native disable takes the focus away in a browser.
      expect(button(CONFIRM)).toBeEnabled();
      expect(button(CONFIRM)).toHaveFocus();
      await user.keyboard(key);
      await settle();
      expect(mayStillRun).toHaveBeenCalledTimes(1);
      if (open) expect(screen.getByRole("dialog")).toBeInTheDocument();
      else await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await act(async () => answer.resolve(true));
      await settle();
      expect(gitMergeAutostash).toHaveBeenCalledTimes(open ? 1 : 0);
    },
  );

  it("two requests that overlap each run, and each ends only its own hold", async () => {
    vi.mocked(loadSettings).mockResolvedValue({
      ...DEFAULT_SETTINGS,
      autoStashOnPull: true,
    });
    const answers = [deferred<boolean>(), deferred<boolean>()];
    await mount();
    act(() => {
      for (const { promise } of answers)
        recovery.begin({ ...SPEC, mayStillRun: () => promise });
    });
    await act(async () => answers[0].resolve(true));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    await settle();
    expect(gitMergeAutostash).toHaveBeenCalledTimes(1);
    expect(recovery.running).toBe(false);
    expect(recovery.pending).toBe(true);
    await act(async () => answers[1].resolve(true));
    await waitFor(() => expect(gitMergeAutostash).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(recovery.pending).toBe(false));
  });

  it("a run left behind by a repository switch holds its own prompt, not the next repository's", async () => {
    const compound = deferred<AutostashOutcome>();
    vi.mocked(gitMergeAutostash).mockReturnValueOnce(compound.promise);
    const show = await mount();
    act(() => recovery.begin({ ...SPEC, mayStillRun: async () => true }));
    await press(CONFIRM);
    await waitFor(() => expect(gitMergeAutostash).toHaveBeenCalledTimes(1));
    show(OTHER_REPO);
    // Its prompt is still up, over a run that goes on: busy, never "Didn't update".
    expect(recovery.pending).toBe(false);
    expect(button(CONFIRM)).toHaveAttribute("aria-disabled", "true");
    act(() => button(CONFIRM).click());
    expect(toast.info).not.toHaveBeenCalled();

    act(() => recovery.begin({ ...SPEC, mayStillRun: async () => true }));
    expect(button(CONFIRM)).not.toHaveAttribute("aria-disabled", "true");
    await press(CONFIRM);
    await waitFor(() =>
      expect(gitMergeAutostash).toHaveBeenLastCalledWith(
        OTHER_REPO,
        "main",
        undefined,
      ),
    );
    show(REPO);
    expect(recovery.pending).toBe(true);
    await act(async () => compound.resolve(REAPPLIED));
    await waitFor(() => expect(recovery.pending).toBe(false));
  });

  it("a connection lost while it is asked holds a pull, whose prompt stays up", async () => {
    const answer = deferred<boolean>();
    const mayStillRun = vi.fn(() => answer.promise);
    await mount();
    act(() =>
      recovery.begin({
        ...SPEC,
        run: { op: "pull", mode: "merge" },
        mayStillRun,
      }),
    );
    await press(CONFIRM);
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    act(() => void window.dispatchEvent(new Event("offline")));
    await act(async () => answer.resolve(true));
    await settle();
    expect(started()).toBe(0);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(recovery.pending).toBe(false);
    online.mockRestore();
    act(() => void window.dispatchEvent(new Event("online")));
    await press(CONFIRM);
    await waitFor(() => expect(gitPullAutostash).toHaveBeenCalledTimes(1));
    expect(mayStillRun).toHaveBeenCalledTimes(2);
  });
});

describe("a stash-and-reapply request without one", () => {
  it("starts its compound in the press itself", async () => {
    await mount();
    act(() => recovery.begin(SPEC));
    act(() => {
      button(CONFIRM).click();
      expect(started()).toBe(1);
    });
    await waitFor(() => expect(gitMergeAutostash).toHaveBeenCalledTimes(1));
    await settle();
  });

  it("starts it at once under the saved preference", async () => {
    vi.mocked(loadSettings).mockResolvedValue({
      ...DEFAULT_SETTINGS,
      autoStashOnPull: true,
    });
    await mount();
    act(() => {
      recovery.begin(SPEC);
      expect(started()).toBe(1);
    });
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(gitMergeAutostash).toHaveBeenCalledTimes(1);
  });
});
