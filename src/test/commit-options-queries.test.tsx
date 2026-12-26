import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  refreshCommitOptionsOnFocus,
  useCommitOptions,
  useSaveCommitOption,
} from "@/lib/commit-options/queries";
import {
  type CommitOptionName,
  type CommitOptions,
  loadCommitOptions,
  saveCommitOption,
} from "@/lib/commit-options/store";
import { toastComposedError } from "@/lib/toast";

const h = vi.hoisted(() => ({
  identity: vi.fn<(repo: string) => Promise<string>>(),
}));
vi.mock("@/lib/commit-options/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/commit-options/store")>()),
  loadCommitOptions: vi.fn(),
  saveCommitOption: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: (repo: string) => h.identity(repo),
}));
vi.mock("@/lib/toast", () => ({ toastComposedError: vi.fn() }));

const MAIN = "C:/repos/demo";
const LINKED = "C:/repos/demo-wt";
const OFF: CommitOptions = { signoff: false, pushAfterCommit: false };

/** What disk holds; a save writes it only when the test resolves that save. */
let disk: CommitOptions;
/** The saves started and not yet settled, in the order they started. */
let saves: { ok: () => void; fail: () => void }[];

beforeEach(() => {
  disk = { ...OFF };
  saves = [];
  h.identity.mockReset();
  h.identity.mockResolvedValue(`${MAIN}/.git`);
  vi.mocked(toastComposedError).mockReset();
  vi.mocked(loadCommitOptions).mockReset();
  vi.mocked(loadCommitOptions).mockImplementation(async () => ({ ...disk }));
  vi.mocked(saveCommitOption).mockReset();
  vi.mocked(saveCommitOption).mockImplementation(
    (_repo, name, value) =>
      new Promise<void>((resolve, reject) => {
        saves.push({
          ok: () => {
            disk = { ...disk, [name]: value };
            resolve();
          },
          fail: () => reject(new Error("disk full")),
        });
      }),
  );
});

// The unsettled-saves ledger is module-level, so no case may leave one behind.
afterEach(async () => {
  await settle(() => {
    for (const save of saves) save.ok();
  });
});

let client: QueryClient;
/** Two surfaces over one client: the main checkout's and a linked worktree's. */
function mount() {
  client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(
    () => ({
      main: useCommitOptions(MAIN),
      linked: useCommitOptions(LINKED),
      saveMain: useSaveCommitOption(MAIN),
      saveLinked: useSaveCommitOption(LINKED),
    }),
    { wrapper },
  );
  return result;
}

async function mountReady() {
  const result = mount();
  await waitFor(() => expect(result.current.main.read.status).toBe("ready"));
  return result;
}

/** Runs, then lets react-query's timer-batched notifications and the reads they
 *  start land, so an unchanged value really was left alone. */
const settle = (run: () => void) =>
  act(async () => {
    run();
    for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
  });
/** The latest read of the options failed over earlier values. */
const reReadFailed = () =>
  waitFor(() =>
    expect(
      client.getQueryState(["commit-options", `${MAIN}/.git`]),
    ).toMatchObject({ status: "error", fetchStatus: "idle" }),
  );
const never = () =>
  new Promise<CommitOptions>(() => {
    // Stays pending.
  });

