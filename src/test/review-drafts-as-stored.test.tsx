// Submit and Discard go by the pending comments that are stored, not by the list on screen:
// that one is cached per checkout, and a save from another checkout can still be on its way.
// The real store and the real lookup of a repository run over a file in memory.
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Activity, createElement, useState } from "react";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { PendingReviewBar } from "@/features/pulls/PendingReviewBar";
import {
  SubmitReviewDialog,
  useEntityOpenChange,
} from "@/features/pulls/SubmitReviewDialog";
import { IDENTITY_TTL_MS } from "@/lib/git/repo-identity";
import { ACT_PENDING_REASON, OFFLINE_WRITE_REASON } from "@/lib/offline-writes";
import {
  addDraft,
  clearDrafts,
  listDrafts,
  type ReviewDraft,
  removeDraft,
  updateDraft,
} from "@/lib/pulls/review-drafts";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { putFile, resetDisk } from "./fixtures/settings-disk";
import { unmockedCommands } from "./setup";

const h = vi.hoisted(() => ({
  start: 0,
  /** How git answers for a folder. "none": it finds no repository, so the folder itself. */
  git: "found" as "found" | "none" | "silent",
  submit: vi.fn(),
}));
vi.mock(
  "@/lib/app-store-lock",
  async () => (await import("./fixtures/settings-disk")).storeLock,
);
vi.mock("@/lib/tauri/invoke", async (original) => {
  const real = await original<typeof import("@/lib/tauri/invoke")>();
  return (await import("./fixtures/settings-disk")).withStoreStep({
    ...real,
    invoke: (async (command: string, args?: { repoPath?: string }) => {
      if (command !== "git_repo_identity")
        throw new Error(`unexpected ${command}`);
      const path = args?.repoPath ?? "";
      if (h.git === "silent") throw new Error("git didn't answer");
      return h.git === "none" ? path : `${path.replace(/-tree$/, "")}/.git`;
    }) as typeof real.invoke,
  });
});
// Each test is a new start of the app: no store is open yet.
vi.mock("@/lib/plugin-store", async (original) => {
  const real = await original<typeof import("@/lib/plugin-store")>();
  return {
    ...real,
    memoizedStoreLoader: (
      ...args: Parameters<typeof real.memoizedStoreLoader>
    ) => {
      let start = -1;
      let getStore = real.memoizedStoreLoader(...args);
      return () => {
        if (start !== h.start) {
          start = h.start;
          getStore = real.memoizedStoreLoader(...args);
        }
        return getStore();
      };
    },
  };
});
vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<object>()),
  forgePrReviewSubmit: h.submit,
}));
vi.mock("@/lib/git/host", () => ({ useForgeGhHost: () => null }));
// The editor stands in as a textarea; the dialog reads value/onChange/readOnly.
vi.mock("@/components/markdown-editor", () => ({
  MarkdownEditor: ({
    value,
    onChange,
    readOnly,
    "aria-label": label,
  }: {
    value: string;
    onChange: (v: string) => void;
    readOnly?: boolean;
    "aria-label": string;
  }) => (
    <textarea
      aria-label={label}
      value={value}
      readOnly={readOnly}
      onChange={(e) => onChange(e.target.value)}
    />
  ),
}));
vi.mock("sonner", () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    message: vi.fn(),
    dismiss: vi.fn(),
  },
}));

const FILE = "pr-review-drafts.json";
const CHANGED =
  "Your pending comments have changed. Check them, then submit again.";
const UNREAD =
  "Your review wasn't submitted, because your pending comments couldn't be read.";
const NO_REPOSITORY =
  "Git doesn't find a repository here right now, so your pending comments can't be read or changed.";
const comment = (id: string): ReviewDraft => ({
  id,
  path: `src/${id}.ts`,
  line: 3,
  side: "new",
  body: `Body of ${id}.`,
  createdAt: "2026-11-01T00:00:00Z",
});
const ONE = comment("one");
const TWO = comment("two");
const THREE = comment("three");
const EDITED = "Written again.";

