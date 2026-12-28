// The Clone dialog opened by a terminal's `gitdesktop clone`: filled in, waiting
// for a press, and safe against keys meant for the terminal.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ClonePrefill,
  CloneRepoDialog,
} from "@/features/welcome/CloneRepoDialog";
import type { ForgeRepo, RepoInfo } from "@/lib/git/types";

type OpenRecorded = (
  info: RepoInfo,
  stillCurrent?: () => boolean,
) => Promise<boolean>;

const h = vi.hoisted(() => ({
  cloneRepo:
    vi.fn<
      (
        url: string,
        dest: string,
        name: string | undefined,
        recurse: boolean,
      ) => Promise<string>
    >(),
  forgeClone: vi.fn(),
  validateRepo: vi.fn<(path: string) => Promise<RepoInfo>>(),
  openRecorded: vi.fn<OpenRecorded>(),
  forgeReposEnabled: [] as boolean[],
  repos: [] as ForgeRepo[],
}));

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  cloneRepo: h.cloneRepo,
  forgeClone: h.forgeClone,
  validateRepo: h.validateRepo,
}));
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useForgeRepos: (_provider: string, enabled: boolean) => {
    h.forgeReposEnabled.push(enabled);
    return {
      data: { repos: h.repos, ownedNamespaces: [] },
      isSuccess: true,
      isPending: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    };
  },
}));
vi.mock("@/features/repository/useOpenRepoByPath", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/repository/useOpenRepoByPath")
  >()),
  useOpenRecordedRepo: () => h.openRecorded,
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useSettings: () => ({
    data: { recentRepos: [{ path: "C:\\repos\\demo", name: "demo" }] },
  }),
}));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));

const HINT =
  "Type owner/name to clone a GitHub repository without its full address.";
const HTTPS: ClonePrefill = {
  source: "https://github.com/owner/name.git",
  parentDir: "C:\\my code",
};

const client = new QueryClient();
const onOpenChange = vi.fn<(open: boolean) => void>();

const tree = (open: boolean, prefill: ClonePrefill | null) => (
  <QueryClientProvider client={client}>
    <CloneRepoDialog
      open={open}
      onOpenChange={onOpenChange}
      prefill={prefill}
    />
  </QueryClientProvider>
);

const address = () =>
  screen.getByRole("textbox", { name: "Repository URL or owner/name" });
const localPath = () => screen.getByRole("textbox", { name: "Local path" });
// A running clone puts its spinner's name ahead of the label.
const cloneButton = () => screen.getByRole("button", { name: /Clone$/ });
/** The focused element as a browser has it: jsdom leaves focus on a natively
 *  disabled button, a browser drops it to the page body. */
const focused = () =>
  document.activeElement?.matches(":disabled")
    ? document.body
    : document.activeElement;
/** Clone and Cancel are held for the run and say so; Clone keeps focus. */
function expectHeld() {
  expect(focused(), "during the run").toBe(cloneButton());
  for (const button of [
    cloneButton(),
    screen.getByRole("button", { name: "Cancel" }),
  ]) {
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription("Cloning the repository…");
  }
}
/** `toBeEnabled` reads only the native attribute, which a reasoned hold leaves
 *  off. */
function expectFree(button: HTMLElement) {
  expect(button).toBeEnabled();
  expect(button).not.toHaveAttribute("aria-disabled");
}
/** The one open so far was for `info`, with nothing in the way of its switch.
 *  One only recorded passes a check that fails. */
function expectOpens(info: RepoInfo) {
  expect(h.openRecorded.mock.calls.map(([opened]) => opened)).toEqual([info]);
  expect(h.openRecorded.mock.calls[0]?.[1]?.()).toBe(true);
}
/** Only a link adds a note: the tabs follow the header, and the dialog's own text is its
 *  whole description. */
function expectNoLinkNote() {
  const popup = screen.getByRole("dialog");
  const header = popup.querySelector('[data-slot="dialog-header"]');
  expect(header?.nextElementSibling).toHaveAttribute("data-slot", "tabs");
  const about = popup.querySelector('[data-slot="dialog-description"]');
  expect(about?.id).toMatch(/^base-ui-/);
  expect(popup).toHaveAttribute("aria-describedby", about?.id);
}
const filter = () =>
  screen.queryByRole("combobox", { name: "Filter your repositories" });
const tabSelected = (name: string) =>
  screen.getByRole("tab", { name }).getAttribute("aria-selected");

/** Lets form-core's async submit and Base UI's focus settle. */
const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });

function deferred<T>() {
  const gate: { resolve?: (value: T) => void } = {};
  const promise = new Promise<T>((resolve) => {
    gate.resolve = resolve;
  });
  return { promise, resolve: (value: T) => gate.resolve?.(value) };
}

