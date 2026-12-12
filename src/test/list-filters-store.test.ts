import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_FACETS, withPicked } from "@/features/actions/run-filters";
import { PAGE_SIZE } from "@/features/conversations/LoadMoreRow";
import {
  DEFAULT_LIST_FILTERS,
  type ListFilters,
  useUiStore,
} from "@/lib/stores/ui";

// The list-filter writers of the ui store: each stamped with the repository it was issued
// for, each setting nothing when another one is live or nothing would change.

const A = "C:/repos/alpha";
const B = "C:/repos/beta";
const st = () => useUiStore.getState();
const pr = (n: number) => ({ kind: "remote" as const, id: String(n) });
const issue = (n: number) => ({ kind: "remote" as const, id: String(n) });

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
  expect(st().pendingPrAlign).toBe(before.pendingPrAlign);
}

describe("the defaults", () => {
  it("are the store's initial list filters, with one page per list", () => {
    expect(useUiStore.getInitialState().listFilters).toEqual(
      DEFAULT_LIST_FILTERS,
    );
    expect(Object.keys(DEFAULT_LIST_FILTERS)).toHaveLength(31);
    expect(DEFAULT_LIST_FILTERS.prLimit).toBe(PAGE_SIZE);
    expect(DEFAULT_LIST_FILTERS.issueLimit).toBe(PAGE_SIZE);
    expect(DEFAULT_LIST_FILTERS.discussionsLimit).toBe(PAGE_SIZE);
  });
});

describe("setListFilter and patchListFilters", () => {
  it("writes the live tab's key, keeping every other key's reference", () => {
    // Off the defaults, so a writer that rebuilt from them would lose these.
    useUiStore.setState({
      listFilters: {
        ...DEFAULT_LIST_FILTERS,
        prAuthors: ["alice", "bob"],
        actionsFacets: withPicked(EMPTY_FACETS, {
          kind: "workflow",
          value: "7",
          label: "CI",
        }),
      },
    });
    sets.mockClear();
    const before = st().listFilters;
    st().setListFilter(A, "prSearch", "fix");
    expect(st().listFilters.prSearch).toBe("fix");
    for (const key of Object.keys(before) as (keyof ListFilters)[])
      if (key !== "prSearch")
        expect(st().listFilters[key], key).toBe(before[key]);
    expect(sets).toHaveBeenCalledTimes(1);
  });

  it("a write stamped for another repository changes nothing", () => {
    expectNoSet(() => st().setListFilter(B, "prSearch", "fix"));
    expectNoSet(() =>
      st().patchListFilters(B, { historySearch: "h", historySearchAll: true }),
    );
  });

  it("an unchanged value sets nothing, a list compared by its items in order", () => {
    st().setListFilter(A, "changesKinds", ["new", "deleted"]);
    sets.mockClear();
    expectNoSet(() =>
      st().setListFilter(A, "changesKinds", ["new", "deleted"]),
    );
    expectNoSet(() => st().setListFilter(A, "prSearch", ""));
    st().setListFilter(A, "changesKinds", ["deleted", "new"]);
    expect(st().listFilters.changesKinds).toEqual(["deleted", "new"]);
  });

  it("an equal run-filter write keeps the stored reference", () => {
    const picks = [
      { kind: "workflow" as const, value: "7", label: "CI" },
      { kind: "event" as const, value: "push", label: "push" },
      { kind: "status" as const, value: "failure", label: "failure" },
      { kind: "branch" as const, value: "dev", label: "dev" },
      { kind: "actor" as const, value: "42", label: "octo" },
    ];
    // Two independent passes: equal content, no shared nested reference.
    const first = picks.reduce(withPicked, EMPTY_FACETS);
    const again = picks.toReversed().reduce(withPicked, EMPTY_FACETS);
    expect(Object.keys(again)).not.toEqual(Object.keys(first));
    expect(again.workflow).not.toBe(first.workflow);
    st().setListFilter(A, "actionsFacets", first);
    const stored = st().listFilters;
    expect(stored.actionsFacets).toBe(first);
    sets.mockClear();
    expectNoSet(() => st().setListFilter(A, "actionsFacets", again));
    expect(st().listFilters).toBe(stored);
    // A nested member that differs is a change.
    st().setListFilter(A, "actionsFacets", {
      ...again,
      actor: { name: "octo", id: "43" },
    });
    expect(st().listFilters.actionsFacets.actor?.id).toBe("43");
  });

  it("compares only plain objects by key, anything else by reference", () => {
    const facets = { event: "push" };
    st().setListFilter(A, "actionsFacets", facets);
    const stored = st().listFilters;
    sets.mockClear();
    // A null-prototype object is plain: equal content keeps the stored reference.
    expectNoSet(() =>
      st().setListFilter(
        A,
        "actionsFacets",
        Object.assign(Object.create(null), { event: "push" }),
      ),
    );
    // Same own keys over another prototype is a different value.
    const other = Object.assign(Object.create({ inherited: true }), {
      event: "push",
    });
    st().setListFilter(A, "actionsFacets", other);
    expect(st().listFilters).not.toBe(stored);
    expect(st().listFilters.actionsFacets).toBe(other);
  });

  it("stores a list's items once each, in the order given", () => {
    st().setListFilter(A, "prLabels", ["b", "a", "b"]);
    expect(st().listFilters.prLabels).toEqual(["b", "a"]);
  });

  it("moves several keys in one set", () => {
    st().patchListFilters(A, { historySearch: "h", historySearchAll: true });
    expect(st().listFilters).toMatchObject({
      historySearch: "h",
      historySearchAll: true,
    });
    expect(sets).toHaveBeenCalledTimes(1);
  });

  it("never bumps the interaction epoch", () => {
    const epoch = st().interactionEpoch;
    st().setListFilter(A, "tagsSearch", "v1");
    st().patchListFilters(A, { issueSearch: "bug", issueLimit: 100 });
    st().toggleListFilterValue(A, "prAuthors", "a");
    st().flipListFilter(A, "prArchived");
    st().setPrListState(A, "merged");
    useUiStore.setState({ selectedPr: pr(1), pendingPrAlign: true });
    st().settlePrAlign(
      { repoPath: A, pr: pr(1) },
      { tab: "open", revealArchived: false },
    );
    st().setIssueListState(A, "closed");
    useUiStore.setState({ selectedIssue: issue(2), pendingIssueAlign: true });
    expect(
      st().settleIssueAlign({ repoPath: A, issue: issue(2) }, { tab: "open" }),
    ).toEqual({ acted: true, moved: true });
    expect(st().interactionEpoch).toBe(epoch);
  });
});

