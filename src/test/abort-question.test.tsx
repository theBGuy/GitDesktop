// The banner's Abort asks first and names the other edits that would go. The read behind
// the names holds the button until it answers, and each opening reads afresh.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef } from "react";
import { toast } from "sonner";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConflictBanner } from "@/features/repository/ConflictBanner";
import {
  gitOpAbort,
  gitOpAbortLosses,
  gitOpState,
  gitStashCount,
} from "@/lib/git/api";
import { repoKeys } from "@/lib/git/queries";
import type { OpAbortLosses, RepoOp } from "@/lib/git/types";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitOpAbort: vi.fn(),
  gitOpAbortLosses: vi.fn(),
  gitOpState: vi.fn(),
  gitStashCount: vi.fn(),
}));
// The banner's AI action reads the provider's key; it is out of this suite.
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useAiEnabled: () => false,
  useReviewConfigured: () => false,
}));

const REPO = "C:/repo-a";
const CHECKING = "Checking for other changes…";
const LIST = "Files that lose changes";
const MERGE_TEXT =
  "Abandons the in-progress merge and restores the repository to the state before it started. Any conflict resolutions you've made will be lost.";

const NONE: OpAbortLosses = { paths: [], keep: "nothing" };
const staged = (...paths: string[]): OpAbortLosses => ({
  paths,
  keep: "unstage",
});

beforeEach(() => {
  vi.mocked(gitOpAbort).mockReset().mockResolvedValue(null);
  vi.mocked(gitOpAbortLosses).mockReset().mockResolvedValue(NONE);
  vi.mocked(gitStashCount).mockResolvedValue(0);
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ repoPath: REPO });
  vi.spyOn(toast, "success").mockReset().mockReturnValue("");
  vi.spyOn(toast, "error").mockReset().mockReturnValue("");
});

afterAll(() => expect(unmockedCommands).toEqual([]));

/** A read that stays open until the test settles it. */
function heldRead() {
  let land!: (losses: OpAbortLosses) => void;
  let fail!: (e: Error) => void;
  vi.mocked(gitOpAbortLosses).mockImplementationOnce(
    () =>
      new Promise((resolve, reject) => {
        land = resolve;
        fail = reject;
      }),
  );
  return {
    land: (losses: OpAbortLosses) => act(async () => land(losses)),
    fail: () => act(async () => fail(new Error("no answer"))),
  };
}

function Harness({ conflicted }: { conflicted: string[] }) {
  const landing = useRef<HTMLSpanElement>(null);
  return (
    <ConflictBanner
      repoPath={REPO}
      conflictedPaths={conflicted}
      statusUpdatedAt={0}
      landingRef={landing}
    />
  );
}