// What the app learned of a folder outlives a test, so each has folders of its own.
let repo = "";
let tree = "";
let id = "";
let file = putFile(FILE, null);
const seed = (values: object) => {
  file = putFile(FILE, JSON.stringify(values));
};
const storedNow = () =>
  (JSON.parse(file.text ?? "{}")[id] ?? {})["origin#7"] as
    | ReviewDraft[]
    | undefined;

let client: QueryClient;
const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });
/** Starts a write and comes back once its save is held; the result lets it go. */
async function heldWrite(write: () => Promise<void>) {
  let open: () => void = () => undefined;
  file.saveWait = new Promise<void>((resolve) => {
    open = resolve;
  });
  const saves = () => file.writes.filter((w) => w === "save").length;
  const before = saves();
  const written = write();
  // A failed test leaves nothing in the store's queue for the next one.
  onTestFinished(async () => {
    open();
    await written;
  });
  await waitFor(() => expect(saves()).toBe(before + 1));
  return async () => {
    file.saveWait = null;
    await act(async () => {
      open();
      await written;
    });
    await flush();
  };
}
/** What the app learned of every folder is too old from here on. */
function outliveIdentities() {
  const real = performance.now.bind(performance);
  const later = vi
    .spyOn(performance, "now")
    .mockImplementation(() => real() + IDENTITY_TTL_MS + 1);
  onTestFinished(() => later.mockRestore());
}

beforeEach(() => {
  resetDisk();
  h.start++;
  h.git = "found";
  h.submit.mockReset();
  h.submit.mockResolvedValue({ posted: 1, total: 1, verdictApplied: false });
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.info).mockClear();
  repo = `C:/repos/shop${h.start}`;
  tree = `${repo}-tree`;
  id = `${repo}/.git`;
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ repoPath: repo });
  useConfirm.setState({ request: null, requestHold: null });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => onlineManager.setOnline(true));
afterAll(() => expect(unmockedCommands).toEqual([]));

/** The dialog's surroundings, as RemotePrView has them. */
const view = {
  setHeld: (_: string | null) => undefined as void,
  setIsShown: (_: boolean) => undefined as void,
  setIsTabActive: (_: boolean) => undefined as void,
  setIsOpen: (_: boolean) => undefined as void,
  setPath: (_: string) => undefined as void,
};
function View() {
  const [held, setHeld] = useState<string | null>(null);
  const [isShown, setIsShown] = useState(true);
  const [isTabActive, setIsTabActive] = useState(true);
  const [isOpen, setIsOpen] = useState(true);
  const [path, setPath] = useState(repo);
  Object.assign(view, {
    ...{ setHeld, setIsShown, setIsTabActive, setIsOpen, setPath },
  });
  const onOpenChange = useEntityOpenChange(path, setIsOpen);
  return createElement(Activity, {
    mode: isTabActive ? "visible" : "hidden",
    children: isShown && (
      <SubmitReviewDialog
        key={path}
        repoPath={path}
        number={7}
        open={isOpen}
        onOpenChange={onOpenChange}
        caps={{ canApprove: true, canRequestChanges: true }}
        remoteLabel="GitHub"
        prNoun="pull request"
        lens="origin"
        headHeldReason={held}
      />
    ),
  });
}

const dialog = () => screen.queryByRole("dialog", { name: "Submit review" });
const submit = () => screen.getByRole("button", { name: "Submit review" });
const summary = () => screen.getByRole("textbox", { name: "Review summary" });
const isFree = () =>
  waitFor(() => expect(submit()).not.toHaveAttribute("aria-disabled", "true"));
const posts = () =>
  h.submit.mock.calls.map(([, args]) =>
    args.comments.map((c: { body: string }) => c.body),
  );