describe("toggleListFilterValue", () => {
  it("adds and removes from the live list", () => {
    st().toggleListFilterValue(A, "prAuthors", "a", true);
    st().toggleListFilterValue(A, "prAuthors", "b", true);
    expect(st().listFilters.prAuthors).toEqual(["a", "b"]);
    sets.mockClear();
    expectNoSet(() => st().toggleListFilterValue(A, "prAuthors", "a", true));
    st().toggleListFilterValue(A, "prAuthors", "a", false);
    expect(st().listFilters.prAuthors).toEqual(["b"]);
    sets.mockClear();
    expectNoSet(() => st().toggleListFilterValue(A, "prAuthors", "a", false));
  });

  it("with no direction flips the value's membership", () => {
    st().toggleListFilterValue(A, "todoMarkersOff", "HACK");
    expect(st().listFilters.todoMarkersOff).toEqual(["HACK"]);
    st().toggleListFilterValue(A, "todoMarkersOff", "HACK");
    st().toggleListFilterValue(A, "todoMarkersOff", "HACK");
    st().toggleListFilterValue(A, "todoMarkersOff", "HACK");
    expect(st().listFilters.todoMarkersOff).toEqual([]);
  });

  it("a toggle stamped for another repository changes nothing", () => {
    expectNoSet(() =>
      st().toggleListFilterValue(B, "issueLabels", "bug", true),
    );
  });
});

describe("flipListFilter", () => {
  it("negates the live value, so two flips in a row end where they started", () => {
    st().flipListFilter(A, "depsDirectOnly");
    expect(st().listFilters.depsDirectOnly).toBe(true);
    st().flipListFilter(A, "depsDirectOnly");
    expect(st().listFilters.depsDirectOnly).toBe(false);
  });

  it("a flip stamped for another repository changes nothing", () => {
    expectNoSet(() => st().flipListFilter(B, "projectsArchived"));
  });
});

