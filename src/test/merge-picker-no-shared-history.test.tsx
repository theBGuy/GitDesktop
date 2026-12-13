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
import { useState } from "react";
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
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import {
  BranchMergePickerDialog,
  type PickerMode,
} from "@/features/repository/BranchMergePickerDialog";
import { gitMergeAncestry, gitMergePreview, gitStatus } from "@/lib/git/api";
import type {
  Branch,
  BranchAncestry,
  BranchHead,
  BranchMergePreview,
  RebasePin,
} from "@/lib/git/types";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitStatus: vi.fn(),
  gitMergePreview: vi.fn(),
  gitMergeAncestry: vi.fn(),
}));

afterAll(() => expect(unmockedCommands).toEqual([]));

const REPO = "C:/repos/picker";
const OTHER_REPO = "C:/repos/elsewhere";
const SHALLOW =
  "This is a shallow clone, which can hide shared history. Run git fetch --unshallow in a terminal, then try again.";
const CHECK_FAILED =
  "Couldn't check whether these branches share history — try again.";
const HEAD_MOVED =
  "HEAD moved while the dialog was open — nothing was rebased.";
const HEAD_MOVED_MERGE =
  "HEAD moved while the dialog was open — nothing was merged.";
const MERGE_LINE = "No shared history — Git won't merge these branches";
const ALLOWED_LINE = "No shared history — your merge options let Git join them";
const REBASE_LINE = "No shared history — rebasing replays every commit onto it";
// The answers of `git_merge_preview` and `git_merge_ancestry`, parsed from wire
// JSON with the key names and optional-key rules git/ops.rs's serialization
// tests pin; the values are each test's own. UNRELATED_12, UNRELATED_SHALLOW,
// UNRELATED_ALLOWED and the UNRELATED_FF_* answers carry every key the backend
// sends with "unrelated"; the ones named for a missing key test tolerance.
const wire = (s: string) => JSON.parse(s) as BranchMergePreview;
const UNRELATED_12 = wire(
  '{"status":"unrelated","conflicts":[],"replayCount":12,"shallow":false,"mergeAllowed":false,"mergeFfOnly":false}',
);
const UNRELATED_SHALLOW = wire(
  '{"status":"unrelated","conflicts":[],"replayCount":12,"shallow":true,"mergeAllowed":false,"mergeFfOnly":false}',
);
const UNRELATED_NO_OPTIONAL_KEYS = wire(
  '{"status":"unrelated","conflicts":[],"replayCount":12}',
);
const UNRELATED_ALLOWED = wire(
  '{"status":"unrelated","conflicts":[],"replayCount":12,"shallow":false,"mergeAllowed":true,"mergeFfOnly":false}',
);
const UNRELATED_ALLOWED_NO_FF_KEY = wire(
  '{"status":"unrelated","conflicts":[],"replayCount":12,"shallow":false,"mergeAllowed":true}',
);
const UNRELATED_FF_ONLY = wire(
  '{"status":"unrelated","conflicts":[],"replayCount":12,"shallow":false,"mergeAllowed":true,"mergeFfOnly":true}',
);
const UNRELATED_FF_ONLY_REFUSED = wire(
  '{"status":"unrelated","conflicts":[],"replayCount":12,"shallow":false,"mergeAllowed":false,"mergeFfOnly":true}',
);
const UNRELATED_FF_ONLY_NO_ALLOW_KEY = wire(
  '{"status":"unrelated","conflicts":[],"replayCount":12,"shallow":false,"mergeFfOnly":true}',
);
const CLEAN = wire('{"status":"clean","conflicts":[]}');
const answer = (status: string): BranchMergePreview => ({
  ...CLEAN,
  status: status as BranchMergePreview["status"],
});
const ancestryWire = (s: string) => JSON.parse(s) as BranchAncestry;
// Every "unrelated" answer carries the pin of the HEAD the tests start on.
const PIN_JSON = `{"headBranch":"main","headTip":"${"a".repeat(40)}","ontoTip":"${"b".repeat(40)}"}`;
const PIN = JSON.parse(PIN_JSON) as RebasePin;
const A_UNRELATED_12 = ancestryWire(
  `{"status":"unrelated","replayCount":12,"shallow":false,"pin":${PIN_JSON}}`,
);
const A_UNRELATED_SHALLOW = ancestryWire(
  `{"status":"unrelated","replayCount":12,"shallow":true,"pin":${PIN_JSON}}`,
);
const A_RELATED = ancestryWire('{"status":"related"}');
const A_UNKNOWN = ancestryWire('{"status":"unknown"}');
const A_UNBORN = ancestryWire('{"status":"unborn"}');
const A_MISSING = ancestryWire('{"status":"missing"}');
// A status this build doesn't name.
const A_GONE = ancestryWire('{"status":"gone"}');

const headAt = (name: string, oid: string) =>
  ({ name, oid, detached: false, upstream: null }) as BranchHead;
let head: BranchHead;
let preview: () => Promise<BranchMergePreview>;
let ancestry: () => Promise<BranchAncestry>;
const onRun = vi.fn();
const onClose = vi.fn();
const branches = [
  { name: "alien" },
  { name: "feature" },
  { name: "release" },
] as Branch[];

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function Harness({ initial }: { initial: PickerMode }) {
  const [mode, setMode] = useState<PickerMode | null>(initial);
  const [repoPath, setRepoPath] = useState(REPO);
  // The dialog's prop and the store move together, as a real switch does.
  const switchTo = (repo: string) => {
    setRepoPath(repo);
    useUiStore.setState({ repoPath: repo });
  };
  return (
    <>
      <button type="button" onClick={() => setMode(null)}>
        close picker
      </button>
      <button type="button" onClick={() => setMode("merge")}>
        open merge
      </button>
      <button type="button" onClick={() => setMode("rebase")}>
        open rebase
      </button>
      <button type="button" onClick={() => switchTo(OTHER_REPO)}>
        switch away
      </button>
      <button type="button" onClick={() => switchTo(REPO)}>
        switch back
      </button>
      <BranchMergePickerDialog
        repoPath={repoPath}
        mode={mode}
        onClose={() => {
          onClose();
          setMode(null);
        }}
        onRun={onRun}
        otherBranches={branches}
        currentLabel="main"
      />
    </>
  );
}

