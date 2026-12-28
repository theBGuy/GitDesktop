// A folder dropped on the window that is no repository: offered to be made one, except
// where the drop means something else.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { beforeEach, expect, it, vi } from "vitest";
import { useFileDrop } from "@/features/agent/store/drop";
import { InitFolderDialog } from "@/features/repository/InitFolderDialog";
import { useInitFolder } from "@/features/repository/init-folder";
import { useRepoDrop } from "@/features/welcome/useRepoDrop";
import type {
  FolderCheck,
  InitFolderOptions,
  InitFolderOutcome,
} from "@/lib/git/api";
import type { RepoInfo } from "@/lib/git/types";
import { useUiStore } from "@/lib/stores/ui";

const h = vi.hoisted(() => ({
  drag: null as null | ((event: unknown) => Promise<void>),
  validate: vi.fn<(path: string) => Promise<RepoInfo>>(),
  check: vi.fn<(path: string) => Promise<FolderCheck>>(),
  init: vi.fn<(options: InitFolderOptions) => Promise<InitFolderOutcome>>(),
  openRepo: vi.fn<(info: RepoInfo) => void>(),
}));

vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), {
    error: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onDragDropEvent: (listener: typeof h.drag) => {
      h.drag = listener;
      return Promise.resolve(() => undefined);
    },
  }),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  validateRepo: (path: string) => h.validate(path),
  gitCheckFolder: (path: string) => h.check(path),
  gitInitFolder: (options: InitFolderOptions) => h.init(options),
  gitGlobalDefaultBranch: async () => "",
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useAddRecentRepo: () => ({ mutateAsync: async () => undefined }),
}));
vi.mock(
  "@/features/repository/repo-shell-prefetch",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/features/repository/repo-shell-prefetch")
    >()),
    warmRepoShell: async () => undefined,
  }),
);

const FOLDER = "C:/my files/café notes";
const INFO: RepoInfo = { root: FOLDER, name: "café notes" };
const NOT_A_REPO = { kind: "notARepo", message: "not a git repository" };

function Host() {
  useRepoDrop();
  return <InitFolderDialog />;
}
/** Drops `paths` and resolves once the page took them, not once an offer is answered. */
async function drop(...paths: string[]) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Host />
    </QueryClientProvider>,
  );
  await act(async () => {
    void h.drag?.({
      payload: { type: "drop", paths, position: { x: 1, y: 1 } },
    });
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });
}
const offered = () =>
  screen.findByRole("dialog", { name: 'Make "café notes" a repository?' });
const errors = () => vi.mocked(toast.error).mock.calls;

beforeEach(() => {
  vi.clearAllMocks();
  h.validate.mockReset().mockImplementation(async (path) => {
    if (h.init.mock.calls.length > 0) return INFO;
    throw path.length > 0 ? NOT_A_REPO : new Error("no path");
  });
  h.check.mockReset().mockResolvedValue({
    kind: "ready",
    name: "café notes",
    folder: FOLDER,
    hasFiles: true,
    hasReadme: false,
    hasGitignore: false,
  });
  h.init.mockReset().mockResolvedValue({
    kind: "created",
    root: FOLDER,
    unwritten: null,
  });
  h.openRepo.mockReset();
  useUiStore.setState({
    repoPath: null,
    view: "welcome",
    repoTab: "changes",
    openRepo: h.openRepo,
  });
  useInitFolder.setState({ offer: null });
});

it.each([
  ["the welcome screen", { view: "welcome" as const }],
  [
    "a repository's changes",
    { view: "repo" as const, repoPath: "C:/repos/shop" },
  ],
  ["Settings over the Agent tab", { view: "settings", repoTab: "agent" }],
] as const)("is offered on %s, then made and opened", async (_where, at) => {
  useUiStore.setState(at);
  await drop(FOLDER);
  await offered();
  await userEvent.click(
    screen.getByRole("button", { name: "Create repository" }),
  );
  await waitFor(() => expect(h.openRepo).toHaveBeenCalled());
  expect(h.openRepo.mock.calls.map(([info]) => info)).toEqual([INFO]);
  expect(vi.mocked(toast.success).mock.calls).toEqual([["Created café notes"]]);
  expect(errors()).toEqual([]);
});

it("goes to the message box on the Agent screen, and is never checked", async () => {
  useUiStore.setState({
    view: "repo",
    repoTab: "agent",
    repoPath: "C:/repos/shop",
  });
  const take = vi.fn();
  renderHook(() => useFileDrop(take));
  await drop(FOLDER);
  expect(take.mock.calls).toEqual([[[FOLDER]]]);
  expect(h.check).not.toHaveBeenCalled();
  expect(errors()).toEqual([]);
});

it.each(["C:/shots/one.png", "C:/my files/shot.png"])(
  "%s keeps the image hint, a file or a folder",
  async (path) => {
    await drop(path);
    expect(vi.mocked(toast).mock.calls).toEqual([
      ["To add an image to a comment, paste it or use Attach image."],
    ]);
    expect(h.check).not.toHaveBeenCalled();
    expect(errors()).toEqual([]);
  },
);

it("a file that is no image is called one", async () => {
  h.check.mockResolvedValue({ kind: "notAFolder" });
  await drop("C:/my files/todo.txt");
  expect(errors().map(([title]) => title)).toEqual([
    "todo.txt is a file, not a folder",
  ]);
});

it("any other git error is shown as it is", async () => {
  h.validate.mockReset().mockRejectedValue({
    kind: "gitNotFound",
    message: "git was not found",
  });
  await drop(FOLDER);
  expect(errors().map(([title]) => title)).toEqual(["git was not found"]);
  expect(h.check).not.toHaveBeenCalled();
});