describe("useCommitOptions", () => {
  it("is pending with no values until the read answers, then ready", async () => {
    let answer: (options: CommitOptions) => void = () => undefined;
    vi.mocked(loadCommitOptions).mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const result = mount();
    await waitFor(() => expect(loadCommitOptions).toHaveBeenCalled());
    expect(result.current.main.read).toEqual({
      status: "pending",
      options: null,
    });
    await settle(() => answer(OFF));
    await waitFor(() =>
      expect(result.current.main.read).toEqual({
        status: "ready",
        options: OFF,
      }),
    );
  });

  it("is failed with no values when the store can't be read, and retry reads again", async () => {
    vi.mocked(loadCommitOptions).mockRejectedValueOnce(new Error("unreadable"));
    disk = { signoff: true, pushAfterCommit: false };
    const result = mount();
    await waitFor(() => expect(result.current.main.read.status).toBe("failed"));
    expect(result.current.main.read.options).toBeNull();
    await settle(() => result.current.main.retry());
    await waitFor(() => expect(result.current.main.read.options).toEqual(disk));
  });

  it("is failed when the identity can't be resolved, never reading under another key", async () => {
    h.identity.mockRejectedValue(new Error("ipc down"));
    const result = mount();
    await waitFor(() => expect(result.current.main.read.status).toBe("failed"));
    expect(result.current.main.read.options).toBeNull();
    expect(loadCommitOptions).not.toHaveBeenCalled();
    h.identity.mockResolvedValue(`${MAIN}/.git`);
    await settle(() => result.current.main.retry());
    await waitFor(() => expect(result.current.main.read.status).toBe("ready"));
  });

  it("keeps the last known values when the re-read after a save fails", async () => {
    const result = await mountReady();
    vi.mocked(loadCommitOptions).mockRejectedValue(new Error("unreadable"));
    await settle(() => {
      void result.current.saveMain.mutateAsync({
        repo: MAIN,
        name: "signoff",
        value: true,
      });
    });
    await settle(() => saves[0].ok());
    await reReadFailed();
    expect(result.current.main.read).toEqual({
      status: "ready",
      options: { signoff: true, pushAfterCommit: false },
    });
  });

  it("reads again on retry after a failed re-read, still showing the values it had", async () => {
    disk = { signoff: true, pushAfterCommit: false };
    const result = await mountReady();
    vi.mocked(loadCommitOptions).mockRejectedValueOnce(new Error("unreadable"));
    await settle(() => refreshCommitOptionsOnFocus(client));
    await reReadFailed();
    expect(result.current.main.read).toEqual({
      status: "ready",
      options: disk,
    });
    disk = { signoff: true, pushAfterCommit: true };
    await settle(() => result.current.main.retry());
    await waitFor(() => expect(result.current.main.read.options).toEqual(disk));
  });

  it("does nothing on retry while the read is good", async () => {
    const result = await mountReady();
    const reads = vi.mocked(loadCommitOptions).mock.calls.length;
    await settle(() => result.current.main.retry());
    expect(loadCommitOptions).toHaveBeenCalledTimes(reads);
  });
});

describe("a store that can't be read", () => {
  const REREAD_MS = 5_000;
  const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const statuses: string[] = [];
  const reads = () => vi.mocked(loadCommitOptions).mock.calls.length;
  /** Reads that take a while, so that a render during one is seen. */
  const slowly = (answer: () => CommitOptions) =>
    vi.mocked(loadCommitOptions).mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 200));
      return answer();
    });
  const unreadable = (): never => {
    throw new Error("unreadable");
  };
  /** Runs two re-reads' time in small steps, noting every status shown. */
  async function throughRereads(result: ReturnType<typeof mount>) {
    statuses.length = 0;
    for (let ms = 0; ms < 2 * REREAD_MS + 1_000; ms += 50) {
      await tick(50);
      statuses.push(result.current.main.read.status);
    }
  }

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("stays failed while it is read again, then is ready by itself", async () => {
    slowly(unreadable);
    const result = mount();
    await tick(150);
    expect(result.current.main.read.status).toBe("pending");
    await tick(100);
    expect(result.current.main.read.status).toBe("failed");
    const before = reads();
    await throughRereads(result);
    expect(reads()).toBeGreaterThan(before + 1);
    expect(new Set(statuses)).toEqual(new Set(["failed"]));
    disk = { signoff: true, pushAfterCommit: false };
    slowly(() => disk);
    await tick(REREAD_MS + 500);
    expect(result.current.main.read).toEqual({
      status: "ready",
      options: disk,
    });
    const settled = reads();
    await tick(3 * REREAD_MS);
    expect(reads()).toBe(settled);
  });

  /** The first read's values on screen, and the store unreadable since. */
  async function failedOverOlder() {
    disk = { signoff: true, pushAfterCommit: false };
    const result = mount();
    await tick(10);
    expect(result.current.main.read.status).toBe("ready");
    slowly(unreadable);
    act(() => refreshCommitOptionsOnFocus(client));
    await tick(250);
    return result;
  }

  it("keeps older values, and shows newer ones by itself once it reads", async () => {
    const older = { signoff: true, pushAfterCommit: false };
    const result = await failedOverOlder();
    const before = reads();
    await throughRereads(result);
    expect(reads()).toBeGreaterThan(before + 1);
    expect(new Set(statuses)).toEqual(new Set(["ready"]));
    expect(result.current.main.read.options).toEqual(older);
    disk = { signoff: true, pushAfterCommit: true };
    slowly(() => disk);
    await tick(REREAD_MS + 500);
    expect(result.current.main.read.options).toEqual(disk);
  });

  it.each([
    ["between two re-reads", 0, 0],
    ["while one runs", REREAD_MS, 1],
  ])(
    "isn't read again over a toggle still being saved: made %s",
    async (_name, wait, running) => {
      const result = await failedOverOlder();
      await tick(wait);
      expect(client.isFetching({ queryKey: ["commit-options"] })).toBe(running);
      const before = reads();
      // Disk, as a read would show it before the save lands.
      slowly(() => disk);
      act(() => {
        void result.current.saveMain.mutateAsync({
          repo: MAIN,
          name: "signoff",
          value: false,
        });
      });
      await tick(3 * REREAD_MS);
      expect(reads()).toBe(before);
      expect(result.current.main.read.options?.signoff).toBe(false);
      act(() => saves[0].ok());
      await tick(500);
      expect(reads()).toBe(before + 1);
      expect(result.current.main.read.options?.signoff).toBe(false);
    },
  );
});