/** Merge-preview reads. */
const calls = () => vi.mocked(gitMergePreview).mock.calls.length;
/** Shared-history reads (Rebase). */
const aCalls = () => vi.mocked(gitMergeAncestry).mock.calls.length;
/** Status reads. */
const sCalls = () => vi.mocked(gitStatus).mock.calls.length;
// Outside buttons sit behind the modal, so they're clicked through fireEvent.
const harness = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name, hidden: true }));
const action = (name: "Merge" | "Rebase") =>
  screen.getByRole("button", { name });
/** The confirm's Cancel, told apart from the picker's own by its title. */
const confirmCancel = () =>
  within(
    screen
      .getAllByRole("dialog", { hidden: true })
      .find((d) =>
        d.textContent?.includes("main and alien share no history"),
      ) as HTMLElement,
  ).getByRole("button", { name: "Cancel", hidden: true });

async function renderPicker(initial: PickerMode = "merge") {
  const user = userEvent.setup();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <Harness initial={initial} />
      <ConfirmDialogHost />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(gitStatus).toHaveBeenCalled());
  return { user, queryClient, view };
}

/** The line a settled merge verdict renders with the merge-commit option
 *  unticked, or null for one that renders none. */
function mergeLineFor(v: BranchMergePreview): RegExp | string | null {
  switch (v.status) {
    case "unrelated":
      return v.mergeAllowed === true && v.mergeFfOnly !== true
        ? ALLOWED_LINE
        : MERGE_LINE;
    case "clean":
      return /^Clean merge/;
    case "conflict":
      return /will conflict/;
    case "fast-forward":
      return /^Fast-forward/;
    case "up-to-date":
      return /^Already up to date/;
    default:
      return null;
  }
}

/** Renders over a settled first merge read of `first`, waiting until the
 *  picker PAINTS it: the read resolving and react-query's batched notify are
 *  separate ticks, so a read's settling alone is no proof the verdict shows. */
async function settledOn(first: BranchMergePreview) {
  preview = async () => first;
  const r = await renderPicker("merge");
  await waitFor(() => expect(calls()).toBe(1));
  const line = mergeLineFor(first);
  await waitFor(() => {
    expect(screen.queryByText("Checking…")).toBeNull();
    if (line !== null) expect(screen.getByText(line)).toBeInTheDocument();
  });
  return r;
}

/** Renders Rebase over a settled first read of `first`, waiting for its paint
 *  as `settledOn` does (only "unrelated" paints anything). */
async function settledOnRebase(first: BranchAncestry) {
  ancestry = async () => first;
  const r = await renderPicker("rebase");
  await waitFor(() => expect(aCalls()).toBe(1));
  // The key spelled out, not built by the code under test, so a key that
  // loses HEAD fails here.
  await waitFor(() => {
    expect(
      r.queryClient.getQueryData([
        "repo",
        REPO,
        "merge-preview",
        "alien",
        "ancestry",
        head.name,
        head.oid,
      ]),
    ).toEqual(first);
    if (first.status === "unrelated")
      expect(screen.getByText(REBASE_LINE)).toBeInTheDocument();
  });
  return r;
}

beforeEach(() => {
  vi.clearAllMocks();
  head = headAt("main", "a".repeat(40));
  preview = async () => CLEAN;
  ancestry = async () => A_RELATED;
  vi.mocked(gitStatus).mockImplementation(async () => ({
    branch: head,
    entries: [],
  }));
  vi.mocked(gitMergePreview).mockImplementation(() => preview());
  vi.mocked(gitMergeAncestry).mockImplementation(() => ancestry());
  useUiStore.setState({ repoPath: REPO });
});

afterEach(() => {
  const pending = useConfirm.getState().request;
  if (pending) act(() => useConfirm.getState().answer(false));
  vi.restoreAllMocks();
});

