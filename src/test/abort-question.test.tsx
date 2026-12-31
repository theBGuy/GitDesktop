// The banner's Abort asks first and names the other edits that would go. The read behind
// the names holds the button until it answers, and each opening reads afresh.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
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
  vi.mocked(gitOpAbort).mockReset().mockResolvedValue(undefined);
  vi.mocked(gitOpAbortLosses).mockReset().mockResolvedValue(NONE);
  vi.mocked(gitStashCount).mockResolvedValue(0);
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ repoPath: REPO });
  vi.spyOn(toast, "success").mockReturnValue("");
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

const confirmButton = (op: RepoOp) =>
  screen.getByRole("button", { name: `Abort ${op}` });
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

  it("draws at most 500 names, then the count of the rest", async () => {
    const paths = Array.from({ length: 502 }, (_, i) => `f${i}`);
    await asked("merge", staged(...paths));
    expect(lead()).toContain("these 502 files");
    expect(rows()).toEqual([...paths.slice(0, 500), "and 2 more"]);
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
  const STAGED = (op: string) =>
    `Couldn't check for other changes. If you staged any since the ${op} stopped, they'll be lost too.`;
  const REBASE =
    "Couldn't check for other changes. If you changed other files since the rebase stopped, those changes will be lost too.";

  it.each<[RepoOp, string]>([
    ["merge", STAGED("merge")],
    ["cherry-pick", STAGED("cherry-pick")],
    ["revert", STAGED("revert")],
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
    expect(lead()).toBe(STAGED("merge"));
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
    expect(gitOpAbort).toHaveBeenCalledExactlyOnceWith(REPO, "merge");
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

  it("does nothing with an answer that lands after the dialog closed", async () => {
    const read = heldRead();
    const { open, user } = await renderBanner("merge");
    await open();
    await user.click(keepGoing());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await read.land(staged("a.ts"));
    expect(screen.queryByText("a.ts")).toBeNull();
    expect(gitOpAbort).not.toHaveBeenCalled();
  });
});