const expectShown = (n: number) =>
  expect(
    screen.getByText(
      `Submits your verdict and summary with ${n} pending comment${n === 1 ? "" : "s"} on GitHub.`,
    ),
  ).toBeInTheDocument();
const errorToasts = () => JSON.stringify(vi.mocked(toast.error).mock.calls);

/** Opens the dialog over the stored comments. */
async function open() {
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={client}>
      <View />
    </QueryClientProvider>,
  );
  await isFree();
  return user;
}
/** A write of another pull request's, which the store answers behind. */
const heldElsewhere = () =>
  heldWrite(() => addDraft(tree, "origin", 8, comment("elsewhere")));

describe("a submit while another checkout's save is on its way", () => {
  it.each([
    {
      name: "an edit",
      write: () => updateDraft(tree, "origin", 7, "one", EDITED),
      now: [EDITED, TWO.body],
    },
    {
      name: "a deletion",
      write: () => removeDraft(tree, "origin", 7, "one"),
      now: [TWO.body],
    },
    {
      name: "an addition",
      write: () => addDraft(tree, "origin", 7, THREE),
      now: [ONE.body, TWO.body, THREE.body],
    },
  ])(
    "posts nothing over $name, shows it, and the next press posts it",
    async ({ write, now }) => {
      seed({ [id]: { "origin#7": [ONE, TWO] } });
      const user = await open();
      expectShown(2);
      await user.click(screen.getByRole("radio", { name: /Approve/ }));
      await user.type(summary(), "Looks close.");
      const land = await heldWrite(write);
      await user.click(submit());
      await flush();
      expect(posts()).toEqual([]);
      expect(submit()).toHaveAccessibleDescription(ACT_PENDING_REASON);
      await land();
      expect(await screen.findByText(CHANGED)).toBeVisible();
      await isFree();
      expectShown(now.length);
      expect(posts()).toEqual([]);
      expect(toast.error).not.toHaveBeenCalled();
      expect(screen.getByRole("radio", { name: /Approve/ })).toBeChecked();
      expect(summary()).toHaveValue("Looks close.");

      await user.click(submit());
      await waitFor(() => expect(posts()).toEqual([now]));
      expect(h.submit).toHaveBeenCalledWith(
        repo,
        expect.objectContaining({
          number: 7,
          verdict: "approve",
          summary: "Looks close.",
        }),
        "origin",
      );
      await waitFor(() => expect(dialog()).toBeNull());
      await waitFor(() => expect(storedNow()).toBeUndefined());
    },
  );

  it("posts the shown comments, once, when the save is of another repository's same number", async () => {
    seed({ [id]: { "origin#7": [ONE, TWO] } });
    const user = await open();
    const land = await heldWrite(() =>
      addDraft("C:/repos/another", "origin", 7, THREE),
    );
    await user.click(submit());
    await land();
    await waitFor(() => expect(posts()).toEqual([[ONE.body, TWO.body]]));
    expect(screen.queryByText(CHANGED)).toBeNull();
    await waitFor(() => expect(storedNow()).toBeUndefined());
    expect(posts()).toHaveLength(1);
  });

  it("posts nothing over a comment that another process put into the file", async () => {
    seed({ [id]: { "origin#7": [ONE] } });
    const user = await open();
    file.text = JSON.stringify({ [id]: { "origin#7": [ONE, TWO] } });
    await user.click(submit());
    expect(await screen.findByText(CHANGED)).toBeVisible();
    await isFree();
    expectShown(2);
    expect(posts()).toEqual([]);
  });

  it("posts nothing over a comment that was written again on another line", async () => {
    seed({ [id]: { "origin#7": [ONE, TWO] } });
    const user = await open();
    await removeDraft(tree, "origin", 7, "two");
    await addDraft(tree, "origin", 7, { ...TWO, id: "again", line: 9 });
    await user.click(submit());
    expect(await screen.findByText(CHANGED)).toBeVisible();
    await isFree();
    expect(posts()).toEqual([]);
  });

  it("still asks before a second post when the first may have landed", async () => {
    seed({ [id]: { "origin#7": [ONE] } });
    h.submit.mockRejectedValueOnce({
      kind: "timeout",
      message:
        "GitHub didn't answer in time, so your change may still have gone through. Check before trying again.",
    });
    const user = await open();
    await user.click(submit());
    await screen.findByText(/may still have gone through/);
    await addDraft(tree, "origin", 7, TWO);
    for (const isChanged of [true, false]) {
      await isFree();
      await user.click(submit());
      expect(useConfirm.getState().request?.title).toBe(
        "Submit this review again?",
      );
      await act(async () => useConfirm.getState().answer(true));
      if (isChanged) await screen.findByText(CHANGED);
    }
    await waitFor(() =>
      expect(posts()).toEqual([[ONE.body], [ONE.body, TWO.body]]),
    );
  });
});