describe("Merge mode", () => {
  it.each([
    ["mergeAllowed: false", UNRELATED_12],
    ["no optional keys", UNRELATED_NO_OPTIONAL_KEYS],
  ])(
    "holds Merge with its reason on an unrelated pick (%s)",
    async (_, verdict) => {
      const { user } = await settledOn(verdict);
      const merge = action("Merge");
      expect(merge).toHaveAttribute("aria-disabled", "true");
      expect(merge).not.toHaveAttribute("disabled");
      expect(merge).toHaveAccessibleDescription(
        "main and alien share no history",
      );
      // Reachable by keyboard; activation is blocked and reads nothing.
      merge.focus();
      expect(merge).toHaveFocus();
      await user.keyboard("{Enter}");
      await user.keyboard(" ");
      await user.click(merge);
      await act(() => Promise.resolve());
      expect(onRun).not.toHaveBeenCalled();
      expect(calls()).toBe(1);
    },
  );

  it("appends the shallow sentence to the reason, not to the line", async () => {
    await settledOn(UNRELATED_SHALLOW);
    expect(action("Merge")).toHaveAccessibleDescription(
      `main and alien share no history. ${SHALLOW}`,
    );
  });

  it("holds Merge when HEAD's merge options allow the join but only fast-forward", async () => {
    preview = async () => UNRELATED_FF_ONLY;
    const { user } = await renderPicker();
    await waitFor(() => expect(calls()).toBe(1));
    const merge = action("Merge");
    await waitFor(() => expect(merge).toHaveAttribute("aria-disabled", "true"));
    expect(merge).toHaveAccessibleDescription(
      "main and alien share no history",
    );
    expect(screen.getByText(MERGE_LINE)).toBeInTheDocument();
    expect(screen.queryByText(ALLOWED_LINE)).toBeNull();
    merge.focus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    await user.click(merge);
    await act(() => Promise.resolve());
    expect(onRun).not.toHaveBeenCalled();
    expect(calls()).toBe(1);
  });

  it("frees a fast-forward-only join while the merge-commit option is ticked", async () => {
    const { user } = await settledOn(UNRELATED_FF_ONLY);
    expect(action("Merge")).toHaveAttribute("aria-disabled", "true");
    const box = screen.getByRole("checkbox", {
      name: "Always create a merge commit",
    });
    await user.click(box);
    expect(action("Merge")).not.toHaveAttribute("aria-disabled");
    expect(screen.getByText(ALLOWED_LINE)).toBeInTheDocument();
    expect(screen.queryByText(MERGE_LINE)).toBeNull();
    // The option is not in the read's key: the tick re-judges the cached answer.
    expect(calls()).toBe(1);
    await user.click(action("Merge"));
    await waitFor(() =>
      expect(onRun).toHaveBeenCalledWith("merge", "alien", {
        noFf: true,
        strategy: "none",
      }),
    );
    expect(onRun).toHaveBeenCalledTimes(1);
    expect(calls()).toBe(2);
    await user.click(box);
    expect(action("Merge")).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText(MERGE_LINE)).toBeInTheDocument();
  });

  it.each([
    ["mergeAllowed: false", UNRELATED_FF_ONLY_REFUSED],
    ["no mergeAllowed key", UNRELATED_FF_ONLY_NO_ALLOW_KEY],
  ])(
    "keeps Merge held with the merge-commit option ticked (%s)",
    async (_, verdict) => {
      const { user } = await settledOn(verdict);
      await user.click(
        screen.getByRole("checkbox", { name: "Always create a merge commit" }),
      );
      expect(action("Merge")).toHaveAttribute("aria-disabled", "true");
      expect(screen.getByText(MERGE_LINE)).toBeInTheDocument();
      expect(calls()).toBe(1);
    },
  );

  it.each([
    ["mergeFfOnly: false", UNRELATED_ALLOWED],
    ["no mergeFfOnly key", UNRELATED_ALLOWED_NO_FF_KEY],
  ])(
    "leaves Merge free when HEAD's merge options join the histories (%s)",
    async (_, verdict) => {
      const { user } = await settledOn(verdict);
      expect(screen.getByText(ALLOWED_LINE)).toBeInTheDocument();
      expect(screen.queryByText(MERGE_LINE)).toBeNull();
      const merge = action("Merge");
      expect(merge).not.toHaveAttribute("aria-disabled");
      await user.click(merge);
      await waitFor(() =>
        expect(onRun).toHaveBeenCalledWith("merge", "alien", {
          noFf: false,
          strategy: "none",
        }),
      );
      expect(onRun).toHaveBeenCalledTimes(1);
    },
  );

  it("hides the discarded-changes note for an unrelated pick", async () => {
    const { user } = await settledOn(CLEAN);
    preview = async () => UNRELATED_12;
    await user.click(screen.getByRole("combobox", { name: "On conflict" }));
    await user.click(
      await screen.findByRole("option", { name: "Prefer current branch" }),
    );
    await screen.findByText(MERGE_LINE);
    expect(screen.queryByText(/side are discarded/)).toBeNull();
    // Control: the note shows for the same strategy over a clean verdict.
    preview = async () => CLEAN;
    await user.click(screen.getByRole("combobox", { name: "On conflict" }));
    await user.click(
      await screen.findByRole("option", { name: "Prefer incoming branch" }),
    );
    expect(await screen.findByText(/side are discarded/)).toBeInTheDocument();
  });

  it("keeps the discarded-changes note when merge options join the histories", async () => {
    const { user } = await settledOn(CLEAN);
    preview = async () => UNRELATED_ALLOWED;
    await user.click(screen.getByRole("combobox", { name: "On conflict" }));
    await user.click(
      await screen.findByRole("option", { name: "Prefer current branch" }),
    );
    await screen.findByText(ALLOWED_LINE);
    expect(screen.getByText(/incoming side are discarded/)).toBeInTheDocument();
  });

  it("shows the discarded-changes note over a fast-forward-only join only while the option is ticked", async () => {
    const { user } = await settledOn(CLEAN);
    preview = async () => UNRELATED_FF_ONLY;
    await user.click(screen.getByRole("combobox", { name: "On conflict" }));
    await user.click(
      await screen.findByRole("option", { name: "Prefer current branch" }),
    );
    await screen.findByText(MERGE_LINE);
    expect(screen.queryByText(/side are discarded/)).toBeNull();
    await user.click(
      screen.getByRole("checkbox", { name: "Always create a merge commit" }),
    );
    expect(screen.getByText(ALLOWED_LINE)).toBeInTheDocument();
    expect(screen.getByText(/incoming side are discarded/)).toBeInTheDocument();
  });

  it.each([
    ["clean", CLEAN, true],
    ["conflict", answer("conflict"), true],
    ["a joinable unrelated", UNRELATED_ALLOWED, true],
    ["a held unrelated", UNRELATED_12, false],
    ["fast-forward", answer("fast-forward"), false],
    ["up-to-date", answer("up-to-date"), false],
    ["a failed read", null, true],
  ] as const)(
    "keeps the discarded-changes note off until the re-keyed preview answers (%s)",
    async (_, verdict, shown) => {
      const { user } = await settledOn(CLEAN);
      const next = deferred<BranchMergePreview>();
      preview = () => next.promise;
      await user.click(screen.getByRole("combobox", { name: "On conflict" }));
      await user.click(
        await screen.findByRole("option", { name: "Prefer current branch" }),
      );
      await waitFor(() => expect(calls()).toBe(2));
      expect(screen.getByText("Checking…")).toBeInTheDocument();
      expect(screen.queryByText(/side are discarded/)).toBeNull();
      await act(async () =>
        verdict ? next.resolve(verdict) : next.reject(new Error("boom")),
      );
      await waitFor(() => expect(screen.queryByText("Checking…")).toBeNull());
      if (shown)
        expect(
          screen.getByText(/incoming side are discarded/),
        ).toBeInTheDocument();
      else expect(screen.queryByText(/side are discarded/)).toBeNull();
    },
  );

  it("keeps the other states as they were", async () => {
    const first = deferred<BranchMergePreview>();
    preview = () => first.promise;
    const { user } = await renderPicker();
    expect(await screen.findByText("Checking…")).toBeInTheDocument();
    await act(async () => first.resolve(answer("unknown")));
    await waitFor(() => expect(screen.queryByText("Checking…")).toBeNull());
    expect(action("Merge")).not.toHaveAttribute("aria-disabled");
    // Another pick whose verdict is unrelated, then a third that reads clean
    // (alien's cached "unknown" is still fresh, so returning to it reads
    // nothing).
    preview = async () => UNRELATED_12;
    await user.click(screen.getByRole("combobox", { name: "Branch" }));
    await user.click(await screen.findByRole("option", { name: "feature" }));
    await waitFor(() =>
      expect(action("Merge")).toHaveAttribute("aria-disabled", "true"),
    );
    expect(calls()).toBe(2);
    preview = async () => CLEAN;
    await user.click(screen.getByRole("combobox", { name: "Branch" }));
    await user.click(await screen.findByRole("option", { name: "release" }));
    await waitFor(() => expect(calls()).toBe(3));
    await waitFor(() =>
      expect(screen.getByText(/^Clean merge/)).toBeInTheDocument(),
    );
    expect(action("Merge")).not.toHaveAttribute("aria-disabled");
  });

  it("leaves Merge enabled over a failed preview", async () => {
    preview = async () => {
      throw new Error("boom");
    };
    await renderPicker();
    await waitFor(() => expect(calls()).toBe(1));
    await waitFor(() => expect(screen.queryByText("Checking…")).toBeNull());
    expect(action("Merge")).not.toHaveAttribute("aria-disabled");
    expect(screen.queryByText(/No shared history/)).toBeNull();
  });

  it("squash mode never reads the preview or holds its action", async () => {
    preview = async () => UNRELATED_12;
    const { user } = await renderPicker("squash");
    const squash = screen.getByRole("button", { name: "Squash and merge" });
    await user.click(squash);
    expect(onRun).toHaveBeenCalledWith("squash", "alien", {
      noFf: false,
      strategy: "none",
    });
    expect(calls()).toBe(0);
    expect(aCalls()).toBe(0);
  });

  it("keeps focus on Merge when the verdict lands and holds it", async () => {
    const first = deferred<BranchMergePreview>();
    preview = () => first.promise;
    await renderPicker();
    await screen.findByText("Checking…");
    const merge = action("Merge");
    merge.focus();
    await act(async () => first.resolve(UNRELATED_12));
    await waitFor(() =>
      expect(action("Merge")).toHaveAttribute("aria-disabled", "true"),
    );
    expect(document.activeElement).toBe(merge);
  });

  it.each([
    // The same commit under another branch name: only the name moved.
    ["branch", headAt("dev", "a".repeat(40))],
    ["commit", headAt("main", "c".repeat(40))],
  ])(
    "re-reads under a new HEAD %s, never showing the old verdict",
    async (_, moved) => {
      const { queryClient } = await settledOn(UNRELATED_12);
      expect(action("Merge")).toHaveAttribute("aria-disabled", "true");
      const next = deferred<BranchMergePreview>();
      preview = () => next.promise;
      act(() =>
        queryClient.setQueryData(["repo", REPO, "status"], {
          branch: moved,
          entries: [],
        }),
      );
      await waitFor(() => expect(calls()).toBe(2));
      await waitFor(() =>
        expect(screen.getByText("Checking…")).toBeInTheDocument(),
      );
      expect(action("Merge")).not.toHaveAttribute("aria-disabled");
      expect(screen.queryByText(/No shared history/)).toBeNull();
    },
  );

  it.each(["clean", "conflict", "fast-forward", "up-to-date", "unknown"])(
    "runs at once over a cached %s verdict, with no extra read",
    async (status) => {
      const { user } = await settledOn(answer(status));
      preview = async () => UNRELATED_12;
      await user.click(action("Merge"));
      expect(onRun).toHaveBeenCalledWith("merge", "alien", {
        noFf: false,
        strategy: "none",
      });
      expect(calls()).toBe(1);
    },
  );

  it.each([
    ["clean", CLEAN, 1, false],
    ["unrelated", UNRELATED_12, 0, true],
    ["unrelated, fast-forward only", UNRELATED_FF_ONLY, 0, true],
    ["a rejection", null, 1, false],
  ] as const)(
    "joins the read in flight and acts on its answer (%s)",
    async (_, verdict, runs, held) => {
      const first = deferred<BranchMergePreview>();
      preview = () => first.promise;
      const { user } = await renderPicker();
      await waitFor(() => expect(calls()).toBe(1));
      const merge = action("Merge");
      await user.click(merge);
      expect(calls()).toBe(1);
      // Never natively disabled while the read runs.
      expect(merge).not.toHaveAttribute("disabled");
      expect(merge).not.toHaveAttribute("aria-disabled");
      await act(async () =>
        verdict ? first.resolve(verdict) : first.reject(new Error("boom")),
      );
      await waitFor(() => expect(onRun).toHaveBeenCalledTimes(runs));
      expect(calls()).toBe(1);
      if (held)
        await waitFor(() =>
          expect(action("Merge")).toHaveAttribute("aria-disabled", "true"),
        );
      await act(() => Promise.resolve());
      expect(onRun).toHaveBeenCalledTimes(runs);
    },
  );

  it.each([
    ["clean", CLEAN, false, 1, false],
    ["unrelated", UNRELATED_12, false, 0, true],
    ["unrelated, fast-forward only", UNRELATED_FF_ONLY, false, 0, true],
    [
      "unrelated, fast-forward only, merge commit ticked",
      UNRELATED_FF_ONLY,
      true,
      1,
      false,
    ],
    ["a rejection", null, false, 1, false],
  ] as const)(
    "reads once from an idle query with no data (%s)",
    async (_, verdict, noFf, runs, held) => {
      preview = async () => {
        throw new Error("first read fails");
      };
      const { user } = await renderPicker();
      await waitFor(() => expect(calls()).toBe(1));
      await waitFor(() => expect(screen.queryByText("Checking…")).toBeNull());
      if (noFf)
        await user.click(
          screen.getByRole("checkbox", {
            name: "Always create a merge commit",
          }),
        );
      preview = async () => {
        if (verdict) return verdict;
        throw new Error("boom");
      };
      await user.click(action("Merge"));
      await waitFor(() => expect(calls()).toBe(2));
      await waitFor(() => expect(onRun).toHaveBeenCalledTimes(runs));
      if (held)
        await waitFor(() =>
          expect(action("Merge")).toHaveAttribute("aria-disabled", "true"),
        );
      await act(() => Promise.resolve());
      expect(onRun).toHaveBeenCalledTimes(runs);
      if (runs)
        expect(onRun).toHaveBeenCalledWith("merge", "alien", {
          noFf,
          strategy: "none",
        });
    },
  );

  it.each([
    ["a clean answer", CLEAN, headAt("main", "c".repeat(40))],
    [
      "an allowed unrelated answer",
      UNRELATED_ALLOWED,
      headAt("main", "c".repeat(40)),
    ],
    ["a held unrelated answer", UNRELATED_12, headAt("main", "c".repeat(40))],
    ["a rejected read", null, headAt("main", "c".repeat(40))],
    [
      "a clean answer, only the branch name moved",
      CLEAN,
      headAt("dev", "a".repeat(40)),
    ],
  ] as const)(
    "refuses when HEAD moved while the fresh read ran (%s)",
    async (_, verdict, moved) => {
      const info = vi.spyOn(toast, "info");
      const { user, queryClient } = await settledOn(UNRELATED_ALLOWED);
      const fresh = deferred<BranchMergePreview>();
      preview = () => fresh.promise;
      await user.click(action("Merge"));
      await waitFor(() => expect(calls()).toBe(2));
      // The move re-keys the hook; its own read never settles.
      preview = () => new Promise(() => undefined);
      act(() =>
        queryClient.setQueryData(["repo", REPO, "status"], {
          branch: moved,
          entries: [],
        }),
      );
      await act(async () =>
        verdict ? fresh.resolve(verdict) : fresh.reject(new Error("boom")),
      );
      await waitFor(() => expect(info).toHaveBeenCalledWith(HEAD_MOVED_MERGE));
      expect(info).not.toHaveBeenCalledWith(HEAD_MOVED);
      expect(onRun).not.toHaveBeenCalled();
    },
  );
});