describe("the window-focus re-read", () => {
  const save = (
    result: Awaited<ReturnType<typeof mountReady>>,
    value: boolean,
  ) => {
    void result.current.saveMain.mutateAsync({
      repo: MAIN,
      name: "signoff",
      value,
    });
  };
  const focus = () => refreshCommitOptionsOnFocus(client);
  const reads = () => vi.mocked(loadCommitOptions).mock.calls.length;

  it("shows another window's change, keeping the values on screen until it answers", async () => {
    const result = await mountReady();
    let answer: (options: CommitOptions) => void = () => undefined;
    vi.mocked(loadCommitOptions).mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const before = reads();
    await settle(focus);
    expect(loadCommitOptions).toHaveBeenCalledTimes(before + 1);
    expect(result.current.main.read).toEqual({ status: "ready", options: OFF });
    disk = { signoff: true, pushAfterCommit: false };
    await settle(() => answer(disk));
    await waitFor(() => expect(result.current.main.read.options).toEqual(disk));
  });

  it("reads nothing over a toggle still being saved", async () => {
    const result = await mountReady();
    await settle(() => save(result, true));
    const before = reads();
    await settle(focus);
    expect(loadCommitOptions).toHaveBeenCalledTimes(before);
    expect(result.current.main.read.options?.signoff).toBe(true);
    await settle(() => saves[0].ok());
    await waitFor(() =>
      expect(loadCommitOptions).toHaveBeenCalledTimes(before + 1),
    );
    expect(result.current.main.read.options?.signoff).toBe(true);
  });

  it("drops its answer once an option is toggled meanwhile", async () => {
    const result = await mountReady();
    let answer: (options: CommitOptions) => void = () => undefined;
    vi.mocked(loadCommitOptions).mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    await settle(focus);
    await settle(() => save(result, true));
    await settle(() => answer(OFF));
    expect(result.current.main.read.options?.signoff).toBe(true);
  });

  it("leaves a read that never answered alone", async () => {
    vi.mocked(loadCommitOptions).mockRejectedValueOnce(new Error("unreadable"));
    const result = mount();
    await waitFor(() => expect(result.current.main.read.status).toBe("failed"));
    const before = reads();
    await settle(focus);
    expect(loadCommitOptions).toHaveBeenCalledTimes(before);
    expect(result.current.main.read.status).toBe("failed");
  });
});

