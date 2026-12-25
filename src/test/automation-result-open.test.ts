// `openAutomationResult` reading a result back from disk, and the notification
// clicks that can retire one while that read runs.
import { QueryClient } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { openNotification } from "@/features/activity/open-notification";
import { claimRepoOpen } from "@/features/repository/useOpenRepoByPath";
import {
  type AutomationRunResult,
  openAutomationResult,
  useAutomationResults,
} from "@/lib/automations/results";
import { emitNotification } from "@/lib/notifications/emit";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import {
  clearAllNotifications,
  useNotifications,
} from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

const REPO = "C:/repos/beta";
const ID = "C:/repos/beta/.git";

// The results file; a non-null `gate` holds the re-read ahead of each lookup.
const disk = vi.hoisted(() => ({
  rows: [] as unknown[],
  gate: null as Promise<void> | null,
}));
vi.mock("@/lib/plugin-store", async (importOriginal) => {
  const store = {
    get: async (key: string) =>
      key === "C:/repos/beta/.git" ? disk.rows : undefined,
    set: async () => undefined,
    save: async () => undefined,
  };
  return {
    ...(await importOriginal<typeof import("@/lib/plugin-store")>()),
    memoizedStoreLoader: () => async () => store,
    reloadToleratingEmptyStore: async () => {
      if (disk.gate) await disk.gate;
    },
  };
});
// What the emit gate reads before it delivers a row.
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  pathIsDir: async () => false,
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: async () => structuredClone(DEFAULT_SETTINGS),
}));
// The real module registers the app's repo-shell warm-up on import.
vi.mock("@/features/repository/useOpenRepoByPath", async () => {
  const { createOpenClaims } = await import(
    "@/features/repository/open-claims"
  );
  const { useUiStore: store } = await import("@/lib/stores/ui");
  const claims = createOpenClaims(() => store.getState().interactionEpoch);
  return {
    claimRepoOpen: claims.claim,
    repoOpenWatermark: claims.watermark,
    reserveRepoOpenOrder: claims.reserveOrder,
  };
});

const result = (id: string): AutomationRunResult => ({
  schemaVersion: 1,
  id,
  repoPath: REPO,
  subject: "Tidy the parser",
  mode: "general",
  text: "Looks fine.",
  createdAt: "2026-12-01T00:00:00Z",
  hash: "abcdef1234567",
});
const openId = () => useAutomationResults.getState().openId;
const settle = () => new Promise((r) => setTimeout(r, 0));
let info: ReturnType<typeof vi.spyOn>;

const inbox = () => renderHook(() => useNotifications()).result.current;
/** The titles of the inbox's read rows; each row is titled by its result's id. */
const readRows = () =>
  inbox()
    .filter((r) => r.read)
    .map((r) => r.title);

/** An open dialog in the page. */
function openModal() {
  const el = document.createElement("div");
  el.setAttribute("data-slot", "dialog-content");
  el.setAttribute("data-open", "");
  document.body.append(el);
}
const DIALOG_OPEN = [
  [
    "A dialog is open, so the notification wasn't opened. Close the dialog, then open it from the bell.",
  ],
];

/** Holds the next disk reads; answers the release. */
function holdDisk() {
  let release!: () => void;
  disk.gate = new Promise<void>((r) => {
    release = r;
  });
  return async () => {
    await act(async () => {
      release();
      await settle();
    });
  };
}

beforeEach(() => {
  disk.rows = [result("a"), result("b")];
  disk.gate = null;
  useAutomationResults.setState({ results: [], openId: null });
  useUiStore.setState(useUiStore.getInitialState(), true);
  clearAllNotifications();
  info = vi.spyOn(toast, "info");
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const el of document.querySelectorAll("body > [data-slot]")) el.remove();
  useAutomationResults.setState({ results: [], openId: null });
});
afterAll(() => expect(unmockedCommands).toEqual([]));