describe("the same review in two checkouts", () => {
  /** Submits in the main checkout, whose post is held, and opens the dialog in the worktree. */
  async function openTheOther() {
    let finish: () => void = () => undefined;
    h.submit.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () =>
            resolve({ posted: 1, total: 1, verdictApplied: false });
        }),
    );
    const user = await open();
    await user.click(submit());
    await waitFor(() => expect(posts()).toEqual([[ONE.body]]));
    act(() => view.setPath(tree));
    await waitFor(() => expectShown(1));
    await flush();
    return { user, finish: () => act(async () => finish()) };
  }

  it.each([
    ["", () => undefined],
    [
      ", also after git found no repository there for a moment",
      async () => {
        h.git = "none";
        await expect(listDrafts(tree, "origin", 7)).rejects.toThrow();
        h.git = "found";
      },
    ],
  ])("is held while the other one's post runs%s", async (_also, before) => {
    seed({ [id]: { "origin#7": [ONE] } });
    await before();
    const { user, finish } = await openTheOther();
    expect(submit()).toHaveAttribute("aria-disabled", "true");
    expect(submit()).toHaveAccessibleDescription(ACT_PENDING_REASON);
    await user.click(submit());
    await flush();
    await finish();
    await waitFor(() => expect(storedNow()).toBeUndefined());
    await isFree();
    expect(screen.getByText(/^No pending comments/)).toBeInTheDocument();
    expect(posts()).toHaveLength(1);
  });

  it("isn't posted again before the posted comments are cleared", async () => {
    seed({ [id]: { "origin#7": [ONE] } });
    const { user, finish } = await openTheOther();
    const clear = await heldWrite(finish);
    await isFree();
    expectShown(1);
    await user.click(submit());
    await clear();
    expect(await screen.findByText(CHANGED)).toBeVisible();
    await waitFor(() => expect(storedNow()).toBeUndefined());
    expect(posts()).toHaveLength(1);
  });
});

describe("a submit whose question fails", () => {
  it("says so while the file is held, and posts once it isn't", async () => {
    seed({ [id]: { "origin#7": [ONE] } });
    const user = await open();
    file.isLocked = true;
    await user.click(submit());
    expect(
      await screen.findByText(
        `${UNREAD} The process cannot access the file because it is being used by another process. (os error 32)`,
      ),
    ).toBeVisible();
    await isFree();
    file.isLocked = false;
    expect(posts()).toEqual([]);
    await user.click(submit());
    await waitFor(() => expect(posts()).toEqual([[ONE.body]]));
  });

  it.each([
    ["git doesn't answer", "silent", "git didn't answer"],
    ["git finds no repository", "none", NO_REPOSITORY],
  ] as const)(
    "says so while %s, and posts once it does",
    async (_name, git, line) => {
      seed({ [id]: { "origin#7": [ONE] } });
      const user = await open();
      outliveIdentities();
      h.git = git;
      await user.click(submit());
      expect(await screen.findByText(`${UNREAD} ${line}`)).toBeVisible();
      // The list can't be read again either.
      expect(
        await screen.findByText("Couldn't load your pending comments."),
      ).toBeVisible();
      expect(submit()).toHaveAttribute("aria-disabled", "true");
      h.git = "found";
      await user.click(screen.getByRole("button", { name: "Retry" }));
      await isFree();
      expect(posts()).toEqual([]);
      await user.click(submit());
      await waitFor(() => expect(posts()).toEqual([[ONE.body]]));
    },
  );
});

