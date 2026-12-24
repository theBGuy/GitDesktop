// The Agent tab's ends outside the tab: an update, a repository that moved, a dropped file.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { useFileDrop } from "@/features/agent/store/drop";
import { useOpenRepoByPath } from "@/features/repository/useOpenRepoByPath";
import { installUpdateWithToast } from "@/features/updates/install";
import { useRepoDrop } from "@/features/welcome/useRepoDrop";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { toastComposedError, toastError } from "@/lib/toast";
import type { Update } from "@/lib/updater";
import {
  callsOf,
  fake,
  readSettings,
  settle,
} from "./fixtures/agent/store-harness";
import {
  asking,
  OTHER_REPO,
  REPO,
  summary,
  working,
} from "./fixtures/agent/summaries";

const h = vi.hoisted(() => ({
  closeAll: vi.fn(),
  installs: vi.fn(),
  validate: vi.fn(),
  openRepo: vi.fn(),
  drag: null as null | ((event: unknown) => Promise<void>),
}));
vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
vi.mock("@/features/agent/agentNumber", () => ({
  useAgentNumbers: { getState: () => ({ ensure: () => undefined }) },
}));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    loading: vi.fn(() => "toast"),
    success: vi.fn(),
    dismiss: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
  }),
}));
vi.mock("@/lib/toast", () => ({
  toastError: vi.fn(),
  toastComposedError: vi.fn(),
}));
vi.mock("@/features/terminal/sessions", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  closeAllTerminals: h.closeAll,
  holdTerminalOpens: async () => () => undefined,
}));
vi.mock("@/lib/parked-writes", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  confirmAppExit: async () => true,
}));
vi.mock("@/lib/updater", () => ({ installUpdate: h.installs }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onDragDropEvent: (listener: typeof h.drag) => {
      h.drag = listener;
      return Promise.resolve(() => undefined);
    },
  }),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  validateRepo: h.validate,
}));
vi.mock("@/lib/repo-data-migration", () => ({
  migrateRepoData: async () => {
    fake.log.push("migrated");
  },
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => {
  const mutateAsync = async () => undefined;
  return {
    ...(await importOriginal<object>()),
    useAddRecentRepo: () => ({ mutateAsync }),
    useRemoveRecentRepo: () => ({ mutateAsync }),
    useRelocateRecentRepo: () => ({ mutateAsync }),
    useSettings: () => ({ data: undefined }),
  };
});
vi.mock("@/features/repository/repo-shell-prefetch", () => ({
  warmRepoShell: async () => undefined,
}));

const NOT_A_REPO = { kind: "notARepo", message: "Not a Git repository" };
const infoOf = (root: string) => ({
  root,
  name: root.split("/").at(-1) ?? root,
});
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>
    {children}
  </QueryClientProvider>
);

beforeEach(() => {
  vi.clearAllMocks();
  h.closeAll.mockResolvedValue({ ok: true, wasRunning: false });
  h.validate.mockReset();
  h.validate.mockImplementation(async (path: string) => infoOf(path));
  Object.assign(fake, { log: [], calls: [], watches: [] });
  fake.answers = {};
  readSettings({ hideAi: false });
  useAgentStore.setState({ drafts: {}, summaries: {} });
  useUiStore.setState({
    repoPath: REPO,
    repoName: "shop",
    repoTab: "agent",
    view: "repo",
    openRepo: h.openRepo,
  });
});

describe("an update", () => {
  const UPDATE = { version: "9.9.9" } as Update;
  const proceed = vi.fn(() => {
    fake.log.push("proceed");
  });
  const failed = new Error("install failed");
  /** The installer: asks first, then does what `install` does. */
  const installing = (install: () => void) =>
    h.installs.mockImplementation(
      async (_u: unknown, _p: unknown, before: () => Promise<boolean>) => {
        if (!(await before())) return false;
        fake.log.push("install");
        install();
        return true;
      },
    );
  const fails = () =>
    installing(() => {
      throw failed;
    });
  const run = async () => {
    await installUpdateWithToast(UPDATE, proceed);
    await settle();
  };
  const running = (...summaries: SessionSummary[]) =>
    useAgentStore.setState({
      summaries: Object.fromEntries(summaries.map((one) => [one.id, one])),
    });

  beforeEach(() => {
    installing(() => undefined);
    h.closeAll.mockImplementation(async () => {
      fake.log.push("terminals");
      return { ok: true, wasRunning: false };
    });
    fake.answers = { shutdownSessions: undefined, reopenSessions: undefined };
  });

  it("ends the sessions after the terminals, before it installs", async () => {
    await run();
    expect(fake.log).toEqual([
      "terminals",
      "shutdownSessions",
      "proceed",
      "install",
    ]);
  });

  it("lets them start again when it failed, and says what was stopped", async () => {
    fails();
    running(asking("a"));
    await run();
    expect(fake.log.slice(-2)).toEqual(["install", "reopenSessions"]);
    expect(toastComposedError).toHaveBeenCalledWith({
      title:
        "Couldn't install the update. Running agent sessions were stopped.",
      errors: [failed],
    });
  });

  it.each([
    ["nothing ran", summary("a")],
    ["only another window's ran", working("a", { heldElsewhere: true })],
  ])("doesn't say so when %s", async (_, one) => {
    fails();
    running(one);
    await run();
    expect(toastError).toHaveBeenCalledWith(failed);
    expect(toastComposedError).not.toHaveBeenCalled();
    expect(fake.log).toContain("reopenSessions");
  });

  it("names tasks, terminals and sessions together", async () => {
    fails();
    h.closeAll.mockResolvedValue({ ok: true, wasRunning: true });
    running(summary("a", { background: true }));
    await run();
    expect(toastComposedError).toHaveBeenCalledWith({
      title:
        "Couldn't install the update. Running tasks, terminals and agent sessions were stopped.",
      errors: [failed],
    });
  });

  it("isn't installed over sessions that couldn't be ended", async () => {
    delete fake.answers.shutdownSessions;
    const done = run();
    await vi.waitFor(() => expect(callsOf("shutdownSessions")).toHaveLength(1));
    const refusal = new Error("busy");
    await callsOf("shutdownSessions")[0].reject(refusal);
    await done;
    expect(fake.log).toEqual([
      "terminals",
      "shutdownSessions",
      "reopenSessions",
    ]);
    expect(proceed).not.toHaveBeenCalled();
    expect(toastComposedError).toHaveBeenCalledWith({
      title:
        "Couldn't stop running agent sessions, so v9.9.9 wasn't installed.",
      errors: [refusal],
    });
  });

  it("says that terminals were stopped before that refusal", async () => {
    delete fake.answers.shutdownSessions;
    h.closeAll.mockResolvedValue({ ok: true, wasRunning: true });
    const done = run();
    await vi.waitFor(() => expect(callsOf("shutdownSessions")).toHaveLength(1));
    const refusal = new Error("busy");
    await callsOf("shutdownSessions")[0].reject(refusal);
    await done;
    expect(toastComposedError).toHaveBeenCalledWith({
      title:
        "Couldn't stop running agent sessions, so v9.9.9 wasn't installed. Running tasks and terminals were stopped.",
      errors: [refusal],
    });
  });

  it("leaves them alone when a terminal couldn't be closed", async () => {
    h.closeAll.mockResolvedValue({ ok: false, error: new Error("stuck") });
    await run();
    expect(fake.log).toEqual([]);
  });

  it("says when they can't start again", async () => {
    fails();
    delete fake.answers.reopenSessions;
    await run();
    const refusal = new Error("gone");
    await callsOf("reopenSessions")[0].reject(refusal);
    expect(toastComposedError).toHaveBeenCalledWith({
      title: "Agent sessions can't start again until GitDesktop restarts.",
      errors: [refusal],
    });
  });
});

describe("a repository that moved", () => {
  /** Opens the old folder's row and picks the new folder, up to the open. */
  async function locate() {
    h.validate.mockRejectedValueOnce(NOT_A_REPO);
    vi.mocked(openDialog).mockResolvedValue(OTHER_REPO as never);
    const { result } = renderHook(() => useOpenRepoByPath(), { wrapper });
    await act(() => result.current(REPO));
    const offer = vi.mocked(toast.error).mock.calls[0][1]?.action;
    const { onClick } = offer as unknown as { onClick: () => void };
    await act(async () => {
      onClick();
      await vi.waitFor(() =>
        expect(useConfirm.getState().request).not.toBeNull(),
      );
      useConfirm.getState().answer(true);
      await vi.waitFor(() => expect(h.openRepo).toHaveBeenCalled());
    });
  }

  it("takes its sessions and its unsent message along, and opens at once", async () => {
    // Before anything watched: with AI hidden nothing ever does.
    expect(useAgentStore.getState().listState).toBe("loading");
    useAgentStore.getState().setDraft(`new:${REPO}`, { text: "Later" });
    // The backend hasn't answered here, and the repository is open.
    await locate();
    expect(h.openRepo.mock.calls[0][0]).toEqual(infoOf(OTHER_REPO));
    expect(callsOf("relocateSessions").map(({ args }) => args)).toEqual([
      [REPO, OTHER_REPO],
    ]);
    expect(fake.log).toEqual(["migrated", "relocateSessions"]);
    expect(useAgentStore.getState().drafts[`new:${OTHER_REPO}`]).toMatchObject({
      text: "Later",
    });
    expect(toast.info).not.toHaveBeenCalled();
  });

  it.each([
    [[], null],
    [
      ["a"],
      "1 agent session still points at the old folder. It may be open in another window.",
    ],
    [
      ["a", "b"],
      "2 agent sessions still point at the old folder. They may be open in another window.",
    ],
  ])("counts those that didn't follow: %j", async (ids, words) => {
    await locate();
    await callsOf("relocateSessions")[0].resolve(ids);
    expect(vi.mocked(toast.info).mock.calls).toEqual(
      words === null ? [] : [[words]],
    );
  });

  it("says nothing of agent sessions while AI is hidden", async () => {
    readSettings({ hideAi: true });
    await locate();
    await callsOf("relocateSessions")[0].resolve(["a"]);
    await locate();
    await callsOf("relocateSessions")[1].reject(new Error("the disk is full"));
    expect(toast.info).not.toHaveBeenCalled();
    expect(toastComposedError).not.toHaveBeenCalled();
  });

  it("says so when the backend refuses", async () => {
    await locate();
    const refusal = new Error("the disk is full");
    await callsOf("relocateSessions")[0].reject(refusal);
    expect(vi.mocked(toastComposedError).mock.calls).toEqual([
      [
        {
          title: "Agent sessions couldn't be pointed at the new folder.",
          errors: [refusal],
          description: "the disk is full",
        },
      ],
    ]);
    expect(toast.info).not.toHaveBeenCalled();
  });
});

describe("files dropped on the Agent screen", () => {
  type Take = ((paths: string[]) => void) | null;
  const take = vi.fn();
  /** The app's one listener, and a message box on screen. */
  function draw(box: Take = take) {
    renderHook(() => useRepoDrop(), { wrapper });
    return renderHook((to: Take) => useFileDrop(to), { initialProps: box });
  }
  const drag = (type: string, ...paths: string[]) =>
    act(async () => {
      await h.drag?.({ payload: { type, paths, position: { x: 1, y: 1 } } });
    });

  it("fall where Tauri says, on a display of any scale", async () => {
    const at = vi.fn(() => null);
    document.elementFromPoint = at;
    vi.stubGlobal("devicePixelRatio", 2);
    draw();
    // jsdom is no Windows, whose position alone is in the display's pixels.
    await act(async () => {
      await h.drag?.({
        payload: { type: "over", paths: [], position: { x: 970, y: 40 } },
      });
    });
    expect(at).toHaveBeenLastCalledWith(970, 40);
    vi.unstubAllGlobals();
  });

  it.each(["C:/notes/todo.txt", "C:/shots/one.png"])(
    "%s goes to the message box",
    async (path) => {
      h.validate.mockRejectedValueOnce(NOT_A_REPO);
      draw();
      await drag("drop", path);
      expect(take.mock.calls).toEqual([[[path]]]);
      expect(toast).not.toHaveBeenCalled();
      expect(toastError).not.toHaveBeenCalled();
      expect(h.openRepo).not.toHaveBeenCalled();
    },
  );

  it.each(["C:/repos/docs", "C:/repos/shots.png"])(
    "the repository %s still opens",
    async (path) => {
      draw();
      await drag("drop", path);
      await vi.waitFor(() => expect(h.openRepo).toHaveBeenCalled());
      expect(take).not.toHaveBeenCalled();
    },
  );

  it("several go to it together, and none is opened", async () => {
    draw();
    await drag("drop", "C:/repos/docs", "C:/a.txt");
    expect(take.mock.calls).toEqual([[["C:/repos/docs", "C:/a.txt"]]]);
    expect(h.validate).not.toHaveBeenCalled();
  });

  it("go to the box that was there at the drop", async () => {
    let answer: (error: unknown) => void = () => undefined;
    h.validate.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          answer = reject;
        }),
    );
    const box = draw();
    const next = vi.fn();
    const dropped = h.drag?.({
      payload: {
        type: "drop",
        paths: ["C:/a.txt"],
        position: { x: 1, y: 1 },
      },
    });
    box.unmount();
    renderHook(() => useFileDrop(next));
    answer(NOT_A_REPO);
    await dropped;
    expect(take).toHaveBeenCalledTimes(1);
    expect(next).not.toHaveBeenCalled();
  });

  it("are refused in words when the box takes none", async () => {
    h.validate.mockRejectedValueOnce(NOT_A_REPO);
    draw(null);
    await drag("drop", "C:/a.txt");
    expect(toast.info).toHaveBeenCalledWith(
      "The message box can't take files right now.",
    );
  });

  it("show the box as their target only while they are held over it", async () => {
    const box = draw();
    expect(box.result.current).toBe(false);
    await drag("enter", "C:/a.txt");
    await drag("over");
    expect(box.result.current).toBe(true);
    await drag("leave");
    expect(box.result.current).toBe(false);
    await drag("enter", "C:/a.txt");
    await drag("drop", "C:/a.txt", "C:/b.txt");
    expect(box.result.current).toBe(false);
    await drag("enter", "C:/a.txt");
    act(() => box.rerender(null));
    expect(box.result.current).toBe(false);
    await drag("leave");
  });

  it.each<[string, () => void]>([
    ["another tab shows", () => useUiStore.setState({ repoTab: "issues" })],
    ["Settings shows", () => useUiStore.setState({ view: "settings" })],
    [
      "a dialog is open",
      () => {
        const dialog = document.createElement("div");
        dialog.dataset.slot = "dialog-content";
        dialog.dataset.open = "";
        dialog.id = "dialog";
        document.body.append(dialog);
      },
    ],
  ])("are not for it when %s", async (_, cover) => {
    h.validate.mockRejectedValueOnce(NOT_A_REPO);
    const box = draw();
    act(cover);
    await drag("enter", "C:/shots/one.png");
    const isTarget = box.result.current;
    await drag("drop", "C:/shots/one.png");
    document.querySelector("#dialog")?.remove();
    expect(isTarget).toBe(false);
    expect(take).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(
      "To add an image to a comment, paste it or use Attach image.",
    );
  });
});