describe("setPrListState", () => {
  it("a state-tab pick returns to the first page and retires the align, in one set", () => {
    useUiStore.setState({
      listFilters: { ...st().listFilters, prLimit: 300 },
      pendingPrAlign: true,
    });
    sets.mockClear();
    st().setPrListState(A, "merged");
    expect(st().listFilters.prState).toBe("merged");
    expect(st().listFilters.prLimit).toBe(PAGE_SIZE);
    expect(st().pendingPrAlign).toBe(false);
    expect(sets).toHaveBeenCalledTimes(1);
  });

  it("a pick stamped for another repository changes nothing", () => {
    useUiStore.setState({ pendingPrAlign: true });
    sets.mockClear();
    expectNoSet(() => st().setPrListState(B, "merged"));
  });

  it("takes only the panel's three tabs, never the legacy closed state", () => {
    // Never called: the pins are compile-time, so the store never holds "closed".
    const writesClosed = () => {
      // @ts-expect-error "closed" is no tab of the pull request list
      st().setPrListState(A, "closed");
      st().settlePrAlign(
        { repoPath: A, pr: pr(1) },
        // @ts-expect-error "closed" is no tab of the pull request list
        { tab: "closed", revealArchived: false },
      );
    };
    expect(writesClosed).toBeTypeOf("function");
    expect(["open", "merged", "unmerged"]).toContain(
      DEFAULT_LIST_FILTERS.prState,
    );
  });
});

describe("settlePrAlign", () => {
  const expectA = { repoPath: A, pr: pr(7) };
  function arm(over: Partial<ReturnType<typeof st>["listFilters"]> = {}) {
    useUiStore.setState({
      selectedPr: pr(7),
      pendingPrAlign: true,
      listFilters: { ...st().listFilters, prLimit: 300, ...over },
    });
    sets.mockClear();
  }

  it("moves the tab to the PR's state, back to the first page, and disarms", () => {
    arm();
    const result = st().settlePrAlign(expectA, {
      tab: "merged",
      revealArchived: true,
    });
    expect(result).toEqual({ acted: true, moved: true });
    expect(st().listFilters).toMatchObject({
      prState: "merged",
      prLimit: PAGE_SIZE,
      prArchived: true,
    });
    expect(st().pendingPrAlign).toBe(false);
    expect(sets).toHaveBeenCalledTimes(1);
  });

  it("keeps the depth when the tab already holds the PR, and never hides archived", () => {
    arm({ prArchived: true });
    const result = st().settlePrAlign(expectA, {
      tab: "open",
      revealArchived: false,
    });
    expect(result).toEqual({ acted: true, moved: false });
    expect(st().listFilters).toMatchObject({
      prState: "open",
      prLimit: 300,
      prArchived: true,
    });
    expect(st().pendingPrAlign).toBe(false);
  });

  it("a null outcome only disarms", () => {
    arm();
    const filters = st().listFilters;
    expect(st().settlePrAlign(expectA, null)).toEqual({
      acted: true,
      moved: false,
    });
    expect(st().pendingPrAlign).toBe(false);
    expect(st().listFilters).toBe(filters);
  });

  it("a settle for another PR leaves the live arm up", () => {
    arm();
    let result: unknown;
    expectNoSet(() => {
      result = st().settlePrAlign(
        { repoPath: A, pr: pr(8) },
        { tab: "merged", revealArchived: true },
      );
    });
    expect(result).toEqual({ acted: false, moved: false });
    expect(st().pendingPrAlign).toBe(true);
    expectNoSet(() =>
      st().settlePrAlign({ repoPath: A, pr: { kind: "local", id: "7" } }, null),
    );
  });

  it("a settle with the flag down changes nothing", () => {
    arm();
    useUiStore.setState({ pendingPrAlign: false });
    sets.mockClear();
    let result: unknown;
    expectNoSet(() => {
      result = st().settlePrAlign(expectA, {
        tab: "merged",
        revealArchived: true,
      });
    });
    expect(result).toEqual({ acted: false, moved: false });
  });

  it("a settle stamped for another repository changes nothing", () => {
    arm();
    let result: unknown;
    expectNoSet(() => {
      result = st().settlePrAlign(
        { repoPath: B, pr: pr(7) },
        { tab: "merged", revealArchived: true },
      );
    });
    expect(result).toEqual({ acted: false, moved: false });
    expect(st().pendingPrAlign).toBe(true);
  });
});