describe("between the press on Submit and the store's answer", () => {
  const PUSHED =
    "This pull request was updated and its new diff is still loading.";

  it("a push posts nothing, and Submit names it", async () => {
    seed({ [id]: { "origin#7": [ONE] } });
    const user = await open();
    const land = await heldElsewhere();
    await user.click(submit());
    act(() => view.setHeld(PUSHED));
    expect(submit()).toHaveAccessibleDescription(ACT_PENDING_REASON);
    await land();
    await waitFor(() => expect(submit()).toHaveAccessibleDescription(PUSHED));
    expect(posts()).toEqual([]);
    expect(toast.error).not.toHaveBeenCalled();
    act(() => view.setHeld(null));
    await isFree();
    await user.click(submit());
    await waitFor(() => expect(posts()).toEqual([[ONE.body]]));
  });

  it("a lost connection posts nothing, then or later", async () => {
    seed({ [id]: { "origin#7": [ONE] } });
    const user = await open();
    const land = await heldElsewhere();
    await user.click(submit());
    act(() => onlineManager.setOnline(false));
    await land();
    expect(toast.info).toHaveBeenCalledWith(OFFLINE_WRITE_REASON);
    act(() => onlineManager.setOnline(true));
    await flush();
    expect(posts()).toEqual([]);
    await isFree();
  });

  it("Escape and a second press do nothing, and the summary can't change", async () => {
    seed({ [id]: { "origin#7": [ONE] } });
    const user = await open();
    const land = await heldElsewhere();
    await user.click(submit());
    await user.click(submit());
    expect(summary()).toHaveAttribute("readonly");
    await user.keyboard("{Escape}");
    await flush();
    expect(dialog()).not.toBeNull();
    await land();
    await waitFor(() => expect(dialog()).toBeNull());
    expect(posts()).toEqual([[ONE.body]]);
  });

  it("a hidden tab still posts", async () => {
    seed({ [id]: { "origin#7": [ONE] } });
    const user = await open();
    const land = await heldElsewhere();
    await user.click(submit());
    act(() => view.setIsTabActive(false));
    await land();
    await waitFor(() => expect(posts()).toEqual([[ONE.body]]));
  });

  it.each([
    ["taken away", () => view.setIsShown(false)],
    ["closed by its view", () => view.setIsOpen(false)],
    ["hidden with its tab", () => view.setIsTabActive(false)],
  ])(
    "a dialog that was %s says in a toast why nothing was posted",
    async (_how, leave) => {
      seed({ [id]: { "origin#7": [ONE] } });
      const user = await open();
      const land = await heldWrite(() => addDraft(tree, "origin", 7, TWO));
      await user.click(submit());
      act(leave);
      await land();
      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
      expect(errorToasts()).toContain(CHANGED);
      expect(posts()).toEqual([]);
    },
  );

  it.each([
    ["taken away", () => view.setIsShown(false)],
    ["closed by its view", () => view.setIsOpen(false)],
  ])(
    "a push over a dialog that was %s is named in a toast",
    async (_how, leave) => {
      seed({ [id]: { "origin#7": [ONE] } });
      const user = await open();
      const land = await heldElsewhere();
      await user.click(submit());
      act(() => view.setHeld(PUSHED));
      act(leave);
      await land();
      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
      expect(errorToasts()).toContain(
        `Your review wasn't submitted. ${PUSHED}`,
      );
      expect(posts()).toEqual([]);
    },
  );

  it("the dialog opened again on the same pull request can't post the review a second time", async () => {
    seed({ [id]: { "origin#7": [ONE] } });
    const user = await open();
    const land = await heldElsewhere();
    await user.click(submit());
    act(() => view.setIsShown(false));
    act(() => view.setIsShown(true));
    await waitFor(() => expect(dialog()).not.toBeNull());
    await flush();
    expect(submit()).toHaveAttribute("aria-disabled", "true");
    expect(submit()).toHaveAccessibleDescription(ACT_PENDING_REASON);
    await user.click(submit());
    await land();
    await waitFor(() => expect(storedNow()).toBeUndefined());
    await flush();
    expect(posts()).toEqual([[ONE.body]]);
  });
});