async function renderBanner(op: RepoOp, editPaused = false) {
  vi.mocked(gitOpState).mockResolvedValue({
    merging: op === "merge",
    rebasing: op === "rebase",
    cherryPicking: op === "cherry-pick",
    reverting: op === "revert",
    editPaused,
    rebaseStop: editPaused ? "edit" : null,
  });
  // A retry of the client's own would hide a hook that asks for one.
  const client = new QueryClient();
  client.setQueryData(settingsKeys.settings, structuredClone(DEFAULT_SETTINGS));
  render(
    <QueryClientProvider client={client}>
      <Harness conflicted={editPaused ? [] : ["x"]} />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await screen.findByRole("button", { name: "Abort" });
  const open = async () => {
    await user.click(screen.getByRole("button", { name: "Abort" }));
    return screen.findByRole("dialog");
  };
  return { user, client, open };
}

/** The dialog over an Abort of `op` that would take `losses`. */
async function asked(op: RepoOp, losses: OpAbortLosses, editPaused = false) {
  vi.mocked(gitOpAbortLosses).mockResolvedValue(losses);
  const banner = await renderBanner(op, editPaused);
  const dialog = await banner.open();
  await waitFor(() => expect(confirmButton(op)).toBeEnabled());
  await waitFor(() =>
    expect(confirmButton(op)).not.toHaveAttribute("aria-disabled", "true"),
  );
  return { ...banner, dialog };
}

/** While it runs, its spinner stands in the name ahead of the words. */
const confirmButton = (op: RepoOp) =>
  screen.getByRole("button", { name: new RegExp(`Abort ${op}$`) });
const expectHeld = () => {
  expect(confirmButton("merge")).toHaveAttribute("aria-disabled", "true");
  expect(confirmButton("merge")).toHaveAccessibleDescription(CHECKING);
};
const expectFree = () =>
  waitFor(() =>
    expect(confirmButton("merge")).not.toHaveAttribute("aria-disabled", "true"),
  );
/** The rows as they are named to assistive technology. */
const rows = () =>
  within(screen.getByRole("group", { name: LIST }))
    .getAllByRole("listitem")
    .map((row) => (row.querySelector(".sr-only") ?? row).textContent);
/** `rows` for names without a folder, and without the role queries, which are slow over a
 *  thousand rows. */
const longRows = (box: HTMLElement) =>
  [...box.querySelectorAll("li")].map((row) => row.textContent);
/** Scrolls the box to `left` px above its end; jsdom has no sizes of its own. */
function scrollTo(box: HTMLElement, left: number) {
  const sizes = {
    scrollHeight: 9000,
    clientHeight: 100,
    scrollTop: 8900 - left,
  };
  for (const [name, value] of Object.entries(sizes))
    Object.defineProperty(box, name, { configurable: true, value });
  fireEvent.scroll(box);
}
const manyPaths = (count: number, name = "f") =>
  Array.from({ length: count }, (_, i) => `${name}${i}`);
const lead = () => screen.getByRole("status").textContent;
const keepGoing = () => screen.getByRole("button", { name: "Keep going" });

describe("the names", () => {
  it("names one file, and the way to keep it", async () => {
    const { dialog } = await asked("merge", staged("docs/<b>notes</b>.md"));
    expect(gitOpAbortLosses).toHaveBeenCalledExactlyOnceWith(REPO, "merge");
    expect(dialog).toHaveAccessibleDescription(MERGE_TEXT);
    expect(lead()).toBe("Your other changes in this file will be lost too:");
    expect(rows()).toEqual(["docs/<b>notes</b>.md"]);
    expect(dialog).toHaveTextContent(
      "To keep them, go back and unstage the file first.",
    );
  });

  it("names several files in full, two of one name included", async () => {
    const paths = [
      "-dash.txt",
      "a/same.ts",
      "b/same.ts",
      ...Array.from(
        { length: 11 },
        (_, i) => `src/${"deep/".repeat(15)}é file ${i}.tsx`,
      ),
    ];
    const { dialog } = await asked("rebase", { paths, keep: "copy" });
    expect(lead()).toBe(
      "Your other changes in these 14 files will be lost too:",
    );
    expect(rows()).toEqual(paths);
    expect(screen.getByRole("group", { name: LIST })).toHaveAttribute(
      "tabindex",
      "0",
    );
    expect(dialog).toHaveTextContent(
      "To keep them, go back and copy these files somewhere else first.",
    );
  });

  it("draws 500 more names at each scroll near the end, until all are there", async () => {
    const paths = manyPaths(1200);
    await asked("merge", staged(...paths));
    const box = screen.getByRole("group", { name: LIST });
    expect(lead()).toContain("these 1200 files");
    const first = [...paths.slice(0, 500), "and 700 more"];
    expect(longRows(box)).toEqual(first);
    scrollTo(box, 101);
    expect(longRows(box)).toEqual(first);
    scrollTo(box, 100);
    expect(longRows(box)).toEqual([...paths.slice(0, 1000), "and 200 more"]);
    scrollTo(box, 0);
    expect(longRows(box)).toEqual(paths);
    scrollTo(box, 0);
    expect(longRows(box)).toEqual(paths);
  });

  it.each([
    [500, []],
    [501, ["and 1 more"]],
  ])("draws the first 500 of %i names", async (count, rest) => {
    const paths = manyPaths(count);
    await asked("merge", staged(...paths));
    const box = screen.getByRole("group", { name: LIST });
    expect(longRows(box)).toEqual([...paths.slice(0, 500), ...rest]);
    scrollTo(box, 0);
    expect(longRows(box)).toEqual(paths);
  });

  it("aborts with every name while only the first 500 are drawn", async () => {
    const paths = manyPaths(1200);
    await asked("merge", staged(...paths));
    await act(async () => confirmButton("merge").click());
    expect(gitOpAbort).toHaveBeenCalledExactlyOnceWith(REPO, "merge", paths);
  });

  it("gives no advice when nothing named is left on disk", async () => {
    const { dialog } = await asked("rebase", {
      paths: ["gone.ts"],
      keep: "nothing",
    });
    expect(rows()).toEqual(["gone.ts"]);
    expect(dialog).not.toHaveTextContent("To keep them");
  });

  it.each<[RepoOp, boolean, string]>([
    ["merge", false, `Abort the merge?${MERGE_TEXT}Keep goingAbort mergeClose`],
    [
      "rebase",
      true,
      "Abort editing history?Abandons the rebase and restores your branch to its original history. Any changes you've amended into this commit are lost.Keep goingAbort rebaseClose",
    ],
  ])("adds nothing to a %s without other edits", async (op, edit, text) => {
    const { dialog } = await asked(op, NONE, edit);
    expect(dialog.textContent).toBe(text);
  });
});

describe("an answer it can't have", () => {
  const STAGED =
    "Couldn't check for other changes. Any that are staged will be lost too.";
  const REBASE =
    "Couldn't check for other changes. Any you have in other files will be lost too.";

  it.each<[RepoOp, string]>([
    ["merge", STAGED],
    ["cherry-pick", STAGED],
    ["revert", STAGED],
    ["rebase", REBASE],
  ])("says for a %s that Git couldn't tell", async (op, text) => {
    await asked(op, { paths: null, keep: "nothing" });
    expect(lead()).toBe(text);
    expect(screen.queryByRole("group", { name: LIST })).toBeNull();
  });

  it("says so after a failed read, without a retry, and frees the button", async () => {
    const read = heldRead();
    const { open } = await renderBanner("merge");
    await open();
    expectHeld();
    await read.fail();
    await expectFree();
    expect(lead()).toBe(STAGED);
    expect(gitOpAbortLosses).toHaveBeenCalledTimes(1);
  });
});

describe("the wait", () => {
  it("holds Abort until the answer, with the focus on Keep going throughout", async () => {
    const read = heldRead();
    const { user, open } = await renderBanner("merge");
    await open();
    await waitFor(() => expect(keepGoing()).toHaveFocus());
    expectHeld();
    await user.click(confirmButton("merge"));
    act(() => confirmButton("merge").click());
    expect(gitOpAbort).not.toHaveBeenCalled();

    act(() => keepGoing().focus());
    await read.land(staged("a.ts", "b.ts"));
    await expectFree();
    expect(rows()).toEqual(["a.ts", "b.ts"]);
    expect(keepGoing()).toHaveFocus();
    await user.click(confirmButton("merge"));
    expect(gitOpAbort).toHaveBeenCalledExactlyOnceWith(REPO, "merge", [
      "a.ts",
      "b.ts",
    ]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("aborts nothing on a press that comes ahead of the render that holds it", async () => {
    const { client } = await asked("merge", staged("a.ts"));
    // Awaited, since a mutation starts its command in a later microtask.
    await act(async () => {
      client.removeQueries({ queryKey: repoKeys.opAbortLosses(REPO, "merge") });
      expect(confirmButton("merge")).not.toHaveAttribute("aria-disabled");
      confirmButton("merge").click();
    });
    expect(gitOpAbort).not.toHaveBeenCalled();
  });

  it("shows the checking line for a slow read alone", async () => {
    const seen: string[] = [];
    const watch = new MutationObserver(() => {
      const text = document.querySelector('[role="status"]')?.textContent;
      if (text) seen.push(text);
    });
    watch.observe(document.body, { childList: true, subtree: true });
    const { open, user } = await asked("merge", staged("a.ts"));
    await user.click(keepGoing());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(seen).not.toContain(CHECKING);

    const read = heldRead();
    await open();
    expect(lead()).toBe("");
    await waitFor(() => expect(lead()).toBe(CHECKING), { timeout: 4000 });
    await read.land(NONE);
    await waitFor(() => expect(lead()).toBe(""));
    watch.disconnect();
  });

  it("reads afresh at every opening and shows no earlier names", async () => {
    const { open, user } = await asked("merge", staged("old.ts"));
    expect(rows()).toEqual(["old.ts"]);
    await user.click(keepGoing());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const read = heldRead();
    const dialog = await open();
    expect(dialog).not.toHaveTextContent("old.ts");
    expectHeld();
    await read.land(staged("new.ts"));
    await waitFor(() => expect(rows()).toEqual(["new.ts"]));
  });

  it("takes newer names while it is open, without holding Abort again", async () => {
    const { client } = await asked("merge", staged("a.ts"));
    const read = heldRead();
    act(() => {
      void client.invalidateQueries({
        queryKey: repoKeys.opAbortLosses(REPO, "merge"),
      });
    });
    await waitFor(() => expect(gitOpAbortLosses).toHaveBeenCalledTimes(2));
    expect(confirmButton("merge")).not.toHaveAttribute("aria-disabled", "true");
    expect(rows()).toEqual(["a.ts"]);
    await read.land(staged("a.ts", "b.ts"));
    await waitFor(() => expect(rows()).toEqual(["a.ts", "b.ts"]));
  });

  it("doesn't change the question with an answer that lands as the dialog fades", async () => {
    const read = heldRead();
    const { open } = await renderBanner("merge");
    const dialog = await open();
    // Base UI keeps the popup until its animations are over.
    let fade!: () => void;
    const finished = new Promise<void>((resolve) => {
      fade = resolve;
    });
    const animations = vi
      .spyOn(Element.prototype, "getAnimations")
      .mockReturnValue([{ finished } as unknown as Animation]);
    act(() => keepGoing().click());
    await read.land(staged("a.ts"));
    await act(() => new Promise((r) => setTimeout(r, 100)));
    expect(dialog).toBeInTheDocument();
    expect(dialog).not.toHaveTextContent("a.ts");
    animations.mockRestore();
    await act(async () => fade());
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(gitOpAbort).not.toHaveBeenCalled();
  });
});

describe("an edit made after the question was read", () => {
  /** An Abort that runs until the test settles it. */
  function heldAbort() {
    let settle!: (unseen: OpAbortLosses | null) => void;
    vi.mocked(gitOpAbort).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    return (unseen: OpAbortLosses | null) => {
      // Ahead of any later read, so what is drawn is the answer itself.
      vi.mocked(gitOpAbortLosses).mockReturnValue(new Promise(() => undefined));
      return act(async () => settle(unseen));
    };
  }
  const press = () => act(async () => confirmButton("merge").click());
  const gone = () =>
    waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  it("shows the new names in place of an abort, and the next press takes them", async () => {
    const { user } = await asked("merge", staged("a.ts"));
    const settle = heldAbort();
    await user.click(confirmButton("merge"));
    expect(vi.mocked(gitOpAbort).mock.lastCall).toEqual([
      REPO,
      "merge",
      ["a.ts"],
    ]);
    await settle(staged("a.ts", "new.ts"));
    await waitFor(() => expect(rows()).toEqual(["a.ts", "new.ts"]));
    expect(lead()).toContain("these 2 files");
    await expectFree();
    expect(confirmButton("merge")).toHaveFocus();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();

    await press();
    expect(vi.mocked(gitOpAbort).mock.lastCall).toEqual([
      REPO,
      "merge",
      ["a.ts", "new.ts"],
    ]);
    await gone();
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("Aborted the merge");
  });

  it("keeps the list right when other names come in over a longer one", async () => {
    await asked("merge", staged(...manyPaths(1200)));
    const box = screen.getByRole("group", { name: LIST });
    scrollTo(box, 0);
    expect(longRows(box)).toHaveLength(1001);

    const settleShort = heldAbort();
    await press();
    await settleShort(staged("a.ts", "b.ts"));
    await waitFor(() => expect(longRows(box)).toEqual(["a.ts", "b.ts"]));
    // With all of them drawn, a scroll adds nothing to what a longer list draws.
    scrollTo(box, 0);
    await expectFree();

    const longer = manyPaths(1500, "g");
    const settleLong = heldAbort();
    await press();
    await settleLong(staged(...longer));
    await waitFor(() =>
      expect(longRows(box)).toEqual([...longer.slice(0, 1000), "and 500 more"]),
    );
  });

  it("announces other names that come in the same words", async () => {
    await asked("merge", staged("a.ts"));
    const before = screen.getByRole("status").firstElementChild;
    const words = lead();
    const settle = heldAbort();
    await press();
    await settle(staged("b.ts"));
    await waitFor(() => expect(rows()).toEqual(["b.ts"]));
    expect(lead()).toBe(words);
    expect(before).not.toBeInTheDocument();
  });

  it("announces nothing after a refresh with the same names", async () => {
    const { client } = await asked("merge", staged("a.ts"));
    const before = screen.getByRole("status").firstElementChild;
    const key = repoKeys.opAbortLosses(REPO, "merge");
    // Another answer about the same names, so the question draws again.
    vi.mocked(gitOpAbortLosses).mockResolvedValue({
      paths: ["a.ts"],
      keep: "copy",
    });
    await act(() => client.invalidateQueries({ queryKey: key }));
    await waitFor(() =>
      expect(screen.getByRole("dialog")).toHaveTextContent("copy"),
    );
    expect(before).toBeInTheDocument();
    expect(screen.getByRole("status").firstElementChild).toBe(before);
  });

  it("takes no rest of the press that brought the names for a yes", async () => {
    await asked("merge", NONE);
    const settle = heldAbort();
    await press();
    await settle(staged("new.ts"));
    await waitFor(() => expect(rows()).toEqual(["new.ts"]));
    await expectFree();
    await act(async () => {
      fireEvent.click(confirmButton("merge"), { detail: 2 });
    });
    const held = { key: "Enter", repeat: true };
    // A browser clicks a button at every Enter that nobody prevents.
    expect(fireEvent.keyDown(confirmButton("merge"), held)).toBe(false);
    expect(fireEvent.keyDown(confirmButton("merge"), { key: "Enter" })).toBe(
      true,
    );
    expect(gitOpAbort).toHaveBeenCalledTimes(1);
  });

  it("sends no names where Git couldn't tell, and asks again once it can't", async () => {
    const unknown: OpAbortLosses = { paths: null, keep: "nothing" };
    await asked("merge", staged("a.ts"));
    const settle = heldAbort();
    await press();
    await settle(unknown);
    await waitFor(() =>
      expect(lead()).toContain("Couldn't check for other changes."),
    );
    await expectFree();
    await press();
    expect(vi.mocked(gitOpAbort).mock.lastCall).toEqual([REPO, "merge", null]);
    await gone();
  });

  it("sends no names once a refresh failed and took them off the screen", async () => {
    const { client } = await asked("merge", staged("a.ts"));
    const read = heldRead();
    act(() => {
      void client.invalidateQueries({
        queryKey: repoKeys.opAbortLosses(REPO, "merge"),
      });
    });
    await waitFor(() => expect(gitOpAbortLosses).toHaveBeenCalledTimes(2));
    await read.fail();
    await waitFor(() => expect(lead()).toContain("Couldn't check"));
    await press();
    expect(gitOpAbort).toHaveBeenCalledExactlyOnceWith(REPO, "merge", null);
    await gone();
  });

  it("sends the names on screen ahead of an answer that nobody was shown", async () => {
    const { client } = await asked("merge", staged("a.ts"));
    await act(async () => {
      client.setQueryData(
        repoKeys.opAbortLosses(REPO, "merge"),
        staged("a.ts", "new.ts"),
      );
      expect(rows()).toEqual(["a.ts"]);
      confirmButton("merge").click();
    });
    expect(gitOpAbort).toHaveBeenCalledExactlyOnceWith(REPO, "merge", ["a.ts"]);
  });

  it("keeps the new names over a read from before the press", async () => {
    const { client } = await asked("merge", staged("a.ts"));
    const read = heldRead();
    act(() => {
      void client.invalidateQueries({
        queryKey: repoKeys.opAbortLosses(REPO, "merge"),
      });
    });
    await waitFor(() => expect(gitOpAbortLosses).toHaveBeenCalledTimes(2));
    const settle = heldAbort();
    await press();
    // Off by now, the read isn't started again by the refresh that ends the run.
    await waitFor(() =>
      expect(confirmButton("merge")).toHaveAttribute("aria-disabled", "true"),
    );
    await settle(staged("a.ts", "new.ts"));
    await waitFor(() => expect(rows()).toEqual(["a.ts", "new.ts"]));
    await read.land(staged("a.ts"));
    // Outlasts the task in which the query tells the question.
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(rows()).toEqual(["a.ts", "new.ts"]);
  });

  it("comes back over new names after the user closed it, and stays closed after an abort", async () => {
    const { user, open } = await asked("merge", NONE);
    const settle = heldAbort();
    await user.click(confirmButton("merge"));
    await waitFor(() =>
      expect(confirmButton("merge")).toHaveAccessibleDescription(
        "An operation is in progress",
      ),
    );
    // A browser takes the focus off a button that is natively disabled.
    expect(confirmButton("merge")).toBeEnabled();
    expect(confirmButton("merge")).toHaveAttribute("aria-disabled", "true");
    expect(confirmButton("merge")).toHaveFocus();
    await user.keyboard("{Escape}");
    await gone();
    await settle(staged("new.ts"));
    await screen.findByRole("dialog");
    expect(rows()).toEqual(["new.ts"]);
    expect(toast.success).not.toHaveBeenCalled();

    await user.click(keepGoing());
    await gone();
    vi.mocked(gitOpAbortLosses).mockResolvedValue(NONE);
    await open();
    await expectFree();
    const settleAgain = heldAbort();
    await press();
    await user.keyboard("{Escape}");
    await gone();
    await settleAgain(null);
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("Aborted the merge");
    // Outlasts the frames a dialog takes to open.
    await act(() => new Promise((r) => setTimeout(r, 100)));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