describe("a fresh read that settles late", () => {
  async function pendingPress(mode: "merge" | "rebase") {
    const first = deferred<BranchMergePreview>();
    const firstA = deferred<BranchAncestry>();
    preview = () => first.promise;
    ancestry = () => firstA.promise;
    const r = await renderPicker(mode);
    await waitFor(() => expect(mode === "merge" ? calls() : aCalls()).toBe(1));
    await r.user.click(action(mode === "merge" ? "Merge" : "Rebase"));
    return { ...r, first, firstA };
  }
  const settle = async <T,>(first: { resolve: (v: T) => void }, v: T) => {
    await act(async () => first.resolve(v));
    await act(() => Promise.resolve());
  };

  it("does nothing once the picker closed", async () => {
    const error = vi.spyOn(toast, "error");
    const { first } = await pendingPress("merge");
    harness("close picker");
    await settle(first, CLEAN);
    expect(onRun).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("does nothing once the picker unmounted", async () => {
    const error = vi.spyOn(toast, "error");
    const info = vi.spyOn(toast, "info");
    const { firstA, view } = await pendingPress("rebase");
    view.unmount();
    await settle(firstA, A_RELATED);
    expect(onRun).not.toHaveBeenCalled();
    expect(useConfirm.getState().request).toBeNull();
    expect(error).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it("does nothing once another branch was picked", async () => {
    const { first, user } = await pendingPress("merge");
    await user.click(screen.getByRole("combobox", { name: "Branch" }));
    await user.click(await screen.findByRole("option", { name: "feature" }));
    await settle(first, CLEAN);
    expect(onRun).not.toHaveBeenCalled();
  });

  it("does nothing once the mode changed", async () => {
    const { firstA } = await pendingPress("rebase");
    harness("open merge");
    await settle(firstA, A_UNRELATED_12);
    expect(onRun).not.toHaveBeenCalled();
    expect(useConfirm.getState().request).toBeNull();
  });

  it("does nothing once the conflict strategy changed", async () => {
    const { first, user } = await pendingPress("merge");
    await user.click(screen.getByRole("combobox", { name: "On conflict" }));
    await user.click(
      await screen.findByRole("option", { name: "Prefer current branch" }),
    );
    await settle(first, CLEAN);
    expect(onRun).not.toHaveBeenCalled();
  });

  it("does nothing once the merge-commit option changed", async () => {
    const { first, user } = await pendingPress("merge");
    await user.click(
      screen.getByRole("checkbox", { name: "Always create a merge commit" }),
    );
    await settle(first, CLEAN);
    expect(onRun).not.toHaveBeenCalled();
  });

  it("ignores a second press while the read runs", async () => {
    const { first, user, queryClient } = await pendingPress("merge");
    const fetchQuery = vi.spyOn(queryClient, "fetchQuery");
    await user.click(action("Merge"));
    expect(fetchQuery).not.toHaveBeenCalled();
    expect(calls()).toBe(1);
    await settle(first, CLEAN);
    expect(onRun).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["merge", "the store alone", "nothing was merged"],
    ["merge", "the store and the prop", "nothing was merged"],
    ["rebase", "the store alone", "nothing was rebased"],
    ["rebase", "the store and the prop", "nothing was rebased"],
  ] as const)(
    "says nothing was done after a repository switch (%s, %s)",
    async (mode, how, outcome) => {
      const info = vi.spyOn(toast, "info");
      const error = vi.spyOn(toast, "error");
      const { first, firstA } = await pendingPress(mode);
      if (how === "the store alone")
        act(() => useUiStore.setState({ repoPath: OTHER_REPO }));
      else harness("switch away");
      if (mode === "merge") await settle(first, CLEAN);
      else await settle(firstA, A_UNRELATED_12);
      expect(onRun).not.toHaveBeenCalled();
      expect(useConfirm.getState().request).toBeNull();
      expect(info).toHaveBeenCalledWith(
        `You switched repositories while the dialog was open — ${outcome} in picker.`,
      );
      expect(info).toHaveBeenCalledTimes(1);
      expect(error).not.toHaveBeenCalled();
    },
  );

  it("says nothing was rebased after a switch that lands as the confirm is answered", async () => {
    const info = vi.spyOn(toast, "info");
    const { firstA } = await pendingPress("rebase");
    await settle(firstA, A_UNRELATED_12);
    await waitFor(() => expect(useConfirm.getState().request).not.toBeNull());
    act(() => {
      useConfirm.getState().answer(true);
      useUiStore.setState({ repoPath: OTHER_REPO });
    });
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        "You switched repositories while the dialog was open — nothing was rebased in picker.",
      ),
    );
    expect(info).toHaveBeenCalledTimes(1);
    expect(onRun).not.toHaveBeenCalled();
  });

  it.each(["merge", "rebase"] as const)(
    "does nothing after a switch to another repository and back (%s)",
    async (mode) => {
      const info = vi.spyOn(toast, "info");
      const error = vi.spyOn(toast, "error");
      const { first, firstA } = await pendingPress(mode);
      harness("switch away");
      harness("switch back");
      if (mode === "merge") await settle(first, CLEAN);
      else await settle(firstA, A_RELATED);
      expect(onRun).not.toHaveBeenCalled();
      expect(useConfirm.getState().request).toBeNull();
      expect(info).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    },
  );
});

describe("Rebase mode", () => {
  it("reads only the shared-history check, never the merge preview", async () => {
    const { user } = await settledOnRebase(A_RELATED);
    ancestry = async () => A_UNRELATED_12;
    await user.click(action("Rebase"));
    await waitFor(() => expect(useConfirm.getState().request).not.toBeNull());
    act(() => useConfirm.getState().answer(true));
    await waitFor(() => expect(onRun).toHaveBeenCalledTimes(1));
    expect(aCalls()).toBe(2);
    expect(calls()).toBe(0);
  });

  it("shows only the warning line, in a box present all along", async () => {
    const first = deferred<BranchAncestry>();
    ancestry = () => first.promise;
    await renderPicker("rebase");
    await waitFor(() => expect(aCalls()).toBe(1));
    const box = screen
      .getByRole("dialog")
      .querySelector(".min-h-5") as HTMLElement;
    expect(box).not.toBeNull();
    expect(screen.queryByText("Checking…")).toBeNull();
    await act(async () => first.resolve(A_UNRELATED_12));
    expect(await screen.findByText(REBASE_LINE)).toBeInTheDocument();
    expect(box).toContainElement(screen.getByText(REBASE_LINE));
    expect(screen.queryByText(/Git won't merge/)).toBeNull();
    expect(action("Rebase")).not.toHaveAttribute("aria-disabled");
    expect(calls()).toBe(0);
  });

  it("reads fresh over a cached related answer and asks before replaying", async () => {
    const { user } = await settledOnRebase(A_RELATED);
    ancestry = async () => A_UNRELATED_12;
    await user.click(action("Rebase"));
    await waitFor(() => expect(useConfirm.getState().request).not.toBeNull());
    expect(aCalls()).toBe(2);
    const req = useConfirm.getState().request;
    expect(req?.title).toBe("main and alien share no history");
    expect(req?.body).toBe(
      "alien has no commit in common with main. Rebasing replays all 12 commits on main onto it.",
    );
    expect(req?.confirmLabel).toBe("Replay 12 commits");
    await waitFor(() => expect(confirmCancel()).toHaveFocus());
    expect(onRun).not.toHaveBeenCalled();
  });

  it("uses the singular for one commit", async () => {
    const { user } = await settledOnRebase(A_RELATED);
    ancestry = async () => ({ ...A_UNRELATED_12, replayCount: 1 });
    await user.click(action("Rebase"));
    await waitFor(() => expect(useConfirm.getState().request).not.toBeNull());
    const req = useConfirm.getState().request;
    expect(req?.body).toBe(
      "alien has no commit in common with main. Rebasing replays your 1 commit on main onto it.",
    );
    expect(req?.confirmLabel).toBe("Replay 1 commit");
  });

  it("appends the shallow sentence to the confirm's body only", async () => {
    const { user } = await settledOnRebase(A_RELATED);
    ancestry = async () => A_UNRELATED_SHALLOW;
    await user.click(action("Rebase"));
    await waitFor(() => expect(useConfirm.getState().request).not.toBeNull());
    const req = useConfirm.getState().request;
    expect(req?.title).toBe("main and alien share no history");
    expect(req?.body).toBe(
      `alien has no commit in common with main. Rebasing replays all 12 commits on main onto it. ${SHALLOW}`,
    );
    expect(req?.confirmLabel).toBe("Replay 12 commits");
    await waitFor(() =>
      expect(screen.getByText(REBASE_LINE)).toBeInTheDocument(),
    );
  });

  it("runs with no confirm over a cached unrelated that is now related", async () => {
    const { user } = await settledOnRebase(A_UNRELATED_12);
    ancestry = async () => A_RELATED;
    await user.click(action("Rebase"));
    await waitFor(() => expect(onRun).toHaveBeenCalledTimes(1));
    expect(aCalls()).toBe(2);
    expect(useConfirm.getState().request).toBeNull();
    // A related run sends no pin: the call carries three arguments only.
    expect(onRun.mock.calls[0]).toEqual([
      "rebase",
      "alien",
      { noFf: false, strategy: "none" },
    ]);
  });

  it("joins a read in flight rather than starting one", async () => {
    const first = deferred<BranchAncestry>();
    ancestry = () => first.promise;
    const { user } = await renderPicker("rebase");
    await waitFor(() => expect(aCalls()).toBe(1));
    const rebase = action("Rebase");
    await user.click(rebase);
    expect(rebase).not.toHaveAttribute("disabled");
    expect(rebase).not.toHaveAttribute("aria-disabled");
    rebase.focus();
    expect(rebase).toHaveFocus();
    await act(async () => first.resolve(A_UNRELATED_12));
    await waitFor(() => expect(useConfirm.getState().request).not.toBeNull());
    expect(aCalls()).toBe(1);
  });

  async function asked() {
    const r = await settledOnRebase(A_RELATED);
    ancestry = async () => A_UNRELATED_12;
    const rebase = action("Rebase");
    await r.user.click(rebase);
    await waitFor(() => expect(confirmCancel()).toHaveFocus());
    return { ...r, rebase };
  }

  it.each(["Cancel", "Escape"])(
    "%s leaves the picker open with its pick and refocuses Rebase",
    async (how) => {
      const { user, rebase } = await asked();
      if (how === "Cancel") await user.click(confirmCancel());
      else await user.keyboard("{Escape}");
      await waitFor(() => expect(useConfirm.getState().request).toBeNull());
      await waitFor(() => expect(rebase).toHaveFocus());
      expect(onRun).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(
        screen.getByRole("combobox", { name: "Branch" }),
      ).toHaveTextContent("alien");
    },
  );

  it("Replay runs the rebase once", async () => {
    await asked();
    act(() => useConfirm.getState().answer(true));
    await waitFor(() => expect(onRun).toHaveBeenCalledTimes(1));
    expect(onRun).toHaveBeenCalledWith(
      "rebase",
      "alien",
      { noFf: false, strategy: "none" },
      PIN,
    );
  });

  it("refuses to close the picker under a pending ask", async () => {
    await asked();
    const picker = screen
      .getAllByRole("dialog", { hidden: true })
      .find((d) => d.textContent?.includes("Rebase main onto")) as HTMLElement;
    fireEvent.keyDown(picker, { key: "Escape" });
    await act(() => Promise.resolve());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText("Rebase main onto")).toBeInTheDocument();
    expect(useConfirm.getState().request).not.toBeNull();
    expect(onRun).not.toHaveBeenCalled();
  });

  it("an Escape during the fresh read closes it, and the settle asks nothing", async () => {
    const { user } = await settledOnRebase(A_RELATED);
    const fresh = deferred<BranchAncestry>();
    ancestry = () => fresh.promise;
    await user.click(action("Rebase"));
    await waitFor(() => expect(aCalls()).toBe(2));
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => fresh.resolve(A_UNRELATED_12));
    await act(() => Promise.resolve());
    expect(useConfirm.getState().request).toBeNull();
    expect(onRun).not.toHaveBeenCalled();
  });

  it.each([
    [
      "absent",
      ancestryWire(`{"status":"unrelated","shallow":false,"pin":${PIN_JSON}}`),
    ],
    ["0", { ...A_UNRELATED_12, replayCount: 0 }],
  ])("a count that is %s toasts and runs nothing", async (_, verdict) => {
    const error = vi.spyOn(toast, "error");
    const { user } = await settledOnRebase(A_RELATED);
    ancestry = async () => verdict;
    await user.click(action("Rebase"));
    await waitFor(() =>
      expect(error).toHaveBeenCalledWith(
        "Couldn't count the commits a rebase would replay — try again.",
      ),
    );
    expect(useConfirm.getState().request).toBeNull();
    expect(onRun).not.toHaveBeenCalled();
  });

  it("refuses when HEAD moved while the confirm was open", async () => {
    const info = vi.spyOn(toast, "info");
    const { queryClient } = await asked();
    act(() =>
      queryClient.setQueryData(["repo", REPO, "status"], {
        branch: headAt("main", "d".repeat(40)),
        entries: [],
      }),
    );
    act(() => useConfirm.getState().answer(true));
    await waitFor(() => expect(info).toHaveBeenCalledWith(HEAD_MOVED));
    expect(onRun).not.toHaveBeenCalled();
  });

  it.each([
    ["branch", { ...PIN, headBranch: "dev" }],
    ["commit", { ...PIN, headTip: "c".repeat(40) }],
  ])(
    "refuses a pin whose %s differs from the HEAD it pressed under",
    async (_, pin) => {
      const info = vi.spyOn(toast, "info");
      const { user } = await settledOnRebase(A_RELATED);
      ancestry = async () => ({ ...A_UNRELATED_12, pin });
      const statusReads = sCalls();
      await user.click(action("Rebase"));
      await waitFor(() => expect(info).toHaveBeenCalledWith(HEAD_MOVED));
      // The refusal re-reads status, so the dialog relabels before the poll.
      await waitFor(() => expect(sCalls()).toBe(statusReads + 1));
      expect(aCalls()).toBe(2);
      expect(useConfirm.getState().request).toBeNull();
      expect(onRun).not.toHaveBeenCalled();
    },
  );

  it("refuses a detached pin against a press-time HEAD on a branch", async () => {
    const info = vi.spyOn(toast, "info");
    const { user } = await settledOnRebase(A_RELATED);
    expect(head.name).toBe("main");
    ancestry = async () => ({
      ...A_UNRELATED_12,
      pin: { ...PIN, headBranch: null },
    });
    await user.click(action("Rebase"));
    await waitFor(() => expect(info).toHaveBeenCalledWith(HEAD_MOVED));
    expect(useConfirm.getState().request).toBeNull();
    expect(onRun).not.toHaveBeenCalled();
  });

  it("refuses a branch pin against a detached press-time HEAD", async () => {
    head = {
      name: null,
      oid: "a".repeat(40),
      detached: true,
      upstream: null,
    } as unknown as BranchHead;
    const info = vi.spyOn(toast, "info");
    const { user } = await settledOnRebase(A_RELATED);
    expect(PIN.headBranch).toBe("main");
    expect(PIN.headTip).toBe(head.oid);
    ancestry = async () => A_UNRELATED_12;
    await user.click(action("Rebase"));
    await waitFor(() => expect(info).toHaveBeenCalledWith(HEAD_MOVED));
    expect(useConfirm.getState().request).toBeNull();
    expect(onRun).not.toHaveBeenCalled();
  });

  it("an unrelated answer whose pin has no headBranch key toasts and asks nothing", async () => {
    const error = vi.spyOn(toast, "error");
    const keyless = ancestryWire(
      `{"status":"unrelated","replayCount":12,"shallow":false,"pin":{"headTip":"${"a".repeat(40)}","ontoTip":"${"b".repeat(40)}"}}`,
    );
    expect(keyless.pin).not.toHaveProperty("headBranch");
    const { user } = await settledOnRebase(A_RELATED);
    ancestry = async () => keyless;
    await user.click(action("Rebase"));
    await waitFor(() => expect(error).toHaveBeenCalledWith(CHECK_FAILED));
    expect(useConfirm.getState().request).toBeNull();
    expect(onRun).not.toHaveBeenCalled();
  });

  it.each([
    [
      "absent",
      ancestryWire('{"status":"unrelated","replayCount":12,"shallow":false}'),
    ],
    [
      "malformed",
      ancestryWire(
        `{"status":"unrelated","replayCount":12,"shallow":false,"pin":{"headBranch":"main","headTip":"","ontoTip":"${"b".repeat(40)}"}}`,
      ),
    ],
  ])(
    "an unrelated answer with a pin %s toasts and asks nothing",
    async (_, verdict) => {
      const error = vi.spyOn(toast, "error");
      const { user } = await settledOnRebase(A_RELATED);
      ancestry = async () => verdict;
      await user.click(action("Rebase"));
      await waitFor(() => expect(error).toHaveBeenCalledWith(CHECK_FAILED));
      expect(aCalls()).toBe(2);
      expect(useConfirm.getState().request).toBeNull();
      expect(onRun).not.toHaveBeenCalled();
    },
  );

  it("asks on a detached HEAD and forwards its pin", async () => {
    head = {
      name: null,
      oid: "e".repeat(64),
      detached: true,
      upstream: null,
    } as unknown as BranchHead;
    const detachedPin = ancestryWire(
      `{"status":"unrelated","replayCount":12,"shallow":false,"pin":{"headBranch":null,"headTip":"${"e".repeat(64)}","ontoTip":"${"b".repeat(64)}"}}`,
    );
    const { user } = await settledOnRebase(A_RELATED);
    ancestry = async () => detachedPin;
    await user.click(action("Rebase"));
    await waitFor(() => expect(useConfirm.getState().request).not.toBeNull());
    act(() => useConfirm.getState().answer(true));
    await waitFor(() => expect(onRun).toHaveBeenCalledTimes(1));
    expect(onRun).toHaveBeenCalledWith(
      "rebase",
      "alien",
      { noFf: false, strategy: "none" },
      { headBranch: null, headTip: "e".repeat(64), ontoTip: "b".repeat(64) },
    );
  });

  it.each([
    // The same commit under another branch name: only the name moved.
    ["branch", headAt("dev", "a".repeat(40))],
    ["commit", headAt("main", "c".repeat(40))],
  ])(
    "re-reads under a new HEAD %s, never showing the old verdict",
    async (_, moved) => {
      const { queryClient } = await settledOnRebase(A_UNRELATED_12);
      ancestry = () => new Promise(() => undefined);
      act(() =>
        queryClient.setQueryData(["repo", REPO, "status"], {
          branch: moved,
          entries: [],
        }),
      );
      await waitFor(() => expect(aCalls()).toBe(2));
      await waitFor(() => expect(screen.queryByText(REBASE_LINE)).toBeNull());
      expect(action("Rebase")).not.toHaveAttribute("aria-disabled");
    },
  );

  it.each([
    [
      "unborn",
      A_UNBORN,
      "main has no commits yet, so there's nothing to rebase.",
    ],
    ["missing", A_MISSING, "alien no longer exists. Pick another branch."],
  ] as const)(
    "names an %s answer and runs nothing",
    async (_, verdict, message) => {
      const error = vi.spyOn(toast, "error");
      const { user } = await settledOnRebase(verdict);
      // Only the press reads it: the box stays empty and Rebase enabled.
      expect(screen.queryByText(/No shared history/)).toBeNull();
      expect(action("Rebase")).not.toHaveAttribute("aria-disabled");
      await user.click(action("Rebase"));
      await waitFor(() => expect(error).toHaveBeenCalledWith(message));
      expect(error).not.toHaveBeenCalledWith(CHECK_FAILED);
      expect(error).toHaveBeenCalledTimes(1);
      expect(aCalls()).toBe(2);
      expect(useConfirm.getState().request).toBeNull();
      expect(onRun).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["related", A_RELATED],
    ["unrelated", A_UNRELATED_12],
    ["unborn", A_UNBORN],
  ] as const)(
    "refuses when HEAD moved while the fresh read ran (%s)",
    async (_, verdict) => {
      const error = vi.spyOn(toast, "error");
      const info = vi.spyOn(toast, "info");
      const { user, queryClient } = await settledOnRebase(A_RELATED);
      const fresh = deferred<BranchAncestry>();
      ancestry = () => fresh.promise;
      await user.click(action("Rebase"));
      await waitFor(() => expect(aCalls()).toBe(2));
      act(() =>
        queryClient.setQueryData(["repo", REPO, "status"], {
          branch: headAt("main", "e".repeat(40)),
          entries: [],
        }),
      );
      await act(async () => fresh.resolve(verdict));
      await waitFor(() => expect(info).toHaveBeenCalledWith(HEAD_MOVED));
      expect(error).not.toHaveBeenCalled();
      expect(onRun).not.toHaveBeenCalled();
      expect(useConfirm.getState().request).toBeNull();
    },
  );

  it.each([
    ["an unknown answer", "unknown"],
    ["a status this build doesn't name", "gone"],
    ["a rejected read", "rejected"],
  ])(
    "fails closed on %s: toasts, asks nothing, runs nothing",
    async (_, how) => {
      const error = vi.spyOn(toast, "error");
      const { user } = await settledOnRebase(A_UNRELATED_12);
      ancestry = async () => {
        if (how === "rejected") throw new Error("boom");
        return how === "gone" ? A_GONE : A_UNKNOWN;
      };
      await user.click(action("Rebase"));
      await waitFor(() => expect(error).toHaveBeenCalledWith(CHECK_FAILED));
      expect(aCalls()).toBe(2);
      expect(onRun).not.toHaveBeenCalled();
      expect(useConfirm.getState().request).toBeNull();
    },
  );

  it("fails closed with no HEAD in the status cache", async () => {
    const error = vi.spyOn(toast, "error");
    vi.mocked(gitStatus).mockImplementation(() => new Promise(() => undefined));
    const { user } = await renderPicker("rebase");
    await user.click(action("Rebase"));
    expect(error).toHaveBeenCalledWith(CHECK_FAILED);
    expect(aCalls()).toBe(0);
    expect(onRun).not.toHaveBeenCalled();
    expect(useConfirm.getState().request).toBeNull();
  });
});

describe("reopening over a cached verdict", () => {
  it("re-reads a cached unrelated and frees Merge on a clean answer", async () => {
    await settledOn(UNRELATED_12);
    expect(action("Merge")).toHaveAttribute("aria-disabled", "true");
    harness("close picker");
    preview = async () => CLEAN;
    harness("open merge");
    await waitFor(() => expect(calls()).toBe(2));
    await waitFor(() =>
      expect(action("Merge")).not.toHaveAttribute("aria-disabled"),
    );
  });

  it("does not re-read a cached clean", async () => {
    await settledOn(CLEAN);
    harness("close picker");
    harness("open merge");
    await screen.findByRole("button", { name: "Merge" });
    await act(() => Promise.resolve());
    expect(calls()).toBe(1);
  });

  it("re-reads a cached unrelated in rebase mode too", async () => {
    await settledOnRebase(A_UNRELATED_12);
    harness("close picker");
    harness("open rebase");
    await waitFor(() => expect(aCalls()).toBe(2));
  });
});