async function openPrefilled(prefill: ClonePrefill) {
  const view = render(tree(false, null));
  h.forgeReposEnabled.length = 0;
  view.rerender(tree(true, prefill));
  await flush();
  return view;
}

beforeEach(() => {
  h.cloneRepo
    .mockReset()
    .mockImplementation(async (_url, dest) => `${dest}\\name`);
  h.forgeClone.mockReset();
  h.validateRepo.mockReset().mockImplementation(async (path) => ({
    root: path,
    name: path.split("\\").at(-1) ?? "",
  }));
  h.openRecorded.mockReset().mockResolvedValue(true);
  h.forgeReposEnabled.length = 0;
  h.repos = [];
  onOpenChange.mockReset();
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
});

describe("a prefilled opening", () => {
  it("shows the URL tab filled in and waits", async () => {
    await openPrefilled(HTTPS);
    expect(h.forgeReposEnabled, "never enabled").not.toContain(true);
    expect(tabSelected("URL")).toBe("true");
    expect(filter()).toBeNull();
    expect(address()).toHaveValue(HTTPS.source);
    expect(localPath()).toHaveValue(HTTPS.parentDir);
    expect(
      screen.getByRole("checkbox", { name: "Clone submodules" }),
    ).not.toBeChecked();
    expectFree(cloneButton());
    expect(address()).toHaveAccessibleDescription(HINT);
    expect(h.cloneRepo).not.toHaveBeenCalled();
    expect(h.forgeClone).not.toHaveBeenCalled();
    expectNoLinkNote();
  });

  it.each([
    ["an address", "git@github.com:owner/name.git", "/home/me/code", "/", 1],
    ["owner/name", "owner/name", "C:\\my code\\", "\\", 0],
    ["a local folder", "C:\\src\\café repo", "D:\\out", "\\", 1],
    ["untrimmed text", "  owner/name  ", "/home/me/my code/", "/", 0],
  ])(
    "keeps %s as received and says where it clones",
    async (_name, source, parentDir, separator, joined) => {
      await openPrefilled({ source, parentDir });
      expect(address()).toHaveValue(source);
      expect(localPath()).toHaveValue(parentDir);
      const name = source.includes("café") ? "café repo" : "name";
      const target = `${parentDir}${joined ? separator : ""}${name}`;
      expect(screen.getByText("Clones into").parentElement).toHaveTextContent(
        target,
      );
    },
  );

  it("rests its focus on the popup, where Enter starts nothing", async () => {
    await openPrefilled(HTTPS);
    const popup = screen.getByRole("dialog");
    await waitFor(() => expect(popup).toHaveFocus());
    // The popup sits outside the form, so nothing is prevented here: the check
    // is that neither key reaches a clone.
    for (const repeat of [true, false])
      fireEvent.keyDown(popup, { key: "Enter", repeat });
    await flush();
    expect(h.cloneRepo).not.toHaveBeenCalled();
  });

  it("ignores a held Enter in the form; a press on Clone clones", async () => {
    await openPrefilled(HTTPS);
    const inAddress = fireEvent.keyDown(address(), {
      key: "Enter",
      repeat: true,
    });
    expect(inAddress, "address field").toBe(false);
    const onButton = fireEvent.keyDown(cloneButton(), {
      key: "Enter",
      repeat: true,
    });
    expect(onButton, "Clone button").toBe(false);
    // Control: a fresh Enter is left to the browser.
    expect(fireEvent.keyDown(address(), { key: "Enter" })).toBe(true);
    await flush();
    expect(h.cloneRepo).not.toHaveBeenCalled();
    await userEvent.click(cloneButton());
    await flush();
    expect(h.cloneRepo.mock.calls).toEqual([
      // The remote keeps the name the user's Git gives it.
      [HTTPS.source, HTTPS.parentDir, undefined, false, false],
    ]);
    expectOpens({ root: "C:\\my code\\name", name: "name" });
    expect(toast.success).not.toHaveBeenCalled();
    expect(onOpenChange.mock.calls).toEqual([[false]]);
  });
});

it("a clone that fails can be tried again with its text kept", async () => {
  await openPrefilled(HTTPS);
  const failing = deferred<Error>();
  h.cloneRepo.mockImplementationOnce(async () => {
    throw await failing.promise;
  });
  await userEvent.click(cloneButton());
  await flush();
  expectHeld();
  failing.resolve(new Error("no such repository"));
  await flush();
  expect(toast.error).toHaveBeenCalledTimes(1);
  expectFree(cloneButton());
  expect(focused(), "after the failure").toBe(cloneButton());
  const heldEnter = { key: "Enter", repeat: true };
  expect(fireEvent.keyDown(cloneButton(), heldEnter)).toBe(false);
  expectFree(screen.getByRole("button", { name: "Cancel" }));
  expect(address()).toHaveValue(HTTPS.source);
  expect(localPath()).toHaveValue(HTTPS.parentDir);
  expect(h.openRecorded).not.toHaveBeenCalled();
  expect(onOpenChange).not.toHaveBeenCalled();
});

