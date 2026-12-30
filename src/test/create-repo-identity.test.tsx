// Create repository asks for the name and email Git lacks: when the fields show, where
// their values go, and what a failure after the press leaves on screen.
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { revealFocusLanding } from "@/components/confirm-swap-focus";
import { openFinishedRepo } from "@/features/repository/useOpenRepoByPath";
import { CreateRepoDialog } from "@/features/welcome/CreateRepoDialog";
import type { CommitIdentity, CreatedRepo } from "@/lib/git/api";
import * as api from "@/lib/git/api";
import {
  commitIdentityOptions,
  useGlobalAutocrlf,
  useGlobalDefaultBranch,
  useGlobalIdentity,
  useLocalIdentity,
  useSetGlobalAutocrlf,
  useSetGlobalDefaultBranch,
  useSetGlobalIdentity,
  useSetLocalIdentity,
  useUserIdentity,
} from "@/lib/git/queries";
import type { CommitAuthor } from "@/lib/git/types";
import type { AppError } from "@/lib/tauri/invoke";

vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));
const ask = vi.hoisted(() => ({
  /** Whether Git has an author of its own. */
  own: vi.fn<(path: string | null) => Promise<CommitIdentity>>(),
  /** Whether Git can use the author given. */
  given:
    vi.fn<
      (path: string | null, author: CommitAuthor) => Promise<CommitIdentity>
    >(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  checkNewRepository: vi.fn(),
  createRepo: vi.fn(),
  validateRepo: vi.fn(),
  gitCommitIdentity: (path: string | null, author: CommitAuthor | null) =>
    author === null ? ask.own(path) : ask.given(path, author),
  gitGlobalIdentity: vi.fn(),
  gitSetGlobalIdentity: vi.fn(),
  gitUserIdentity: vi.fn(),
  gitLocalIdentity: vi.fn(),
  gitSetLocalIdentity: vi.fn(),
  gitGlobalDefaultBranch: vi.fn(),
  gitSetGlobalDefaultBranch: vi.fn(),
  gitGlobalAutocrlf: vi.fn(),
  gitSetGlobalAutocrlf: vi.fn(),
}));
vi.mock("@/components/confirm-swap-focus", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/confirm-swap-focus")>()),
  revealFocusLanding: vi.fn(),
}));
vi.mock("@/features/repository/useOpenRepoByPath", () => ({
  openFinishedRepo: vi.fn(),
  reserveRepoOpenOrder: () => ({ claim: () => () => true }),
  useOpenRecordedRepo: () => async () => true,
}));

const KNOWN: CommitIdentity = { kind: "known" };
const NOBODY: CommitIdentity = { kind: "unknown", perFolder: false };
const BY_FOLDER: CommitIdentity = { kind: "unknown", perFolder: true };
const GLOBAL_TEXT =
  "Git puts a name and email on every commit, and this computer is missing one or both. They are saved in your global Git settings.";
const FOLDER_TEXT =
  "Git puts a name and email on every commit. Your Git settings pick them by folder and have none for this one, so they are saved in this repository only.";
const HELD = "Enter your name and email first.";
const REFUSED: AppError = {
  kind: "git",
  code: 128,
  message:
    "Author identity unknown\n\n*** Please tell me who you are.\n\nfatal: unable to auto-detect email address (got 'x@y.(none)')",
  stderr:
    "Author identity unknown\n\n*** Please tell me who you are.\n\nfatal: unable to auto-detect email address (got 'x@y.(none)')\n",
};
const HOOK_SAID_NO: AppError = {
  kind: "git",
  code: 1,
  message: "the hook said no",
  stderr: "the hook said no\n",
};

/** A promise the test settles itself. */
function held<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const { own: identityOf, given: usable } = ask;
const look = vi.mocked(api.checkNewRepository);
const createRepo = vi.mocked(api.createRepo);
const saveGlobal = vi.mocked(api.gitSetGlobalIdentity);
const readGlobal = vi.mocked(api.gitGlobalIdentity);
const readUser = vi.mocked(api.gitUserIdentity);
const failed = vi.mocked(toast.error);

const made = (setupError: AppError | null = null): CreatedRepo => ({
  root: "/code/harbor",
  setupError,
});
const foldersAsked = () =>
  identityOf.mock.calls.map(([path]) => path).filter((path) => path !== null);

let client: QueryClient;
let setOpen: (open: boolean) => void;
function Host() {
  const [open, set] = useState(false);
  setOpen = set;
  return <CreateRepoDialog open={open} onOpenChange={set} />;
}

const pause = (ms: number) =>
  act(() => new Promise<void>((r) => setTimeout(r, ms)));
/** Lets settled reads reach the screen. */
const flush = () => pause(20);
const field = (name: string) => screen.queryByRole("textbox", { name });
const box = (name: string) => screen.getByRole("textbox", { name });
const fill = (el: HTMLElement, value: string) =>
  fireEvent.change(el, { target: { value } });
const submit = () => screen.getByRole("button", { name: /Create repository/ });
const readme = () => screen.getByRole("checkbox");

function mount() {
  client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Host />
    </QueryClientProvider>,
  );
  return client;
}
async function openDialog() {
  act(() => setOpen(true));
  await screen.findByRole("dialog");
  await flush();
}
async function closeDialog() {
  act(() => setOpen(false));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}
function fillPlace(name = "harbor") {
  fill(box("Name"), name);
  fill(box("Local path"), "/code");
}
function fillAuthor() {
  fill(box("Your name"), "  Sam Doe ");
  fill(box("Your email"), " sam@example.com ");
}
/** Texts of every node added from here on, so a one-commit flash is seen. */
function watchAdded() {
  const seen: string[] = [];
  const note = (records: MutationRecord[]) => {
    for (const r of records)
      for (const n of r.addedNodes) seen.push(n.textContent ?? "");
  };
  const observer = new MutationObserver(note);
  observer.observe(document.body, { childList: true, subtree: true });
  return () => {
    note(observer.takeRecords());
    observer.disconnect();
    return seen.filter((text) => text.includes("Git puts a name"));
  };
}