describe("useSaveCommitOption", () => {
  type Surface = "saveMain" | "saveLinked";
  const toggle = (
    result: Awaited<ReturnType<typeof mountReady>>,
    surface: Surface,
    name: CommitOptionName,
    value: boolean,
  ) => {
    // A failed save is asserted through the toast and the shown values.
    result.current[surface]
      .mutateAsync({
        repo: surface === "saveMain" ? MAIN : LINKED,
        name,
        value,
      })
      .catch(() => undefined);
  };
  const shown = (result: Awaited<ReturnType<typeof mountReady>>) =>
    result.current.main.read.options;

  it("shows a toggle at once, in both checkouts", async () => {
    const result = await mountReady();
    await settle(() => toggle(result, "saveMain", "signoff", true));
    const on = { signoff: true, pushAfterCommit: false };
    expect(shown(result)).toEqual(on);
    expect(result.current.linked.read.options).toEqual(on);
    expect(saveCommitOption).toHaveBeenCalledExactlyOnceWith(
      MAIN,
      "signoff",
      true,
    );
  });

  it("shows a toggle at once over a failed re-read, and puts it back when its save fails", async () => {
    const result = await mountReady();
    vi.mocked(loadCommitOptions).mockRejectedValue(new Error("unreadable"));
    await settle(() => refreshCommitOptionsOnFocus(client));
    await reReadFailed();
    await settle(() => toggle(result, "saveMain", "signoff", true));
    expect(shown(result)?.signoff).toBe(true);
    await settle(() => saves[0].fail());
    expect(shown(result)?.signoff).toBe(false);
  });

  it("keeps both options toggled before the first save settles, reading once at the end", async () => {
    const result = await mountReady();
    const reads = vi.mocked(loadCommitOptions).mock.calls.length;
    await settle(() => {
      toggle(result, "saveMain", "signoff", true);
      toggle(result, "saveLinked", "pushAfterCommit", true);
    });
    const both = { signoff: true, pushAfterCommit: true };
    expect(shown(result)).toEqual(both);
    await settle(() => saves[0].ok());
    expect(shown(result)).toEqual(both);
    expect(loadCommitOptions).toHaveBeenCalledTimes(reads);
    await settle(() => saves[1].ok());
    await waitFor(() =>
      expect(loadCommitOptions).toHaveBeenCalledTimes(reads + 1),
    );
    expect(shown(result)).toEqual(both);
    expect(disk).toEqual(both);
  });

  it("puts back only the option whose save failed, and says so", async () => {
    const result = await mountReady();
    await settle(() => {
      toggle(result, "saveMain", "signoff", true);
      toggle(result, "saveMain", "pushAfterCommit", true);
    });
    await settle(() => saves[0].fail());
    expect(shown(result)).toEqual({ signoff: false, pushAfterCommit: true });
    expect(toastComposedError).toHaveBeenCalledExactlyOnceWith({
      title: "The option wasn't saved",
      errors: [expect.any(Error)],
      description: "disk full",
    });
    await settle(() => saves[1].ok());
    expect(shown(result)).toEqual({ signoff: false, pushAfterCommit: true });
  });

  it("shows the saved value, not a failed one, after both toggles of one option fail", async () => {
    const result = await mountReady();
    // The closing re-read never answers, so only the restore can be seen.
    vi.mocked(loadCommitOptions).mockReturnValue(never());
    await settle(() => toggle(result, "saveMain", "signoff", true));
    await settle(() => toggle(result, "saveMain", "signoff", false));
    await settle(() => saves[0].fail());
    expect(shown(result)?.signoff).toBe(false);
    await settle(() => saves[1].fail());
    expect(shown(result)?.signoff).toBe(false);
  });

  it("keeps the newest toggle of one option while an older save settles", async () => {
    const result = await mountReady();
    await settle(() => toggle(result, "saveMain", "signoff", true));
    await settle(() => toggle(result, "saveMain", "signoff", false));
    await settle(() => saves[0].ok());
    expect(shown(result)?.signoff).toBe(false);
    await settle(() => saves[1].fail());
    await waitFor(() => expect(shown(result)?.signoff).toBe(true));
  });
});