describe("the bar's Discard", () => {
  async function openBar() {
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={client}>
        <PendingReviewBar
          repoPath={repo}
          lens="origin"
          number={7}
          onSubmit={() => undefined}
        />
      </QueryClientProvider>,
    );
    const discard = await screen.findByRole("button", { name: "Discard" });
    /** Opens the prompt, which counts `count`, and gives its Discard. */
    const ask = async (count: string) => {
      await user.click(discard);
      const prompt = await screen.findByRole("dialog");
      expect(prompt).toHaveTextContent(`This deletes all ${count}. They`);
      return within(prompt).getByRole("button", { name: "Discard review" });
    };
    return { user, ask };
  }

  it.each([
    {
      name: "a comment whose save is on its way",
      write: () => addDraft(tree, "origin", 7, TWO),
      stays: TWO,
    },
    {
      name: "the counted comment as it is being edited",
      write: () => updateDraft(tree, "origin", 7, "one", EDITED),
      stays: { ...ONE, body: EDITED },
    },
  ])("leaves $name", async ({ write, stays }) => {
    seed({ [id]: { "origin#7": [ONE] } });
    const { user, ask } = await openBar();
    const land = await heldWrite(write);
    await user.click(await ask("1 pending comment"));
    await land();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(storedNow()).toEqual([stays]);
    expect(await screen.findByText(/1 pending comment$/)).toBeVisible();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Discard" })).toHaveFocus(),
    );
    // The next prompt counts what is left.
    await user.click(await ask("1 pending comment"));
    await waitFor(() => expect(storedNow()).toBeUndefined());
    await waitFor(() =>
      expect(screen.queryByText("Review in progress")).toBeNull(),
    );
  });

  it("takes the comments under a bare number and under the checkout too", async () => {
    seed({
      [id]: { "7": [ONE], "origin#8": [ONE] },
      [repo]: { "origin#7": [TWO] },
    });
    const { user, ask } = await openBar();
    await user.click(await ask("2 pending comments"));
    await waitFor(() =>
      expect(JSON.parse(file.text ?? "")).toEqual({
        [id]: { "origin#8": [ONE] },
      }),
    );
  });
});

describe("a folder in which git finds no repository for a moment", () => {
  it("rejects every read and write, and works again without waiting", async () => {
    seed({ [id]: { "origin#7": [ONE] } });
    const before = file.text;
    h.git = "none";
    const calls = {
      list: () => listDrafts(repo, "origin", 7),
      add: () => addDraft(repo, "origin", 7, TWO),
      edit: () => updateDraft(repo, "origin", 7, "one", EDITED),
      remove: () => removeDraft(repo, "origin", 7, "two"),
      discard: () =>
        clearDrafts(repo, "origin", 7, [{ id: "one", body: EDITED }]),
    };
    for (const call of Object.values(calls))
      await expect(call()).rejects.toThrow(NO_REPOSITORY);
    expect(file.text).toBe(before);

    h.git = "found";
    expect(await calls.list()).toEqual([ONE]);
    await calls.add();
    expect(storedNow()).toEqual([ONE, TWO]);
    await calls.edit();
    await calls.remove();
    expect(await calls.list()).toEqual([{ ...ONE, body: EDITED }]);
    await calls.discard();
    expect(await calls.list()).toEqual([]);
  });
});