beforeEach(() => {
  identityOf.mockReset().mockResolvedValue(KNOWN);
  usable.mockReset().mockImplementation(async (_path, { name }) => {
    // Later than the press, as Git answers: what the press set is on screen first.
    await new Promise((r) => setTimeout(r, 20));
    return name === "," ? NOBODY : KNOWN;
  });
  vi.mocked(revealFocusLanding).mockReset();
  look.mockReset().mockResolvedValue(undefined);
  createRepo.mockReset().mockResolvedValue(made());
  saveGlobal.mockReset().mockResolvedValue(undefined);
  readGlobal.mockReset().mockResolvedValue({ name: "", email: "" });
  readUser.mockReset().mockResolvedValue({ name: "", email: "" });
  vi.mocked(api.gitGlobalDefaultBranch).mockReset().mockResolvedValue("main");
  vi.mocked(api.validateRepo)
    .mockReset()
    .mockResolvedValue({ root: "/code/harbor", name: "harbor" });
  vi.mocked(openFinishedRepo).mockReset().mockResolvedValue(true);
  failed.mockReset();
  vi.mocked(toast.success).mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe("somebody Git has a name for", () => {
  it("sees the dialog as it was, after one general read", async () => {
    const user = userEvent.setup();
    mount();
    expect(identityOf).not.toHaveBeenCalled();
    await openDialog();
    fillPlace();
    await pause(350);
    expect(
      screen.getAllByRole("textbox").map((el) => el.getAttribute("id")),
    ).toHaveLength(3);
    expect(screen.queryByRole("group")).toBeNull();
    expect(identityOf.mock.calls).toEqual([[null]]);
    expect(readGlobal).not.toHaveBeenCalled();
    expect(submit()).not.toHaveAccessibleDescription();
    await user.click(submit());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(createRepo.mock.calls).toEqual([
      [
        {
          name: "harbor",
          description: "",
          parentDir: "/code",
          initReadme: true,
          gitignore: null,
          license: null,
          defaultBranch: "main",
          identity: null,
        },
      ],
    ]);
    expect(look).not.toHaveBeenCalled();
    expect(saveGlobal).not.toHaveBeenCalled();
    expect(vi.mocked(toast.success).mock.calls).toEqual([["Created harbor"]]);
    expect(failed).not.toHaveBeenCalled();
  });

  it("never sees the fields while the read is pending, nor after it failed", async () => {
    const read = held<CommitIdentity>();
    identityOf.mockReturnValue(read.promise);
    mount();
    await openDialog();
    expect(field("Your name")).toBeNull();
    read.reject(new Error("no git"));
    await flush();
    expect(field("Your name")).toBeNull();
    expect(failed).not.toHaveBeenCalled();
  });
});

describe("no name or email anywhere", () => {
  beforeEach(() => identityOf.mockResolvedValue(NOBODY));

  it("asks for both, and holds the submit until they are there", async () => {
    const user = userEvent.setup();
    mount();
    await openDialog();
    const group = screen.getByRole("group", { name: GLOBAL_TEXT });
    expect(within(group).getAllByRole("textbox")).toEqual([
      box("Your name"),
      box("Your email"),
    ]);
    expect(box("Your name")).toHaveAttribute("placeholder", "Your name");
    expect(box("Your email")).toHaveAttribute("placeholder", "you@example.com");
    fillPlace();
    expect(submit()).toHaveAttribute("aria-disabled", "true");
    expect(submit()).toHaveAccessibleDescription(HELD);
    fill(box("Your name"), "Sam");
    await user.type(box("Your email"), "  {Enter}");
    await flush();
    expect(submit()).toHaveAccessibleDescription(HELD);
    expect(createRepo).not.toHaveBeenCalled();
    expect(saveGlobal).not.toHaveBeenCalled();
    fill(box("Your email"), "s@e.f");
    expect(submit()).not.toHaveAttribute("aria-disabled", "true");
    expect(submit()).not.toHaveAccessibleDescription();
    // Without perFolder no folder can answer differently, so none is asked about.
    await pause(350);
    expect(foldersAsked()).toEqual([]);
  });

  it("saves both globally first, then creates with no identity of its own", async () => {
    const user = userEvent.setup();
    const saving = held<undefined>();
    saveGlobal.mockReturnValue(saving.promise);
    mount();
    await openDialog();
    fillPlace();
    fillAuthor();
    await user.click(submit());
    await flush();
    expect(saveGlobal.mock.calls).toEqual([["Sam Doe", "sam@example.com"]]);
    expect(createRepo).not.toHaveBeenCalled();
    expect(submit()).toHaveAccessibleDescription("Creating the repository…");
    saving.resolve(undefined);
    await waitFor(() => expect(createRepo).toHaveBeenCalledTimes(1));
    expect(createRepo.mock.calls[0][0].identity).toBeNull();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("has the create looked at after the name and before the save", async () => {
    const user = userEvent.setup();
    const looking = held<undefined>();
    look.mockReturnValueOnce(looking.promise);
    mount();
    await openDialog();
    fillPlace();
    fill(box("Description"), " tides ");
    fillAuthor();
    await user.click(submit());
    await waitFor(() => expect(look).toHaveBeenCalledTimes(1));
    expect(usable).toHaveBeenCalledTimes(1);
    await flush();
    expect(saveGlobal).not.toHaveBeenCalled();
    expect(createRepo).not.toHaveBeenCalled();
    looking.resolve(undefined);
    await waitFor(() => expect(createRepo).toHaveBeenCalledTimes(1));
    const [options] = createRepo.mock.calls[0];
    expect(options).toMatchObject({ description: "tides", identity: null });
    expect(look.mock.calls).toEqual([
      [
        {
          ...options,
          identity: { name: "Sam Doe", email: "sam@example.com" },
        },
      ],
    ]);
    const order = [usable, look, saveGlobal, createRepo].map(
      (call) => call.mock.invocationCallOrder[0],
    );
    expect(order).toEqual(order.toSorted((a, b) => a - b));
  });

  it("saves and makes nothing when the create would be refused, and can be pressed again", async () => {
    const user = userEvent.setup();
    look.mockRejectedValueOnce({
      kind: "invalidArgument",
      message: "invalid argument: /code/harbor already exists and is not empty",
    });
    mount();
    await openDialog();
    fillPlace();
    fillAuthor();
    await user.click(submit());
    await waitFor(() =>
      expect(failed.mock.calls.map(([text]) => text)).toEqual([
        "/code/harbor already exists and is not empty",
      ]),
    );
    await waitFor(() =>
      expect(submit()).not.toHaveAttribute("aria-disabled", "true"),
    );
    expect(saveGlobal).not.toHaveBeenCalled();
    expect(createRepo).not.toHaveBeenCalled();
    expect(box("Name")).toHaveValue("harbor");
    expect(box("Your name")).toHaveValue("  Sam Doe ");
    expect(box("Your email")).toHaveValue(" sam@example.com ");
    await user.click(submit());
    await waitFor(() => expect(createRepo).toHaveBeenCalledTimes(1));
    expect(saveGlobal).toHaveBeenCalledTimes(1);
  });

  it("makes nothing when the save fails", async () => {
    const user = userEvent.setup();
    saveGlobal.mockRejectedValue(new Error("could not lock config file"));
    mount();
    await openDialog();
    fillPlace();
    fillAuthor();
    await user.click(submit());
    await flush();
    expect(failed.mock.calls.map(([text]) => text)).toEqual([
      "could not lock config file",
    ]);
    expect(createRepo).not.toHaveBeenCalled();
    expect(box("Your name")).toHaveValue("  Sam Doe ");
    expect(submit()).not.toHaveAttribute("aria-disabled", "true");
  });

  it("keeps the fields, and the focus in one, through a run whose create fails", async () => {
    const user = userEvent.setup();
    const creating = held<CreatedRepo>();
    createRepo.mockReturnValueOnce(creating.promise);
    saveGlobal.mockImplementation(async () => {
      identityOf.mockResolvedValue(KNOWN);
      return undefined;
    });
    mount();
    await openDialog();
    fillPlace();
    fillAuthor();
    const email = box("Your email");
    act(() => email.focus());
    await user.keyboard("{Enter}");
    await waitFor(() => expect(createRepo).toHaveBeenCalledTimes(1));
    // The save re-read the question, whose answer is "known" now.
    expect(identityOf.mock.calls).toEqual([[null], [null]]);
    expect(box("Your email")).toBe(email);
    expect(email).toHaveFocus();
    creating.reject({
      kind: "invalidArgument",
      message: "invalid argument: /code/harbor already exists and is not empty",
    });
    await flush();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(box("Your email")).toBe(email);
    expect(email).toHaveFocus();
    // Nothing that makes a commit: no fields, and nothing to save.
    await user.click(readme());
    expect(field("Your name")).toBeNull();
    await user.click(readme());
    expect(box("Your name")).toHaveValue("  Sam Doe ");
    await user.click(submit());
    await waitFor(() => expect(createRepo).toHaveBeenCalledTimes(2));
    expect(saveGlobal).toHaveBeenCalledTimes(2);
  });

  it("needs neither when nothing is committed", async () => {
    const user = userEvent.setup();
    mount();
    await openDialog();
    await user.click(readme());
    expect(field("Your name")).toBeNull();
    fillPlace();
    await user.click(submit());
    await waitFor(() => expect(createRepo).toHaveBeenCalledTimes(1));
    expect(createRepo.mock.calls[0][0]).toMatchObject({
      initReadme: false,
      identity: null,
    });
    expect(saveGlobal).not.toHaveBeenCalled();
  });

  it.each(["Git ignore", "License"])(
    "asks for a chosen %s too, and focus stays on the select",
    async (label) => {
      const user = userEvent.setup();
      mount();
      await openDialog();
      await user.click(readme());
      expect(field("Your name")).toBeNull();
      const select = screen.getByRole("combobox", { name: label });
      select.focus();
      await user.keyboard("{ArrowDown}");
      await screen.findByRole("listbox");
      await user.keyboard("{ArrowDown}{Enter}");
      await waitFor(() => expect(field("Your name")).not.toBeNull());
      await waitFor(() => expect(select).toHaveFocus());
      await user.keyboard("{ArrowDown}");
      await screen.findByRole("listbox");
      await user.keyboard("{Home}{Enter}");
      await waitFor(() => expect(field("Your name")).toBeNull());
      await waitFor(() => expect(select).toHaveFocus());
    },
  );

  it("starts with the half Git has, and never over what was typed", async () => {
    const user = userEvent.setup();
    const reading = held<{ name: string; email: string }>();
    readGlobal.mockReturnValue(reading.promise);
    mount();
    await openDialog();
    fill(box("Your email"), "typed@example.com");
    reading.resolve({ name: "Sam Global", email: "late@example.com" });
    await waitFor(() => expect(box("Your name")).toHaveValue("Sam Global"));
    expect(box("Your email")).toHaveValue("typed@example.com");
    // An emptied field was edited too.
    await user.clear(box("Your name"));
    await user.click(readme());
    await user.click(readme());
    await flush();
    expect(box("Your name")).toHaveValue("");
    // The next draft starts from Git's own again.
    await closeDialog();
    await openDialog();
    await waitFor(() => expect(box("Your name")).toHaveValue("Sam Global"));
    expect(box("Your email")).toHaveValue("late@example.com");
  });

  it("never flashes the old answer after the name was saved elsewhere", async () => {
    mount();
    await openDialog();
    expect(field("Your name")).not.toBeNull();
    await closeDialog();
    const read = held<CommitIdentity>();
    identityOf.mockReturnValue(read.promise);
    const added = watchAdded();
    await openDialog();
    expect(field("Your name")).toBeNull();
    read.resolve(KNOWN);
    await flush();
    expect(field("Your name")).toBeNull();
    expect(added()).toEqual([]);
  });

  it("goes away when Git learns the name mid-draft, with focus still in the dialog", async () => {
    const client = mount();
    await openDialog();
    act(() => box("Your name").focus());
    identityOf.mockResolvedValue(KNOWN);
    await act(() => client.refetchQueries({ queryKey: ["commit-identity"] }));
    await waitFor(() => expect(field("Your name")).toBeNull());
    await flush();
    expect(screen.getByRole("dialog")).toHaveFocus();
  });
});

describe("a config that names authors per folder", () => {
  /** Unknown for every folder but the ones named. */
  const knownIn = (...folders: string[]) =>
    identityOf.mockImplementation(async (path) =>
      path !== null && folders.includes(path) ? KNOWN : BY_FOLDER,
    );

  it("waits for a name and a path, then saves in the new repository alone", async () => {
    const user = userEvent.setup();
    knownIn();
    mount();
    await openDialog();
    expect(field("Your name")).toBeNull();
    fill(box("Local path"), " /code ");
    await pause(350);
    expect(field("Your name")).toBeNull();
    expect(foldersAsked()).toEqual([]);
    fill(box("Name"), " harbor ");
    await waitFor(() => expect(field("Your name")).not.toBeNull());
    expect(foldersAsked()).toEqual(["/code/harbor"]);
    expect(screen.getByRole("group", { name: FOLDER_TEXT })).toBeVisible();
    fillAuthor();
    await user.click(submit());
    await waitFor(() => expect(createRepo).toHaveBeenCalledTimes(1));
    expect(createRepo.mock.calls[0][0].identity).toEqual({
      name: "Sam Doe",
      email: "sam@example.com",
    });
    expect(look).not.toHaveBeenCalled();
    expect(saveGlobal).not.toHaveBeenCalled();
  });

  it("shows nothing for a folder Git has a name for", async () => {
    const user = userEvent.setup();
    knownIn("/code/harbor");
    mount();
    await openDialog();
    fillPlace();
    await waitFor(() => expect(foldersAsked()).toContain("/code/harbor"));
    await flush();
    expect(field("Your name")).toBeNull();
    await user.click(submit());
    await waitFor(() => expect(createRepo).toHaveBeenCalledTimes(1));
    expect(createRepo.mock.calls[0][0].identity).toBeNull();
  });

  it("keeps the fields on screen while another folder is asked about", async () => {
    knownIn();
    mount();
    await openDialog();
    fillPlace();
    await waitFor(() => expect(field("Your name")).not.toBeNull());
    const input = box("Your name");
    const next = held<CommitIdentity>();
    identityOf.mockReturnValueOnce(next.promise);
    fill(box("Name"), "harbor2");
    await waitFor(() => expect(foldersAsked()).toContain("/code/harbor2"));
    expect(box("Your name")).toBe(input);
    next.resolve(BY_FOLDER);
    await flush();
    expect(box("Your name")).toBe(input);
    // One Git does have a name for takes them away.
    knownIn("/code/harbor23");
    fill(box("Name"), "harbor23");
    await waitFor(() => expect(field("Your name")).toBeNull());
  });

  it("starts no draft from an earlier answer about the same folder", async () => {
    knownIn();
    mount();
    await openDialog();
    fillPlace();
    await waitFor(() => expect(field("Your name")).not.toBeNull());
    await closeDialog();
    knownIn("/code/harbor");
    const added = watchAdded();
    await openDialog();
    fillPlace();
    await waitFor(() =>
      expect(foldersAsked()).toEqual(["/code/harbor", "/code/harbor"]),
    );
    await flush();
    expect(added()).toEqual([]);
  });

  it("shows no earlier folder's answer once the path was emptied", async () => {
    const user = userEvent.setup();
    knownIn("/code/pier");
    mount();
    await openDialog();
    fillPlace();
    await waitFor(() => expect(field("Your name")).not.toBeNull());
    await user.clear(box("Name"));
    expect(field("Your name")).toBeNull();
    await pause(350);
    const added = watchAdded();
    fill(box("Name"), "pier");
    await waitFor(() => expect(foldersAsked()).toContain("/code/pier"));
    await flush();
    expect(added()).toEqual([]);
  });
});

describe("an answer belongs to the folder it is about", () => {
  /** `/work/harbor` has a name of its own, no other folder has. */
  beforeEach(() => {
    identityOf.mockImplementation(async (path) =>
      path === "/work/harbor" ? KNOWN : BY_FOLDER,
    );
  });
  async function openWithFields() {
    mount();
    await openDialog();
    fillPlace();
    await waitFor(() => expect(field("Your name")).not.toBeNull());
    fillAuthor();
  }

  it("lets go of the fields when the draft moves to a folder with a name, after a failed press", async () => {
    const user = userEvent.setup();
    createRepo.mockRejectedValueOnce(new Error("not empty"));
    await openWithFields();
    await user.click(submit());
    await waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
    expect(field("Your name")).not.toBeNull();
    fill(box("Local path"), "/work");
    await waitFor(() => expect(field("Your name")).toBeNull());
    await user.click(submit());
    await waitFor(() => expect(createRepo).toHaveBeenCalledTimes(2));
    expect(createRepo.mock.calls[1][0]).toMatchObject({
      parentDir: "/work",
      identity: null,
    });
    expect(saveGlobal).not.toHaveBeenCalled();
  });

  it.each([
    ["has a name", async () => KNOWN, false],
    ["has none", async () => BY_FOLDER, true],
    [
      "can't be asked about",
      async () => {
        throw new Error("no git");
      },
      false,
    ],
  ] as const)(
    "asks before a press made ahead of the question, for a folder that %s",
    async (_name, about, writes) => {
      const user = userEvent.setup();
      await openWithFields();
      identityOf.mockImplementation(async (path) =>
        path === "/work/harbor" ? about() : BY_FOLDER,
      );
      fill(box("Local path"), "/work");
      expect(field("Your name")).not.toBeNull();
      await user.click(submit());
      await waitFor(() => expect(createRepo).toHaveBeenCalledTimes(1));
      expect(createRepo.mock.calls[0][0]).toMatchObject({
        parentDir: "/work",
        identity: writes ? { name: "Sam Doe", email: "sam@example.com" } : null,
      });
      expect(foldersAsked()).toContain("/work/harbor");
      expect(saveGlobal).not.toHaveBeenCalled();
    },
  );

  it("keeps a global ask across a change of folder", async () => {
    const user = userEvent.setup();
    identityOf.mockResolvedValue(NOBODY);
    saveGlobal.mockImplementation(async () => {
      identityOf.mockResolvedValue(KNOWN);
      return undefined;
    });
    createRepo.mockRejectedValueOnce(new Error("not empty"));
    mount();
    await openDialog();
    fillPlace();
    fillAuthor();
    await user.click(submit());
    await waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
    fill(box("Local path"), "/work");
    await pause(350);
    expect(screen.getByRole("group", { name: GLOBAL_TEXT })).toBeVisible();
    await user.click(submit());
    await waitFor(() => expect(createRepo).toHaveBeenCalledTimes(2));
    expect(saveGlobal).toHaveBeenCalledTimes(2);
    expect(foldersAsked()).toEqual([]);
  });

  /** Presses for /work/harbor before the dialog has asked about it by itself. */
  async function pressAhead(user: ReturnType<typeof userEvent.setup>) {
    await openWithFields();
    const about = held<CommitIdentity>();
    identityOf.mockImplementation(async (path) =>
      path === "/work/harbor" ? about.promise : BY_FOLDER,
    );
    fill(box("Local path"), "/work");
    await user.click(submit());
    await waitFor(() => expect(foldersAsked()).toContain("/work/harbor"));
    return about;
  }

  it("keeps the fields asked for by a press made ahead, for the rest of the draft", async () => {
    const user = userEvent.setup();
    createRepo.mockRejectedValueOnce(new Error("not empty"));
    const about = await pressAhead(user);
    about.resolve(BY_FOLDER);
    await waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
    const input = box("Your name");
    // The dialog asks about the folder itself by then, so a refetch reaches the screen.
    await pause(350);
    const before = foldersAsked().length;
    identityOf.mockImplementation(async (path) =>
      path === "/work/harbor" ? KNOWN : BY_FOLDER,
    );
    await act(() =>
      client.refetchQueries({ queryKey: ["commit-identity", "/work/harbor"] }),
    );
    expect(foldersAsked().length).toBeGreaterThan(before);
    await flush();
    expect(field("Your name")).toBe(input);
  });

  it("shows nothing on a reopened dialog from a press made ahead", async () => {
    const user = userEvent.setup();
    const about = await pressAhead(user);
    await closeDialog();
    await openDialog();
    about.resolve(BY_FOLDER);
    await waitFor(() => expect(createRepo).toHaveBeenCalledTimes(1));
    identityOf.mockImplementation(async (path) =>
      path === "/work/harbor" ? KNOWN : BY_FOLDER,
    );
    // Past the typing delay, or the folder left behind would still count as typed.
    await pause(350);
    const added = watchAdded();
    fill(box("Name"), "harbor");
    fill(box("Local path"), "/work");
    await pause(350);
    expect(added()).toEqual([]);
    expect(field("Your name")).toBeNull();
  });

  it("drops a refusal's ask with its folder, and toasts when the draft left it mid-run", async () => {
    const user = userEvent.setup();
    identityOf.mockImplementation(async (path) =>
      path === null ? KNOWN : BY_FOLDER,
    );
    createRepo.mockRejectedValueOnce(REFUSED);
    mount();
    await openDialog();
    fillPlace();
    await user.click(submit());
    await waitFor(() => expect(field("Your name")).toHaveFocus());
    fill(box("Local path"), "/work");
    expect(field("Your name")).toBeNull();
    const creating = held<CreatedRepo>();
    createRepo.mockReturnValueOnce(creating.promise);
    await user.click(submit());
    fill(box("Local path"), "/elsewhere");
    creating.reject(REFUSED);
    await waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
    expect(field("Your name")).toBeNull();
  });
});

describe("a typed name Git can't use", () => {
  const REFUSAL =
    "Git can't use this name: it has only punctuation that Git leaves out.";
  const COMMA = { name: ",", email: "sam@example.com" };
  const SAVED = { name: "Sam Doe", email: "sam@example.com" };
  const typeComma = () => {
    fillAuthor();
    fill(box("Your name"), " , ");
  };
  const nothingDone = () => {
    expect(saveGlobal).not.toHaveBeenCalled();
    expect(createRepo).not.toHaveBeenCalled();
  };
  const noError = () => {
    expect(box("Your name")).not.toHaveAttribute("aria-invalid");
    expect(box("Your name")).not.toHaveAccessibleDescription();
    expect(screen.queryByText(REFUSAL)).toBeNull();
  };
  const isRefused = () => {
    expect(box("Your name")).toHaveAttribute("aria-invalid", "true");
    expect(box("Your name")).toHaveAccessibleDescription(REFUSAL);
    expect(submit()).toHaveAttribute("aria-disabled", "true");
    expect(submit()).toHaveAccessibleDescription(REFUSAL);
  };
  const toasted = () =>
    expect(failed.mock.calls).toEqual([
      [
        "Git can't use your name",
        {
          description:
            '"," has only punctuation that Git leaves out. Nothing was created.',
          duration: 8000,
        },
      ],
    ]);
  async function openOn(answer: CommitIdentity) {
    identityOf.mockResolvedValue(answer);
    mount();
    await openDialog();
    fillPlace();
    await waitFor(() => expect(field("Your name")).not.toBeNull());
    typeComma();
  }

  it.each([
    ["globally", NOBODY],
    ["in the repository", BY_FOLDER],
  ] as const)(
    "is refused on its field before anything is saved %s, until it is changed",
    async (_where, answer) => {
      const user = userEvent.setup();
      await openOn(answer);
      noError();
      await user.click(submit());
      await waitFor(() => expect(box("Your name")).toHaveFocus());
      isRefused();
      expect(usable.mock.calls).toEqual([[null, COMMA]]);
      // jsdom has no layout: this shows only that the error is asked into view too.
      const [[shown], ...more] = vi.mocked(revealFocusLanding).mock.calls;
      expect(more).toEqual([]);
      expect(shown).toContainElement(box("Your name"));
      expect(shown).toHaveTextContent(REFUSAL);
      expect(shown).not.toContainElement(box("Your email"));
      nothingDone();
      await user.keyboard("{Enter}");
      await flush();
      expect(usable).toHaveBeenCalledTimes(1);
      nothingDone();
      expect(failed).not.toHaveBeenCalled();
      fill(box("Your name"), "Sam Doe");
      noError();
      expect(submit()).not.toHaveAttribute("aria-disabled", "true");
      await user.click(submit());
      await waitFor(() => expect(createRepo).toHaveBeenCalledTimes(1));
      const global = answer === NOBODY;
      expect(saveGlobal.mock.calls).toEqual(
        global ? [["Sam Doe", "sam@example.com"]] : [],
      );
      expect(createRepo.mock.calls[0][0].identity).toEqual(
        global ? null : SAVED,
      );
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    },
  );

  it("asks again about the same name in the next draft", async () => {
    const user = userEvent.setup();
    await openOn(NOBODY);
    await user.click(submit());
    await waitFor(() => isRefused());
    await closeDialog();
    await openDialog();
    fillPlace();
    typeComma();
    noError();
    expect(submit()).not.toHaveAttribute("aria-disabled", "true");
    await user.click(submit());
    await waitFor(() => isRefused());
    expect(usable).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["globally", NOBODY],
    ["in the repository", BY_FOLDER],
  ] as const)(
    "leaves a repository name that can't be used to the create's own words (%s)",
    async (_where, answer) => {
      const user = userEvent.setup();
      identityOf.mockResolvedValue(answer);
      // Git fails on the path itself when it is asked about such a folder.
      usable.mockImplementation(async (path) => {
        if (path !== null)
          throw {
            kind: "git",
            code: 128,
            message: `fatal: unable to access '${path}/.git/config'`,
          };
        return KNOWN;
      });
      const global = answer === NOBODY;
      // The look a global save waits for refuses with the create's own words.
      (global ? look : createRepo).mockRejectedValueOnce({
        kind: "invalidArgument",
        message: "invalid argument: invalid repository name: what: next",
      });
      mount();
      await openDialog();
      fillPlace("what: next");
      await waitFor(() => expect(field("Your name")).not.toBeNull());
      fillAuthor();
      await user.click(submit());
      await waitFor(() =>
        expect(failed.mock.calls.map(([text]) => text)).toEqual([
          "Invalid repository name: what: next",
        ]),
      );
      await flush();
      expect(look).toHaveBeenCalledTimes(global ? 1 : 0);
      expect(saveGlobal).not.toHaveBeenCalled();
      expect(createRepo).toHaveBeenCalledTimes(global ? 0 : 1);
    },
  );

  it("holds nothing once the commit is planned no more, and still stands in another folder", async () => {
    const user = userEvent.setup();
    await openOn(NOBODY);
    await user.click(submit());
    await waitFor(() => isRefused());
    fill(box("Local path"), "/work");
    isRefused();
    await user.click(readme());
    expect(screen.queryByText(REFUSAL)).toBeNull();
    expect(submit()).not.toHaveAttribute("aria-disabled", "true");
    await user.click(readme());
    isRefused();
    await user.click(readme());
    await user.click(submit());
    await waitFor(() => expect(createRepo).toHaveBeenCalledTimes(1));
    expect(usable).toHaveBeenCalledTimes(1);
    expect(saveGlobal).not.toHaveBeenCalled();
  });

  it("toasts when the question itself fails, with nothing saved or made", async () => {
    const user = userEvent.setup();
    await openOn(NOBODY);
    usable.mockRejectedValueOnce(new Error("no git"));
    await user.click(submit());
    await waitFor(() =>
      expect(failed.mock.calls.map(([text]) => text)).toEqual(["no git"]),
    );
    nothingDone();
    noError();
    expect(submit()).not.toHaveAttribute("aria-disabled", "true");
  });

  /** Presses, and holds Git's answer about the name. */
  async function pressAndHold(answer: CommitIdentity = NOBODY) {
    const user = userEvent.setup();
    const asking = held<CommitIdentity>();
    await openOn(answer);
    usable.mockReturnValueOnce(asking.promise);
    await user.click(submit());
    await waitFor(() => expect(usable).toHaveBeenCalledTimes(1));
    return { user, asking };
  }

  it("is told in a toast when the dialog closed while it was asked", async () => {
    const { asking } = await pressAndHold();
    await closeDialog();
    asking.resolve(NOBODY);
    await waitFor(() => toasted());
    nothingDone();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("is told in a toast, and leaves a dialog reopened since alone", async () => {
    const { asking } = await pressAndHold();
    await closeDialog();
    await openDialog();
    typeComma();
    act(() => box("Name").focus());
    asking.resolve(NOBODY);
    await flush();
    noError();
    expect(box("Name")).toHaveFocus();
    nothingDone();
    toasted();
  });

  it("is told in a toast when nothing is to be committed any more", async () => {
    const { user, asking } = await pressAndHold();
    await user.click(readme());
    asking.resolve(NOBODY);
    await waitFor(() => toasted());
    nothingDone();
    expect(field("Your name")).toBeNull();
    // The same name is still refused once the fields are back.
    await user.click(readme());
    isRefused();
  });

  it("is told in a toast when the draft names another folder by then", async () => {
    const { asking } = await pressAndHold(BY_FOLDER);
    identityOf.mockImplementation(async (path) =>
      path === "/work/harbor" ? KNOWN : BY_FOLDER,
    );
    fill(box("Local path"), "/work");
    await waitFor(() => expect(field("Your name")).toBeNull());
    asking.resolve(NOBODY);
    await waitFor(() => toasted());
    nothingDone();
  });

  it("is told in a toast, with the focus left alone, when the name was changed while it was asked", async () => {
    const { asking } = await pressAndHold();
    fill(box("Your name"), "Sam Doe");
    act(() => box("Your email").focus());
    asking.resolve(NOBODY);
    await flush();
    noError();
    expect(box("Your email")).toHaveFocus();
    expect(submit()).not.toHaveAttribute("aria-disabled", "true");
    nothingDone();
    toasted();
  });
});

it("has every repository read its author again after a global save", async () => {
  const user = userEvent.setup();
  identityOf.mockResolvedValue(NOBODY);
  mount();
  const keys = [
    ["repo", "/a", "user-identity"],
    ["repo", "/b", "user-identity"],
    ["repo", "/a", "status"],
  ];
  for (const key of keys) client.setQueryData(key, {});
  await openDialog();
  fillPlace();
  fillAuthor();
  await user.click(submit());
  await waitFor(() => expect(createRepo).toHaveBeenCalledTimes(1));
  expect(keys.map((key) => client.getQueryState(key)?.isInvalidated)).toEqual([
    true,
    true,
    false,
  ]);
});

describe("first reads around a save of Git's settings", () => {
  const SAM = { name: "Sam Doe", email: "sam@example.com" };
  const OLD = { name: "", email: "" };
  const readAll = () => {
    const user = useUserIdentity("/a");
    const global = useGlobalIdentity();
    const commit = useQuery(commitIdentityOptions(null));
    return [user.data, global.data, commit.data];
  };
  const hook = <T,>(use: () => T) =>
    renderHook(use, {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
  beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  it.each([
    { began: "before", ended: "after" },
    { began: "during", ended: "after" },
    { began: "before", ended: "during" },
  ])(
    "of the author are asked again when they began $began a global save and end $ended it",
    async ({ began, ended }) => {
      const identity = held<typeof OLD>();
      const answer = held<CommitIdentity>();
      readUser.mockResolvedValue(SAM).mockReturnValueOnce(identity.promise);
      readGlobal.mockResolvedValue(SAM).mockReturnValueOnce(identity.promise);
      identityOf.mockResolvedValue(KNOWN).mockReturnValueOnce(answer.promise);
      const saving = held<undefined>();
      saveGlobal.mockReturnValue(saving.promise);
      const answerOld = () => {
        identity.resolve(OLD);
        answer.resolve(NOBODY);
      };
      const save = hook(useSetGlobalIdentity);
      let reads = began === "before" ? hook(readAll) : null;
      let saved = false;
      await act(async () => {
        void save.result.current.mutateAsync(SAM).then(() => {
          saved = true;
        });
      });
      reads ??= hook(readAll);
      if (ended === "during") answerOld();
      await flush();
      expect(saved).toBe(false);
      saving.resolve(undefined);
      await flush();
      answerOld();
      await flush();
      expect(reads.result.current).toEqual([SAM, SAM, KNOWN]);
      expect(saved).toBe(true);
      for (const read of [readUser, readGlobal, identityOf])
        expect(read).toHaveBeenCalledTimes(2);
    },
  );

  /** Holds the first answer of `read`; the next ones are `now`. */
  function holdFirst<T>(
    read: { mockReset: () => unknown } & {
      mockResolvedValue: (value: T) => {
        mockReturnValueOnce: (value: Promise<T>) => unknown;
      };
    },
    old: T,
    now: T,
  ) {
    const first = held<T>();
    read.mockReset();
    read.mockResolvedValue(now).mockReturnValueOnce(first.promise);
    return () => first.resolve(old);
  }

  it.each([
    {
      what: "a repository's own author",
      hold: () => [
        holdFirst(vi.mocked(api.gitLocalIdentity), OLD, SAM),
        holdFirst(readUser, OLD, SAM),
      ],
      reads: [api.gitLocalIdentity, api.gitUserIdentity],
      useReads: () => [useLocalIdentity("/a").data, useUserIdentity("/a").data],
      useSave: () => {
        const { mutateAsync } = useSetLocalIdentity("/a");
        return () => mutateAsync(SAM);
      },
      now: [SAM, SAM],
    },
    {
      what: "the default branch",
      hold: () => [
        holdFirst(vi.mocked(api.gitGlobalDefaultBranch), "main", "trunk"),
      ],
      reads: [api.gitGlobalDefaultBranch],
      useReads: () => [useGlobalDefaultBranch().data],
      useSave: () => {
        const { mutateAsync } = useSetGlobalDefaultBranch();
        return () => mutateAsync("trunk");
      },
      now: ["trunk"],
    },
    {
      what: "the line endings",
      hold: () => [holdFirst(vi.mocked(api.gitGlobalAutocrlf), "", "input")],
      reads: [api.gitGlobalAutocrlf],
      useReads: () => [useGlobalAutocrlf().data],
      useSave: () => {
        const { mutateAsync } = useSetGlobalAutocrlf();
        return () => mutateAsync("input");
      },
      now: ["input"],
    },
  ])(
    "of $what are asked again after a save of it",
    async ({ hold, reads, useReads, useSave, now }) => {
      const answers = hold();
      const shown = hook<unknown[]>(useReads);
      const save = hook(useSave);
      await act(async () => {
        void save.result.current();
      });
      await flush();
      for (const answerOld of answers) answerOld();
      await flush();
      expect(shown.result.current).toEqual(now);
      for (const read of reads) expect(read).toHaveBeenCalledTimes(2);
    },
  );

  it("of a repository's author don't hold a global save up", async () => {
    const read = held<typeof OLD>();
    readUser.mockReturnValue(read.promise);
    hook(() => useUserIdentity("/a"));
    const save = hook(useSetGlobalIdentity);
    await act(() => save.result.current.mutateAsync(SAM));
    expect(readUser).toHaveBeenCalledTimes(2);
  });
});

it("scrolls the fields between a header and buttons that stay", async () => {
  identityOf.mockResolvedValue(NOBODY);
  mount();
  await openDialog();
  const dialog = screen.getByRole("dialog");
  expect(dialog).toHaveClass("flex", "flex-col", "max-h-[85vh]");
  const body = box("Name").closest<HTMLElement>(".overflow-y-auto");
  expect(body).toHaveClass("min-h-0", "flex-1");
  expect(body).toContainElement(box("Your email"));
  expect(body).not.toContainElement(submit());
  expect(body).not.toContainElement(screen.getByRole("heading"));
});

describe("Git refuses although nobody was asked", () => {
  /** Known in general, unknown for the folder once asked again. */
  const staleAnswer = (again: CommitIdentity) =>
    identityOf.mockImplementation(async (path) =>
      path === null ? KNOWN : again,
    );

  it.each([
    ["globally", NOBODY, GLOBAL_TEXT],
    ["in the repository", BY_FOLDER, FOLDER_TEXT],
  ] as const)(
    "shows the fields on their name, and the next press saves %s",
    async (_where, again, text) => {
      const user = userEvent.setup();
      staleAnswer(again);
      createRepo.mockRejectedValueOnce(REFUSED);
      mount();
      await openDialog();
      fill(box("Description"), "kept");
      fillPlace();
      act(() => box("Name").focus());
      await user.keyboard("{Enter}");
      await waitFor(() => expect(field("Your name")).toHaveFocus());
      expect(screen.getByRole("group", { name: text })).toBeVisible();
      expect(foldersAsked()).toEqual(["/code/harbor"]);
      expect(failed).not.toHaveBeenCalled();
      expect(box("Name")).toHaveValue("harbor");
      expect(box("Description")).toHaveValue("kept");
      expect(box("Local path")).toHaveValue("/code");
      expect(submit()).toHaveAccessibleDescription(HELD);
      fillAuthor();
      await user.click(submit());
      await waitFor(() => expect(createRepo).toHaveBeenCalledTimes(2));
      const author = { name: "Sam Doe", email: "sam@example.com" };
      expect(createRepo.mock.calls[1][0].identity).toEqual(
        again.kind === "unknown" && again.perFolder ? author : null,
      );
      expect(saveGlobal).toHaveBeenCalledTimes(again === NOBODY ? 1 : 0);
    },
  );

  const identityToast = () => {
    expect(failed.mock.calls.map(([text]) => text)).toEqual([
      "Git doesn't have your name and email yet",
    ]);
  };

  it.each([
    ["Git has a name for it by then", async () => KNOWN],
    [
      "the question fails",
      async () => {
        throw new Error("no git");
      },
    ],
  ])("toasts when %s", async (_name, again) => {
    const user = userEvent.setup();
    identityOf.mockImplementation(async (path) =>
      path === null ? KNOWN : again(),
    );
    createRepo.mockRejectedValueOnce(REFUSED);
    mount();
    await openDialog();
    fillPlace();
    await user.click(submit());
    await waitFor(() => identityToast());
    expect(field("Your name")).toBeNull();
    expect(screen.getByRole("dialog")).toBeVisible();
  });

  it.each([false, true])(
    "toasts once the dialog closed (reopened: %s)",
    async (reopened) => {
      const user = userEvent.setup();
      staleAnswer(NOBODY);
      const creating = held<CreatedRepo>();
      createRepo.mockReturnValueOnce(creating.promise);
      mount();
      await openDialog();
      fillPlace();
      await user.click(submit());
      await closeDialog();
      if (reopened) await openDialog();
      creating.reject(REFUSED);
      await waitFor(() => identityToast());
      expect(field("Your name")).toBeNull();
      expect(foldersAsked()).toEqual([]);
    },
  );

  // Git took the name when asked, so this is a refusal the question couldn't foresee.
  it("toasts when the fields were showing, and keeps them", async () => {
    const user = userEvent.setup();
    identityOf.mockResolvedValue(NOBODY);
    createRepo.mockRejectedValueOnce(REFUSED);
    mount();
    await openDialog();
    fillPlace();
    fillAuthor();
    await user.click(submit());
    await waitFor(() => identityToast());
    expect(foldersAsked()).toEqual([]);
    expect(box("Your name")).toHaveValue("  Sam Doe ");
    expect(box("Your name")).not.toHaveAttribute("aria-invalid");
  });

  it("toasts when nothing is to be committed any more", async () => {
    const user = userEvent.setup();
    staleAnswer(NOBODY);
    const creating = held<CreatedRepo>();
    createRepo.mockReturnValueOnce(creating.promise);
    mount();
    await openDialog();
    fillPlace();
    await user.click(submit());
    await user.click(readme());
    creating.reject(REFUSED);
    await waitFor(() => identityToast());
  });
});

describe("a name that outranks the user's, which Git can't use", () => {
  const OUTRANKED: CommitIdentity = { kind: "outranked" };
  const GIT_LINE = "fatal: name consists only of disallowed characters: ,";

  it.each([
    [
      "a setting in a file",
      "Git can't use the name in committer.name, which comes before yours: it's blank or has only punctuation that Git leaves out. Change or remove it in C:/Users/sam/.gitconfig, then try again.",
    ],
    [
      "an environment variable",
      "Git can't use the name in GIT_AUTHOR_NAME, which comes before yours: it's blank or has only punctuation that Git leaves out. Change or remove that environment variable, then restart GitDesktop.",
    ],
  ])(
    "asks for no name, says so in a toast, and can be pressed again (%s)",
    async (_from, sentence) => {
      const user = userEvent.setup();
      identityOf.mockResolvedValue(OUTRANKED);
      createRepo.mockRejectedValueOnce({
        kind: "command",
        message: `${sentence}\n${GIT_LINE}`,
      });
      mount();
      await openDialog();
      fillPlace();
      expect(field("Your name")).toBeNull();
      expect(field("Your email")).toBeNull();
      expect(submit()).not.toHaveAttribute("aria-disabled", "true");
      await user.click(submit());
      await waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
      expect(createRepo).toHaveBeenCalledTimes(1);
      expect(createRepo.mock.calls[0][0].identity).toBeNull();
      const [text, shown] = failed.mock.calls[0];
      expect(text).toBe(sentence);
      // Details alone: no Open Settings, which could not mend this name.
      expect(shown).toMatchObject({
        description: undefined,
        action: { label: "Details" },
        cancel: undefined,
      });
      expect(field("Your name")).toBeNull();
      expect(saveGlobal).not.toHaveBeenCalled();
      expect(screen.getByRole("dialog")).toBeVisible();
      expect(box("Name")).toHaveValue("harbor");
      await waitFor(() =>
        expect(submit()).not.toHaveAttribute("aria-disabled", "true"),
      );
      await user.click(submit());
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(createRepo).toHaveBeenCalledTimes(2);
      expect(vi.mocked(toast.success).mock.calls).toEqual([["Created harbor"]]);
      expect(failed).toHaveBeenCalledTimes(1);
      expect(saveGlobal).not.toHaveBeenCalled();
    },
  );
});

describe("a repository that was made, but not all of it", () => {
  it.each([
    [true, "Created harbor, but its first commit didn't finish"],
    [false, "Created harbor, but its description wasn't saved"],
  ])(
    "opens, with a toast in place of the success one (commit planned: %s)",
    async (committing, title) => {
      const user = userEvent.setup();
      createRepo.mockResolvedValue(made(HOOK_SAID_NO));
      mount();
      await openDialog();
      if (!committing) await user.click(readme());
      fillPlace();
      await user.click(submit());
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(openFinishedRepo).toHaveBeenCalledTimes(1);
      expect(failed).toHaveBeenCalledTimes(1);
      expect(failed.mock.calls[0][0]).toBe(title);
      expect(failed.mock.calls[0][1]).toMatchObject({
        description: "the hook said no",
        action: { label: "Copy" },
      });
      expect(toast.success).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["validateRepo", null],
    ["validateRepo", HOOK_SAID_NO],
    ["openFinishedRepo", null],
  ] as const)(
    "closes the dialog when %s fails (setup error: %o)",
    async (step, setupError) => {
      const user = userEvent.setup();
      createRepo.mockResolvedValue(made(setupError));
      const dubious = {
        kind: "git",
        message: "fatal: detected dubious ownership in repository",
      };
      if (step === "validateRepo")
        vi.mocked(api.validateRepo).mockRejectedValue(dubious);
      else vi.mocked(openFinishedRepo).mockRejectedValue(dubious);
      mount();
      await openDialog();
      fillPlace();
      await user.click(submit());
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(failed).toHaveBeenCalledTimes(1);
      expect(failed.mock.calls[0][0]).toBe(
        "Created harbor, but it couldn't be opened",
      );
      expect(failed.mock.calls[0][1]).toMatchObject({
        description: "detected dubious ownership in repository",
        action: { label: setupError ? "Details" : "Copy" },
      });
      expect(toast.success).not.toHaveBeenCalled();
    },
  );

  it("leaves a dialog opened since alone", async () => {
    const user = userEvent.setup();
    const creating = held<CreatedRepo>();
    createRepo.mockReturnValueOnce(creating.promise);
    vi.mocked(api.validateRepo).mockRejectedValue(new Error("gone"));
    mount();
    await openDialog();
    fillPlace();
    await user.click(submit());
    await closeDialog();
    await openDialog();
    fill(box("Name"), "second");
    creating.resolve(made());
    await waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
    expect(box("Name")).toHaveValue("second");
  });
});