describe("openAutomationResult after its disk read", () => {
  it("opens the result when it may show, or when nobody asks", async () => {
    await openAutomationResult(REPO, "a", ID, () => true);
    expect(openId()).toBe("a");
    await openAutomationResult(REPO, "b", ID);
    expect(openId()).toBe("b");
    expect(info).not.toHaveBeenCalled();
  });

  it("opens nothing when it may not show", async () => {
    await openAutomationResult(REPO, "a", ID, () => false);
    expect(openId()).toBeNull();
  });

  it("reports a missing result only when it may show", async () => {
    await openAutomationResult(REPO, "gone", ID, () => false);
    expect(info).not.toHaveBeenCalled();
    await openAutomationResult(REPO, "gone", ID, () => true);
    expect(info.mock.calls).toEqual([
      ["This review result is no longer available."],
    ]);
  });

  it("asks after the read, never before it", async () => {
    const release = holdDisk();
    const mayShow = vi.fn(() => true);
    const opened = openAutomationResult(REPO, "a", ID, mayShow);
    await settle();
    expect(mayShow).not.toHaveBeenCalled();
    await release();
    await opened;
    expect(mayShow).toHaveBeenCalledTimes(1);
  });

  it("asks once for one this session already holds, before it opens", async () => {
    useAutomationResults.setState({ results: [result("a")] });
    const refuse = vi.fn(() => false);
    await openAutomationResult(REPO, "a", ID, refuse);
    expect(openId()).toBeNull();
    expect(refuse).toHaveBeenCalledTimes(1);
    const openAtAsk: (string | null)[] = [];
    void openAutomationResult(REPO, "a", ID, () => {
      openAtAsk.push(openId());
      return true;
    });
    // No await: this path opens in the caller's own task.
    expect(openId()).toBe("a");
    expect(openAtAsk).toEqual([null]);
  });
});

describe("a notification click whose result is still being read", () => {
  beforeEach(async () => {
    await act(async () => {
      for (const id of ["a", "b", "gone"])
        emitNotification({
          source: "reviews",
          row: {
            kind: "review-ready",
            tone: "info",
            title: id,
            repoPath: REPO,
            repoName: "beta",
            target: { type: "automation-result", id },
          },
        });
      await settle();
    });
    expect(inbox().map((r) => r.read)).toEqual([false, false, false]);
  });

  const click = (id: string) => {
    const row = inbox().find((r) => r.title === id);
    if (!row) throw new Error(`no row for ${id}`);
    act(() =>
      openNotification(
        { ...row, repoId: ID },
        { queryClient: new QueryClient(), onClose: () => undefined },
      ),
    );
  };

  it("opens when nothing newer happened", async () => {
    const release = holdDisk();
    click("a");
    expect(readRows()).toEqual([]);
    await release();
    expect(openId()).toBe("a");
    expect(readRows()).toEqual(["a"]);
  });

  it("reads its row at once when this session holds the result", () => {
    useAutomationResults.setState({ results: [result("a")] });
    click("a");
    expect(openId()).toBe("a");
    expect(readRows()).toEqual(["a"]);
  });

  it("reads its row when the result is gone and the notice says so", async () => {
    const release = holdDisk();
    click("gone");
    await release();
    expect(openId()).toBeNull();
    expect(info).toHaveBeenCalledTimes(1);
    expect(readRows()).toEqual(["gone"]);
  });

  it("is retired by a later click", async () => {
    const release = holdDisk();
    click("a");
    // Opens at once from this session's list, ahead of the pending read.
    useAutomationResults.setState({ results: [result("b")] });
    click("b");
    expect(openId()).toBe("b");
    openModal();
    await release();
    expect(openId()).toBe("b");
    expect(readRows()).toEqual(["b"]);
    // A retired click never reaches the dialog's refusal, so it says nothing.
    expect(info).not.toHaveBeenCalled();
  });

  it("is retired by a user action elsewhere", async () => {
    const release = holdDisk();
    click("a");
    useUiStore.getState().noteUserInteraction();
    await release();
    expect(openId()).toBeNull();
    expect(readRows()).toEqual([]);
  });

  it("is retired by a repository open claimed meanwhile", async () => {
    const release = holdDisk();
    click("a");
    claimRepoOpen();
    await release();
    expect(openId()).toBeNull();
    expect(readRows()).toEqual([]);
  });

  it("retires no open that was already pending", async () => {
    const pending = claimRepoOpen();
    const release = holdDisk();
    click("a");
    await release();
    expect(openId()).toBe("a");
    expect(pending()).toBe(true);
  });

  it("opens nothing over a dialog opened during the read", async () => {
    const release = holdDisk();
    click("a");
    openModal();
    expect(info).not.toHaveBeenCalled();
    await release();
    expect(openId()).toBeNull();
    expect(info.mock.calls).toEqual(DIALOG_OPEN);
    expect(readRows()).toEqual([]);
  });

  it("nor over an open one when this session holds the result", () => {
    useAutomationResults.setState({ results: [result("a")] });
    openModal();
    click("a");
    expect(openId()).toBeNull();
    expect(info.mock.calls).toEqual(DIALOG_OPEN);
    expect(readRows()).toEqual([]);
  });
});
