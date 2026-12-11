import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PAGE_SIZE } from "@/features/conversations/LoadMoreRow";
import { type SelectedIssue, useUiStore } from "@/lib/stores/ui";

// The issue list's one-shot align: armed only by an open from outside the list,
// retired by the user's own pick, and consumed through a stamped settle.

const A = "C:/repos/alpha";
const B = "C:/repos/beta";
const st = () => useUiStore.getState();
const issue = (n: number): SelectedIssue => ({
  kind: "remote",
  id: String(n),
});

let sets: ReturnType<typeof vi.fn<() => void>>;
let unsubscribe: () => void;

beforeEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ repoPath: A });
  sets = vi.fn<() => void>();
  unsubscribe = useUiStore.subscribe(sets);
});
afterEach(() => {
  unsubscribe();
  useUiStore.setState(useUiStore.getInitialState(), true);
});

/** Runs `write` and asserts it set nothing at all. */
function expectNoSet(write: () => void) {
  const before = st();
  write();
  expect(sets).not.toHaveBeenCalled();
  expect(st().listFilters).toBe(before.listFilters);
  expect(st().pendingIssueAlign).toBe(before.pendingIssueAlign);
}

/** Selects `selected` with the align up and the list on `state` at depth 300. */
function arm(
  selected: SelectedIssue = issue(7),
  state: "open" | "closed" = "open",
) {
  useUiStore.setState({
    selectedIssue: selected,
    pendingIssueAlign: true,
    listFilters: { ...st().listFilters, issueState: state, issueLimit: 300 },
  });
  sets.mockClear();
}

describe("arming", () => {
  it("an openIssue landing selects the issue on the Issues tab and arms", () => {
    st().openIssue({ repoPath: A, repoName: "alpha", number: 7 });
    expect(st().selectedIssue).toEqual({ kind: "remote", id: "7" });
    expect(st().repoTab).toBe("issues");
    expect(st().pendingIssueAlign).toBe(true);
  });

  it("an off-list pick selects and arms in one set, bumping the epoch once", () => {
    const epoch = st().interactionEpoch;
    st().selectIssueWithAlign(issue(2));
    expect(sets).toHaveBeenCalledTimes(1);
    expect(st().selectedIssue).toEqual(issue(2));
    expect(st().pendingIssueAlign).toBe(true);
    expect(st().interactionEpoch).toBe(epoch + 1);
  });

  it("a list pick and a deselect clear it", () => {
    arm();
    st().selectIssue(issue(3));
    expect(st().pendingIssueAlign).toBe(false);
    arm();
    st().selectIssue(null);
    expect(st().pendingIssueAlign).toBe(false);
  });
});

describe("setIssueListState", () => {
  it("the user's pick moves the tab, returns to the first page and retires the align, in one set", () => {
    arm();
    const epoch = st().interactionEpoch;
    st().setIssueListState(A, "closed");
    expect(st().listFilters.issueState).toBe("closed");
    expect(st().listFilters.issueLimit).toBe(PAGE_SIZE);
    expect(st().pendingIssueAlign).toBe(false);
    expect(sets).toHaveBeenCalledTimes(1);
    expect(st().interactionEpoch).toBe(epoch);
  });

  it("a pick of the tab already shown still retires the align", () => {
    useUiStore.setState({ selectedIssue: issue(7), pendingIssueAlign: true });
    sets.mockClear();
    st().setIssueListState(A, "open");
    expect(st().pendingIssueAlign).toBe(false);
  });

  it("a pick stamped for another repository changes nothing", () => {
    arm();
    expectNoSet(() => st().setIssueListState(B, "closed"));
  });

  it("the generic writers refuse the state key", () => {
    // Never called: the pins are compile-time.
    const writesState = () => {
      // @ts-expect-error issueState moves only through the issue actions
      st().patchListFilters(A, { issueState: "closed" });
      // @ts-expect-error issueState moves only through the issue actions
      st().setListFilter(A, "issueState", "closed");
    };
    expect(writesState).toBeTypeOf("function");
  });
});

describe("settleIssueAlign", () => {
  const expectA = { repoPath: A, issue: issue(7) };

  it("refuses a settle stamped for another repository", () => {
    arm();
    let result: unknown;
    expectNoSet(() => {
      result = st().settleIssueAlign(
        { repoPath: B, issue: issue(7) },
        { tab: "closed" },
      );
    });
    expect(result).toEqual({ acted: false, moved: false });
  });

  it("refuses a settle for another id", () => {
    arm();
    let result: unknown;
    expectNoSet(() => {
      result = st().settleIssueAlign(
        { repoPath: A, issue: issue(8) },
        { tab: "closed" },
      );
    });
    expect(result).toEqual({ acted: false, moved: false });
  });

  it("refuses a settle for another kind with the same id", () => {
    arm();
    let result: unknown;
    expectNoSet(() => {
      result = st().settleIssueAlign(
        { repoPath: A, issue: { kind: "local", id: "7" } },
        { tab: "closed" },
      );
    });
    expect(result).toEqual({ acted: false, moved: false });
  });

  it("refuses a settle with the flag down", () => {
    arm();
    useUiStore.setState({ pendingIssueAlign: false });
    sets.mockClear();
    let result: unknown;
    expectNoSet(() => {
      result = st().settleIssueAlign(expectA, { tab: "closed" });
    });
    expect(result).toEqual({ acted: false, moved: false });
  });

  it("moves the tab and returns to the first page when it moves", () => {
    arm(issue(7), "open");
    const epoch = st().interactionEpoch;
    expect(st().settleIssueAlign(expectA, { tab: "closed" })).toEqual({
      acted: true,
      moved: true,
    });
    expect(st().listFilters.issueState).toBe("closed");
    expect(st().listFilters.issueLimit).toBe(PAGE_SIZE);
    expect(st().pendingIssueAlign).toBe(false);
    expect(sets).toHaveBeenCalledTimes(1);
    expect(st().interactionEpoch).toBe(epoch);
  });

  it("keeps the depth when the tab already lists the issue", () => {
    arm(issue(7), "closed");
    expect(st().settleIssueAlign(expectA, { tab: "closed" })).toEqual({
      acted: true,
      moved: false,
    });
    expect(st().listFilters.issueState).toBe("closed");
    expect(st().listFilters.issueLimit).toBe(300);
    expect(st().pendingIssueAlign).toBe(false);
  });

  it("a null outcome only disarms", () => {
    arm();
    const filters = st().listFilters;
    expect(st().settleIssueAlign(expectA, null)).toEqual({
      acted: true,
      moved: false,
    });
    expect(st().pendingIssueAlign).toBe(false);
    expect(st().listFilters).toBe(filters);
  });
});

describe("clearRemoteSelections", () => {
  it("drops a remote issue with its align and leaves a local one armed", () => {
    arm();
    st().clearRemoteSelections();
    expect(st().selectedIssue).toBeNull();
    expect(st().pendingIssueAlign).toBe(false);
    const local: SelectedIssue = { kind: "local", id: "7" };
    arm(local);
    st().clearRemoteSelections();
    expect(st().selectedIssue).toEqual(local);
    expect(st().pendingIssueAlign).toBe(true);
  });
});