describe("an opening made by hand", () => {
  it("starts empty on GitHub after a prefilled one", async () => {
    const view = await openPrefilled(HTTPS);
    view.rerender(tree(false, null));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    view.rerender(tree(true, null));
    await flush();
    expect(tabSelected("GitHub")).toBe("true");
    expect(localPath()).toHaveValue("C:\\repos");
    await userEvent.click(screen.getByRole("tab", { name: "URL" }));
    expect(address()).toHaveValue("");
    expect(address()).toHaveAccessibleDescription(HINT);
  });

  it("gives the repository filter its focus", async () => {
    const view = render(tree(false, null));
    view.rerender(tree(true, null));
    await flush();
    await waitFor(() => expect(filter()).toHaveFocus());
    expectNoLinkNote();
  });
});

describe("a clone that outlives its dialog", () => {
  /** Starts a clone, closes its dialog, and returns the clone's gate. */
  async function cloneThenClose() {
    const running = deferred<string>();
    h.cloneRepo.mockReturnValueOnce(running.promise);
    const view = await openPrefilled({
      source: "owner/first",
      parentDir: "C:\\a",
    });
    await userEvent.click(cloneButton());
    await flush();
    expectHeld();
    view.rerender(tree(false, null));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    return { view, running };
  }

  it("leaves a newer dialog alone, and offers its repository instead", async () => {
    const { view, running } = await cloneThenClose();
    view.rerender(tree(true, HTTPS));
    await flush();
    expectFree(cloneButton());

    running.resolve("C:\\a\\first");
    await flush();
    const first = { root: "C:\\a\\first", name: "first" };
    expect(h.openRecorded).toHaveBeenCalledTimes(1);
    const [info, stillCurrent] = h.openRecorded.mock.calls[0] ?? [];
    expect(info).toEqual(first);
    expect(stillCurrent?.(), "recorded without switching").toBe(false);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(address()).toHaveValue(HTTPS.source);
    expect(localPath()).toHaveValue(HTTPS.parentDir);
    expectFree(cloneButton());

    expect(vi.mocked(toast.success).mock.calls).toEqual([
      [
        "Cloned first.",
        {
          duration: 10_000,
          action: { label: "Open", onClick: expect.any(Function) },
        },
      ],
    ]);
    const action = vi.mocked(toast.success).mock.calls[0]?.[1]?.action;
    (action as unknown as { onClick: () => void }).onClick();
    expect(h.openRecorded.mock.calls.slice(1)).toEqual([[first]]);
  });

  it("doesn't release Clone under the newer dialog's own run", async () => {
    const { view, running } = await cloneThenClose();
    view.rerender(tree(true, HTTPS));
    await flush();
    const second = deferred<string>();
    h.cloneRepo.mockReturnValueOnce(second.promise);
    await userEvent.click(cloneButton());
    await flush();
    expect(h.cloneRepo).toHaveBeenCalledTimes(2);
    running.resolve("C:\\a\\first");
    await flush();
    expectHeld();
    const form = cloneButton().closest("form");
    if (form === null) throw new Error("no form");
    fireEvent.submit(form);
    await flush();
    expect(h.cloneRepo).toHaveBeenCalledTimes(2);
    second.resolve("C:\\my code\\name");
    await flush();
    expect(onOpenChange.mock.calls).toEqual([[false]]);
  });

  it("opens its repository when no newer dialog took over", async () => {
    const { running } = await cloneThenClose();
    running.resolve("C:\\a\\first");
    await flush();
    expectOpens({ root: "C:\\a\\first", name: "first" });
    // A launch may have asked for a new opening that isn't on screen yet, which
    // a close sent now would cancel.
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("names its repository when that open was retired on its way", async () => {
    const { running } = await cloneThenClose();
    h.openRecorded.mockResolvedValueOnce(false);
    running.resolve("C:\\a\\first");
    await flush();
    expect(vi.mocked(toast.success).mock.calls.map(([text]) => text)).toEqual([
      "Cloned first.",
    ]);
  });

  it("keeps a dialog that opened while the clone's own open was on its way", async () => {
    const { view, running } = await cloneThenClose();
    const opening = deferred<boolean>();
    h.openRecorded.mockReturnValueOnce(opening.promise);
    running.resolve("C:\\a\\first");
    await flush();
    view.rerender(tree(true, HTTPS));
    await flush();
    // The launch's claim retired that open.
    opening.resolve(false);
    await flush();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(address()).toHaveValue(HTTPS.source);
    expect(vi.mocked(toast.success).mock.calls.map(([text]) => text)).toEqual([
      "Cloned first.",
    ]);
  });
});
