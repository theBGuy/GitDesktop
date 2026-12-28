// The list filter popover's author and label rows: the highlight on open and
// after typing, what Enter picks, the group order and rows held while a query
// is typed, the query kept through the close animation, and the reset on a
// repository switch.
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationFilterPopover } from "@/features/conversations/ConversationFilterPopover";
import type { AxisCap } from "@/features/conversations/useRemoteListFilter";
import { useUiStore } from "@/lib/stores/ui";

const AUTHORS = ["alice", "bob"];
const LABELS = ["bug", "docs", "enhancement"];

type HarnessProps = {
  authors?: string[];
  labels?: string[];
  authorList?: string[];
  labelList?: string[];
  authorReason?: string | null;
  axisCap?: AxisCap;
  withStatic?: boolean;
  /** Rows per name on the page; a name left out counts 0, as in the panels. */
  counts?: Record<string, number>;
  onToggle?: (which: "author" | "label", value: string, on: boolean) => void;
};

function Harness({
  authors: initialAuthors = [],
  labels: initialLabels = [],
  authorList = AUTHORS,
  labelList = LABELS,
  authorReason,
  axisCap,
  withStatic = false,
  counts = {},
  onToggle,
}: HarnessProps) {
  const [authorFilter, setAuthorFilter] = useState(
    () => new Set(initialAuthors),
  );
  const [labelFilter, setLabelFilter] = useState(() => new Set(initialLabels));
  // The panels pass the loaded names plus every selected one, sorted
  // (useLocalRemoteFilter), so a picked free entry comes back as a row.
  return (
    <ConversationFilterPopover
      authors={[...new Set([...authorList, ...authorFilter])].sort()}
      labels={[...new Set([...labelList, ...labelFilter])].sort()}
      authorFilter={authorFilter}
      labelFilter={labelFilter}
      authorReason={authorReason}
      axisCap={axisCap}
      mine={
        withStatic
          ? {
              label: "Mine",
              rows: [
                {
                  key: "assigned",
                  label: "Assigned to me",
                  checked: false,
                  onToggle: vi.fn(),
                },
              ],
            }
          : undefined
      }
      review={
        withStatic
          ? {
              label: "My review",
              rows: [
                {
                  key: "requested",
                  label: "Review requested",
                  checked: false,
                  onToggle: vi.fn(),
                },
              ],
            }
          : undefined
      }
      toggle={(which, value, on) => {
        onToggle?.(which, value, on);
        const set = which === "author" ? setAuthorFilter : setLabelFilter;
        set((prev) => {
          const next = new Set(prev);
          if (on) next.add(value);
          else next.delete(value);
          return next;
        });
      }}
      activeFilterCount={authorFilter.size + labelFilter.size}
      authorCount={(name) => counts[name] ?? 0}
      labelCount={(name) => counts[name] ?? 0}
    />
  );
}

/** Holds every exit animation until `finish`, so a closed popup stays mounted
 *  the way it does while a real exit animation plays. */
let releaseExit: (() => void) | null = null;
function holdExitAnimations() {
  let release!: () => void;
  const finished = new Promise<void>((r) => {
    release = r;
  });
  const spy = vi
    .spyOn(Element.prototype, "getAnimations")
    .mockReturnValue([{ finished } as unknown as Animation]);
  releaseExit = () => {
    spy.mockRestore();
    release();
  };
  return {
    finish: async () => {
      await act(async () => {
        releaseExit?.();
        releaseExit = null;
        await finished;
      });
    },
  };
}

/** Holds every animation frame asked for until `release`. Lets the frames
 *  already asked for run first, since one of them would also run what Base UI
 *  adds to its shared queue. */
let releaseFrames: (() => void) | null = null;
async function holdFrames() {
  await act(
    () =>
      new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
  const held = new Map<number, FrameRequestCallback>();
  let lastId = 0;
  const request = vi
    .spyOn(globalThis, "requestAnimationFrame")
    .mockImplementation((callback) => {
      lastId -= 1;
      held.set(lastId, callback);
      return lastId;
    });
  const realCancel = globalThis.cancelAnimationFrame;
  const cancel = vi
    .spyOn(globalThis, "cancelAnimationFrame")
    .mockImplementation((id) => {
      if (!held.delete(id)) realCancel(id);
    });
  releaseFrames = () => {
    request.mockRestore();
    cancel.mockRestore();
    for (const callback of held.values()) callback(performance.now());
  };
  return {
    release: () =>
      act(async () => {
        releaseFrames?.();
        releaseFrames = null;
      }),
  };
}

afterEach(() => {
  releaseExit?.();
  releaseExit = null;
  releaseFrames?.();
  releaseFrames = null;
});

type How = "Enter" | "ArrowDown" | "pointer";
const HOWS: How[] = ["Enter", "ArrowDown", "pointer"];

function setup(initial: HarnessProps = {}) {
  const user = userEvent.setup();
  const view = render(<Harness {...initial} />);
  return {
    user,
    rerender: (next: HarnessProps) =>
      view.rerender(<Harness {...initial} {...next} />),
  };
}

const trigger = () => screen.getByRole("combobox", { name: /^Filters/ });

/** Opens the popover from its trigger with a key, or by pointer. */
async function openBy(user: ReturnType<typeof userEvent.setup>, how: How) {
  if (how === "pointer") {
    await user.click(trigger());
  } else {
    trigger().focus();
    await user.keyboard(`{${how}}`);
  }
  await waitFor(() =>
    expect(screen.getAllByRole("option")).not.toHaveLength(0),
  );
}

/** Row names in rendered order, each row's count left off. */
const rowNames = () =>
  screen
    .getAllByRole("option")
    .map((o) => o.querySelector("span.truncate")?.textContent ?? "");

const highlighted = () => {
  const row = document.querySelector('[role="option"][data-highlighted]');
  return row === null
    ? null
    : rowNames()[screen.getAllByRole("option").indexOf(row as HTMLElement)];
};

async function close(user: ReturnType<typeof userEvent.setup>) {
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryAllByRole("option")).toHaveLength(0));
}

describe("filter popover, highlight on open", () => {
  it.each(HOWS)("%s with nothing selected highlights no row", async (how) => {
    const { user } = setup();
    await openBy(user, how);
    expect(highlighted()).toBeNull();
  });

  it.each(HOWS)(
    "%s with a label selected highlights only that row",
    async (how) => {
      const { user } = setup({ labels: ["enhancement"] });
      await openBy(user, how);
      expect(rowNames()).toEqual([
        "alice",
        "bob",
        "enhancement",
        "bug",
        "docs",
      ]);
      const row = highlighted();
      if (how !== "pointer")
        expect(row, "a keyboard open highlights a row").not.toBeNull();
      if (row !== null)
        expect(row, "the highlighted row is the first selected one").toBe(
          "enhancement",
        );
    },
  );

  it.each(HOWS)(
    "%s with an author and a label selected highlights the first selected row",
    async (how) => {
      const { user } = setup({ authors: ["bob"], labels: ["docs"] });
      await openBy(user, how);
      expect(rowNames()).toEqual([
        "bob",
        "alice",
        "docs",
        "bug",
        "enhancement",
      ]);
      const row = highlighted();
      if (how !== "pointer")
        expect(row, "a keyboard open highlights a row").not.toBeNull();
      if (row !== null)
        expect(row, "the highlighted row is the first selected one").toBe(
          "bob",
        );
    },
  );

  it("a reopen after toggling highlights the first selected row of the new order", async () => {
    const { user } = setup({ labels: ["enhancement"] });
    await openBy(user, "pointer");
    await user.click(screen.getByRole("option", { name: /^bug/ }));
    await user.click(screen.getByRole("option", { name: /^enhancement/ }));
    await close(user);
    await openBy(user, "Enter");
    expect(rowNames()).toEqual(["alice", "bob", "bug", "docs", "enhancement"]);
    expect(highlighted(), "the highlighted row is the first selected one").toBe(
      "bug",
    );
  });

  it("a reopen during the exit animation keeps the order and highlights the row still selected", async () => {
    const { user } = setup({ labels: ["enhancement"] });
    await openBy(user, "pointer");
    await user.click(screen.getByRole("option", { name: /^bug/ }));
    await user.click(screen.getByRole("option", { name: /^enhancement/ }));
    const exit = holdExitAnimations();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(trigger()).toHaveAttribute("aria-expanded", "false"),
    );
    expect(
      screen.queryAllByRole("option"),
      "the closing popup is mounted",
    ).not.toHaveLength(0);
    trigger().focus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(trigger()).toHaveAttribute("aria-expanded", "true"),
    );
    // A reopen starts from the first selected row, not the last pressed one
    // ("enhancement", turned off above): the row a reopen after a full close
    // highlights too, as the test before this one shows.
    await waitFor(() =>
      expect(highlighted(), "the highlight is on the row still selected").toBe(
        "bug",
      ),
    );
    expect(rowNames()).toEqual(["alice", "bob", "enhancement", "bug", "docs"]);
    await exit.finish();
  });

  it("a toggle while open moves no row", async () => {
    const { user } = setup({ labels: ["enhancement"] });
    await openBy(user, "pointer");
    const before = rowNames();
    await user.click(screen.getByRole("option", { name: /^docs/ }));
    await user.click(screen.getByRole("option", { name: /^enhancement/ }));
    expect(rowNames()).toEqual(before);
  });
});

const searchInput = () =>
  screen.getByPlaceholderText<HTMLInputElement>(/^Filter authors/);

/** The listbox's groups in rendered order: each group's accessible name and
 *  its rows, read through the group's own label wiring. */
const shownGroups = () =>
  within(screen.getByRole("listbox"))
    .getAllByRole("group")
    .map((group) => {
      const labelId = group.getAttribute("aria-labelledby") ?? "";
      return [
        document.getElementById(labelId)?.textContent ?? "",
        within(group)
          .getAllByRole("option")
          .map((o) => o.querySelector("span.truncate")?.textContent ?? ""),
      ];
    });

/** Opens by pointer and types the query into the search field. */
async function openAndType(
  user: ReturnType<typeof userEvent.setup>,
  query: string,
) {
  await openBy(user, "pointer");
  // The popup moves focus into its search field a frame after the rows show.
  await waitFor(() => expect(searchInput()).toHaveFocus());
  await user.keyboard(query);
  await waitFor(() => expect(searchInput()).toHaveValue(query));
}

/** The search field points assistive tech at the highlighted row. */
function expectActiveDescendantOnHighlight() {
  const row = document.querySelector('[role="option"][data-highlighted]');
  expect(row, "a row is highlighted").not.toBeNull();
  expect(searchInput()).toHaveAttribute("aria-activedescendant", row?.id ?? "");
}

const expectStillOpen = () =>
  expect(trigger(), "the popover is still open").toHaveAttribute(
    "aria-expanded",
    "true",
  );

type MatchCase = {
  name: string;
  query: string;
  groups: [string, string[]][];
  first: string;
  toggled: ["author" | "label", string];
  /** The rows after the pick, when a picked free entry comes back as a row
   *  of the name itself. */
  afterPick?: [string, string[]][];
};

const MATCH_CASES: MatchCase[] = [
  {
    name: "a label matches and no author does",
    query: "doc",
    groups: [
      ["Label", ["docs", 'Filter by label "doc"']],
      ["Author", ['Filter by author "doc"']],
    ],
    first: "docs",
    toggled: ["label", "docs"],
  },
  {
    name: "an author matches and no label does",
    query: "ali",
    groups: [
      ["Author", ["alice", 'Filter by author "ali"']],
      ["Label", ['Filter by label "ali"']],
    ],
    first: "alice",
    toggled: ["author", "alice"],
  },
  {
    name: "both an author and a label match",
    query: "b",
    groups: [
      ["Author", ["bob", 'Filter by author "b"']],
      ["Label", ["bug", 'Filter by label "b"']],
    ],
    first: "bob",
    toggled: ["author", "bob"],
  },
  {
    name: "nothing existing matches",
    query: "zz",
    groups: [
      ["Author", ['Filter by author "zz"']],
      ["Label", ['Filter by label "zz"']],
    ],
    first: 'Filter by author "zz"',
    toggled: ["author", "zz"],
    afterPick: [
      ["Author", ["zz"]],
      ["Label", ['Filter by label "zz"']],
    ],
  },
  {
    name: "a label name is typed in full",
    query: "docs",
    groups: [
      ["Label", ["docs"]],
      ["Author", ['Filter by author "docs"']],
    ],
    first: "docs",
    toggled: ["label", "docs"],
  },
];

describe("filter popover, Enter after typing", () => {
  it.each(MATCH_CASES)(
    "when $name, the group with a match leads and Enter toggles its first row",
    async ({ query, groups, first, toggled, afterPick }) => {
      const onToggle = vi.fn();
      const { user } = setup({ onToggle });
      await openAndType(user, query);
      expect(shownGroups()).toEqual(groups);
      await waitFor(() => expect(highlighted()).toBe(first));
      expectActiveDescendantOnHighlight();
      await user.keyboard("{Enter}");
      expect(onToggle).toHaveBeenCalledTimes(1);
      expect(onToggle).toHaveBeenCalledWith(...toggled, true);
      expectStillOpen();
      expect(searchInput(), "the query stays").toHaveValue(query);
      expect(shownGroups(), "the pick moves no group").toEqual(
        afterPick ?? groups,
      );
      expect(highlighted(), "the picked row keeps the highlight").toBe(
        toggled[1],
      );
    },
  );

  it("with the static sections shown, the typed query still picks the matching label", async () => {
    const onToggle = vi.fn();
    const { user } = setup({ onToggle, withStatic: true });
    expect(screen.queryByRole("group", { name: "Mine" })).toBeNull();
    await openAndType(user, "doc");
    expect(screen.getByRole("group", { name: "Mine" })).toBeVisible();
    expect(shownGroups()).toEqual(MATCH_CASES[0]?.groups);
    await user.keyboard("{Enter}");
    expect(onToggle).toHaveBeenCalledWith("label", "docs", true);
    expectStillOpen();
  });

  it("an empty query keeps Author above Label, and clearing the query restores it", async () => {
    const { user } = setup();
    await openBy(user, "pointer");
    const defaultRows: [string, string[]][] = [
      ["Author", ["alice", "bob"]],
      ["Label", ["bug", "docs", "enhancement"]],
    ];
    expect(shownGroups()).toEqual(defaultRows);
    await waitFor(() => expect(searchInput()).toHaveFocus());
    await user.keyboard("doc");
    await waitFor(() => expect(shownGroups()[0]?.[0]).toBe("Label"));
    await user.keyboard("{Backspace}{Backspace}{Backspace}");
    await waitFor(() => expect(searchInput()).toHaveValue(""));
    expect(shownGroups()).toEqual(defaultRows);
  });

  it("with an empty query and no highlighted row, Enter closes the popover", async () => {
    const onToggle = vi.fn();
    const { user } = setup({ onToggle });
    await openBy(user, "pointer");
    await waitFor(() => expect(searchInput()).toHaveFocus());
    expect(highlighted()).toBeNull();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(trigger()).toHaveAttribute("aria-expanded", "false"),
    );
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("a pick by pointer keeps the query and the picked row highlighted", async () => {
    const { user } = setup();
    await openAndType(user, "o");
    expect(shownGroups()).toEqual([
      ["Author", ["bob", 'Filter by author "o"']],
      ["Label", ["docs", 'Filter by label "o"']],
    ]);
    await user.click(screen.getByRole("option", { name: /^docs/ }));
    expect(searchInput(), "the query stays").toHaveValue("o");
    await waitFor(() =>
      expect(highlighted(), "the picked row keeps the highlight").toBe("docs"),
    );
    expectActiveDescendantOnHighlight();
  });

  it("a selected name that does not match the query is no match", async () => {
    const { user } = setup({ authors: ["bob"] });
    await openAndType(user, "doc");
    expect(shownGroups()).toEqual([
      ["Label", ["docs", 'Filter by label "doc"']],
      ["Author", ['Filter by author "doc"']],
    ]);
  });

  it("a selected name that matches the query counts as a match", async () => {
    const { user } = setup({ authors: ["docbot"] });
    await openAndType(user, "doc");
    expect(shownGroups()).toEqual([
      ["Author", ["docbot", 'Filter by author "doc"']],
      ["Label", ["docs", 'Filter by label "doc"']],
    ]);
  });

  it("picks move no group and a refetch adds no row while the query is unchanged", async () => {
    const { user, rerender } = setup({ authors: ["bob"] });
    await openAndType(user, "doc");
    const labelFirst = [
      ["Label", ["docs", 'Filter by label "doc"']],
      ["Author", ['Filter by author "doc"']],
    ];
    expect(shownGroups()).toEqual(labelFirst);
    await user.keyboard("{Enter}");
    await user.click(screen.getByRole("option", { name: /^Filter by author/ }));
    expect(shownGroups(), "picks move no group").toEqual([
      ["Label", ["docs", 'Filter by label "doc"']],
      ["Author", ["doc"]],
    ]);
    rerender({ authorList: [...AUTHORS, "docbot"] });
    expect(shownGroups(), "a refetch with a new matching author").toEqual([
      ["Label", ["docs", 'Filter by label "doc"']],
      ["Author", ["doc"]],
    ]);
    expectStillOpen();
  });

  it("after the pointer leaves the rows with a query typed, Enter keeps the popover open", async () => {
    const onToggle = vi.fn();
    const { user } = setup({ onToggle });
    await openAndType(user, "doc");
    const row = screen.getByRole("option", { name: /^Filter by label/ });
    await user.hover(row);
    await waitFor(() => expect(highlighted()).toBe('Filter by label "doc"'));
    await user.unhover(row);
    await waitFor(() =>
      expect(highlighted(), "leaving the rows clears the highlight").toBeNull(),
    );
    await user.keyboard("{Enter}");
    expectStillOpen();
    expect(onToggle, "nothing is toggled").not.toHaveBeenCalled();
    expect(searchInput(), "the query stays").toHaveValue("doc");
  });
});

type FreePick = {
  name: string;
  query: string;
  downs: number;
  picked: ["author" | "label", string];
  before: [string, string[]][];
  after: [string, string[]][];
};

const FREE_PICKS: FreePick[] = [
  {
    name: 'the label "zz" when nothing matches',
    query: "zz",
    downs: 1,
    picked: ["label", "zz"],
    before: [
      ["Author", ['Filter by author "zz"']],
      ["Label", ['Filter by label "zz"']],
    ],
    after: [
      ["Author", ['Filter by author "zz"']],
      ["Label", ["zz"]],
    ],
  },
  {
    name: 'the author "zz" when nothing matches',
    query: "zz",
    downs: 0,
    picked: ["author", "zz"],
    before: [
      ["Author", ['Filter by author "zz"']],
      ["Label", ['Filter by label "zz"']],
    ],
    after: [
      ["Author", ["zz"]],
      ["Label", ['Filter by label "zz"']],
    ],
  },
  {
    name: 'the author "doc" below a matching label',
    query: "doc",
    downs: 2,
    picked: ["author", "doc"],
    before: [
      ["Label", ["docs", 'Filter by label "doc"']],
      ["Author", ['Filter by author "doc"']],
    ],
    after: [
      ["Label", ["docs", 'Filter by label "doc"']],
      ["Author", ["doc"]],
    ],
  },
  {
    name: 'the author "ali", which sorts before the loaded "alice"',
    query: "ali",
    downs: 1,
    picked: ["author", "ali"],
    before: [
      ["Author", ["alice", 'Filter by author "ali"']],
      ["Label", ['Filter by label "ali"']],
    ],
    after: [
      ["Author", ["alice", "ali"]],
      ["Label", ['Filter by label "ali"']],
    ],
  },
  {
    name: 'the label "doc", which sorts before the loaded "docs"',
    query: "doc",
    downs: 1,
    picked: ["label", "doc"],
    before: [
      ["Label", ["docs", 'Filter by label "doc"']],
      ["Author", ['Filter by author "doc"']],
    ],
    after: [
      ["Label", ["docs", "doc"]],
      ["Author", ['Filter by author "doc"']],
    ],
  },
  {
    name: 'the label "do", which sorts before the loaded "docs"',
    query: "do",
    downs: 1,
    picked: ["label", "do"],
    before: [
      ["Label", ["docs", 'Filter by label "do"']],
      ["Author", ['Filter by author "do"']],
    ],
    after: [
      ["Label", ["docs", "do"]],
      ["Author", ['Filter by author "do"']],
    ],
  },
];

/** The highlighted row's own element, for its checked state. */
const highlightedRow = () =>
  document.querySelector('[role="option"][data-highlighted]');

/** Opens, types `ali` and picks its free author row. */
async function pickFreeAli(user: ReturnType<typeof userEvent.setup>) {
  await openAndType(user, "ali");
  await user.keyboard("{ArrowDown}");
  await waitFor(() => expect(highlighted()).toBe('Filter by author "ali"'));
  await user.keyboard("{Enter}");
  expect(shownGroups()[0]).toEqual(["Author", ["alice", "ali"]]);
}

describe("filter popover, group order while a query is typed", () => {
  it.each(FREE_PICKS)(
    "picking $name moves no group, keeps the highlight on its row, and a second Enter undoes it",
    async ({ query, downs, picked, before, after }) => {
      const onToggle = vi.fn();
      const { user } = setup({ onToggle });
      await openAndType(user, query);
      expect(shownGroups()).toEqual(before);
      for (let i = 0; i < downs; i++) await user.keyboard("{ArrowDown}");
      const freeRow = `Filter by ${picked[0]} "${picked[1]}"`;
      await waitFor(() => expect(highlighted()).toBe(freeRow));
      await user.keyboard("{Enter}");
      expect(onToggle).toHaveBeenLastCalledWith(...picked, true);
      expect(shownGroups(), "the pick moves no group").toEqual(after);
      expect(highlighted(), "the picked name's row keeps the highlight").toBe(
        picked[1],
      );
      expect(highlightedRow(), "the picked name shows checked").toHaveAttribute(
        "aria-selected",
        "true",
      );
      await user.keyboard("{Enter}");
      expect(onToggle).toHaveBeenLastCalledWith(...picked, false);
      expect(shownGroups(), "the undo moves no group").toEqual(before);
      expect(highlighted()).toBe(freeRow);
      expect(highlightedRow()).toHaveAttribute("aria-selected", "false");
      expectStillOpen();
    },
  );

  it("after a free-entry pick, the next keystroke restores the sorted order", async () => {
    const { user } = setup();
    await pickFreeAli(user);
    await user.keyboard("{Backspace}");
    await waitFor(() => expect(searchInput()).toHaveValue("al"));
    expect(shownGroups()[0]).toEqual([
      "Author",
      ["ali", "alice", 'Filter by author "al"'],
    ]);
  });

  it("after a free-entry pick, a close and reopen shows the sorted order", async () => {
    const { user } = setup();
    await pickFreeAli(user);
    await close(user);
    await openAndType(user, "ali");
    expect(shownGroups()[0]).toEqual(["Author", ["ali", "alice"]]);
  });

  it("a refetch during a free-entry hold shows no new name until the query changes", async () => {
    const { user, rerender } = setup();
    await pickFreeAli(user);
    expect(highlighted()).toBe("ali");
    rerender({ authorList: [...AUTHORS, "alicia"] });
    expect(shownGroups()[0], "the refetched name waits").toEqual([
      "Author",
      ["alice", "ali"],
    ]);
    expect(highlighted(), "the highlight stays on the picked name").toBe("ali");
    await user.keyboard("c");
    await waitFor(() => expect(searchInput()).toHaveValue("alic"));
    await user.keyboard("{Backspace}");
    await waitFor(() => expect(searchInput()).toHaveValue("ali"));
    expect(
      shownGroups()[0],
      "returning to the query records the list afresh",
    ).toEqual(["Author", ["ali", "alice", "alicia"]]);
  });

  it("a case variant of a picked free entry arriving in a refetch leaves the slot on the picked name", async () => {
    const { user, rerender } = setup();
    await pickFreeAli(user);
    rerender({ authorList: [...AUTHORS, "Ali"] });
    expect(shownGroups()[0]).toEqual(["Author", ["alice", "ali"]]);
    expect(highlighted()).toBe("ali");
    expect(highlightedRow(), "the slot shows the checked pick").toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("a checked case variant in the slot keeps it over another case variant", async () => {
    const { user, rerender } = setup();
    await openAndType(user, "ali");
    rerender({ authorList: [...AUTHORS, "Ali"] });
    expect(shownGroups()[0], "the slot shows the arriving variant").toEqual([
      "Author",
      ["alice", "Ali"],
    ]);
    await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(highlighted()).toBe("Ali"));
    await user.keyboard("{Enter}");
    expect(highlightedRow(), "the variant is checked").toHaveAttribute(
      "aria-selected",
      "true",
    );
    rerender({ authorList: [...AUTHORS, "Ali", "ALI"] });
    expect(shownGroups()[0]).toEqual(["Author", ["alice", "Ali"]]);
    expect(highlighted()).toBe("Ali");
    expect(highlightedRow(), "the slot shows the checked pick").toHaveAttribute(
      "aria-selected",
      "true",
    );
    rerender({ authorList: [...AUTHORS, "Ali", "ALI", "ali"] });
    expect(
      shownGroups()[0],
      "the exact typed spelling arriving unchecked leaves the slot on the checked one",
    ).toEqual(["Author", ["alice", "Ali"]]);
    expect(highlighted()).toBe("Ali");
    expect(highlightedRow()).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Enter}");
    expect(
      shownGroups()[0],
      "Enter unchecked Ali; the slot then shows the exact spelling",
    ).toEqual(["Author", ["alice", "ali"]]);
    expect(highlightedRow(), "no second spelling was checked").toHaveAttribute(
      "aria-selected",
      "false",
    );
  });

  it("a refetch that adds a name shows it after a close and reopen", async () => {
    const { user, rerender } = setup();
    await openAndType(user, "ali");
    rerender({ authorList: [...AUTHORS, "alicia"] });
    expect(shownGroups()[0]).toEqual([
      "Author",
      ["alice", 'Filter by author "ali"'],
    ]);
    await close(user);
    await openAndType(user, "ali");
    expect(shownGroups()[0]).toEqual([
      "Author",
      ["alice", "alicia", 'Filter by author "ali"'],
    ]);
  });

  it("unticking the only matching name of a group keeps its row in place", async () => {
    const onToggle = vi.fn();
    const { user } = setup({ onToggle, authors: ["docbot"] });
    await openAndType(user, "doc");
    const rows = [
      ["Author", ["docbot", 'Filter by author "doc"']],
      ["Label", ["docs", 'Filter by label "doc"']],
    ];
    expect(shownGroups()).toEqual(rows);
    await waitFor(() => expect(highlighted()).toBe("docbot"));
    await user.keyboard("{Enter}");
    expect(onToggle).toHaveBeenCalledWith("author", "docbot", false);
    expect(shownGroups()).toEqual(rows);
    expect(highlighted()).toBe("docbot");
    expect(highlightedRow()).toHaveAttribute("aria-selected", "false");
  });

  it("a refetch that adds a matching author adds no row; the next keystroke shows it", async () => {
    const { user, rerender } = setup();
    await openAndType(user, "d");
    const labelFirst = [
      ["Label", ["docs", 'Filter by label "d"']],
      ["Author", ['Filter by author "d"']],
    ];
    expect(shownGroups()).toEqual(labelFirst);
    rerender({ authorList: [...AUTHORS, "dora"] });
    expect(shownGroups(), "the refetch adds no row").toEqual(labelFirst);
    await user.keyboard(" ");
    await waitFor(() => expect(searchInput()).toHaveValue("d "));
    expect(
      shownGroups(),
      "a trailing space leaves the trimmed query unchanged",
    ).toEqual(labelFirst);
    await user.keyboard("{Backspace}o");
    await waitFor(() => expect(searchInput()).toHaveValue("do"));
    expect(shownGroups()).toEqual([
      ["Author", ["dora", 'Filter by author "do"']],
      ["Label", ["docs", 'Filter by label "do"']],
    ]);
  });

  it.each([false, true])(
    "a close and reopen starts from the default order (reopened during the exit animation: %s)",
    async (duringExit) => {
      const { user, rerender } = setup();
      await openAndType(user, "d");
      rerender({ authorList: [...AUTHORS, "dora"] });
      expect(shownGroups()[0]?.[0], "the refetch moved no group").toBe("Label");
      const exit = duringExit ? holdExitAnimations() : null;
      await user.keyboard("{Escape}");
      await waitFor(() =>
        expect(trigger()).toHaveAttribute("aria-expanded", "false"),
      );
      if (exit) {
        expect(
          screen.queryAllByRole("option"),
          "the closing popup is mounted",
        ).not.toHaveLength(0);
        await user.click(trigger());
        await waitFor(() =>
          expect(trigger()).toHaveAttribute("aria-expanded", "true"),
        );
        await waitFor(() => expect(searchInput()).toHaveFocus());
        await user.keyboard("d");
        await waitFor(() => expect(searchInput()).toHaveValue("d"));
      } else {
        await waitFor(() =>
          expect(screen.queryAllByRole("option")).toHaveLength(0),
        );
        await openAndType(user, "d");
      }
      expect(shownGroups()).toEqual([
        ["Author", ["dora", 'Filter by author "d"']],
        ["Label", ["docs", 'Filter by label "d"']],
      ]);
      await exit?.finish();
    },
  );
});

describe("filter popover, rows held while a query is typed", () => {
  it("a picked free entry unticked after retyping its query keeps its row, and Enter ticks it again", async () => {
    const onToggle = vi.fn();
    const { user } = setup({ onToggle });
    await openAndType(user, "enh");
    await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(highlighted()).toBe('Filter by label "enh"'));
    await user.keyboard("{Enter}");
    expect(onToggle).toHaveBeenLastCalledWith("label", "enh", true);
    await user.keyboard("a");
    await waitFor(() => expect(searchInput()).toHaveValue("enha"));
    await user.keyboard("{Backspace}");
    await waitFor(() => expect(searchInput()).toHaveValue("enh"));
    const rows = [
      ["Label", ["enh", "enhancement"]],
      ["Author", ['Filter by author "enh"']],
    ];
    expect(shownGroups()).toEqual(rows);
    await waitFor(() => expect(highlighted()).toBe("enh"));
    await user.keyboard("{Enter}");
    expect(onToggle).toHaveBeenLastCalledWith("label", "enh", false);
    expect(shownGroups(), "the unticked name keeps its row").toEqual(rows);
    expect(highlighted(), "the highlight stays on it").toBe("enh");
    expect(highlightedRow()).toHaveAttribute("aria-selected", "false");
    await user.keyboard("{Enter}");
    expect(onToggle).toHaveBeenLastCalledWith("label", "enh", true);
    expect(shownGroups()).toEqual(rows);
    expect(highlightedRow()).toHaveAttribute("aria-selected", "true");
    expectStillOpen();
  });

  it("a refetch that removes a listed name keeps its row, unchecked, and picking it toggles that name", async () => {
    const onToggle = vi.fn();
    const { user, rerender } = setup({ onToggle });
    await openAndType(user, "b");
    const rows = [
      ["Author", ["bob", 'Filter by author "b"']],
      ["Label", ["bug", 'Filter by label "b"']],
    ];
    expect(shownGroups()).toEqual(rows);
    rerender({ authorList: ["alice"] });
    expect(shownGroups(), "the departed name keeps its row").toEqual(rows);
    const bob = screen.getByRole("option", { name: /^bob/ });
    expect(bob).toHaveAttribute("aria-selected", "false");
    await user.click(bob);
    expect(onToggle).toHaveBeenLastCalledWith("author", "bob", true);
    expect(shownGroups()).toEqual(rows);
  });

  it("counts and a held axis stay live on held rows, a departed name included", async () => {
    const reason = "This forge can't filter by author.";
    const { user, rerender } = setup({ counts: { bob: 2 } });
    await openAndType(user, "b");
    const count = (name: RegExp) =>
      screen.getByRole("option", { name }).querySelector("span:last-child")
        ?.textContent;
    expect(count(/^bob/)).toBe("(2)");
    rerender({ counts: { bob: 3 } });
    expect(count(/^bob/), "a row's count follows the props").toBe("(3)");
    rerender({ counts: {}, authorList: ["alice"], authorReason: reason });
    const bob = screen.getByRole("option", { name: /^bob/ });
    expect(count(/^bob/), "a departed name counts no rows").toBe("(0)");
    expect(bob, "a held axis holds the departed row").toHaveAttribute(
      "aria-disabled",
      "true",
    );
    const describedBy = bob.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(describedBy)).toHaveTextContent(reason);
  });

  it("an unticked selected-first row keeps its place while held, and a new query keeps the open-time order", async () => {
    const { user } = setup({
      labels: ["dot"],
      labelList: ["bug", "docs", "dot"],
    });
    await openAndType(user, "do");
    const labelRows = ["Label", ["dot", "docs", 'Filter by label "do"']];
    expect(shownGroups()[0]).toEqual(labelRows);
    await waitFor(() => expect(highlighted()).toBe("dot"));
    await user.keyboard("{Enter}");
    expect(shownGroups()[0]).toEqual(labelRows);
    await user.keyboard("{Backspace}");
    await waitFor(() => expect(searchInput()).toHaveValue("d"));
    expect(shownGroups()[0]).toEqual([
      "Label",
      ["dot", "docs", 'Filter by label "d"'],
    ]);
  });
});

describe("filter popover, closing with a query typed", () => {
  const defaultRows = [
    ["Author", ["alice", "bob"]],
    ["Label", ["bug", "docs", "enhancement"]],
  ];
  const typed = [
    ["Label", ["enhancement", 'Filter by label "enh"']],
    ["Author", ['Filter by author "enh"']],
  ];

  it.each([
    [
      "Escape",
      (u: ReturnType<typeof userEvent.setup>) => u.keyboard("{Escape}"),
    ],
    [
      "an outside press",
      (u: ReturnType<typeof userEvent.setup>) => u.click(document.body),
    ],
    [
      "the trigger",
      (u: ReturnType<typeof userEvent.setup>) => u.click(trigger()),
    ],
  ])(
    "closing by %s keeps the query and rows until the popup unmounts",
    async (_how, closeBy) => {
      const { user } = setup();
      await openAndType(user, "enh");
      expect(shownGroups()).toEqual(typed);
      const exit = holdExitAnimations();
      await closeBy(user);
      await waitFor(() =>
        expect(trigger()).toHaveAttribute("aria-expanded", "false"),
      );
      expect(searchInput(), "the closing popup keeps the query").toHaveValue(
        "enh",
      );
      expect(shownGroups(), "the closing popup keeps its rows").toEqual(typed);
      await exit.finish();
      await waitFor(() =>
        expect(screen.queryAllByRole("option")).toHaveLength(0),
      );
      await openBy(user, "pointer");
      expect(searchInput()).toHaveValue("");
      expect(shownGroups()).toEqual(defaultRows);
    },
  );

  it("a reopen during the exit animation shows an empty query and the default order", async () => {
    const { user } = setup();
    await openAndType(user, "enh");
    const exit = holdExitAnimations();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(trigger()).toHaveAttribute("aria-expanded", "false"),
    );
    expect(searchInput()).toHaveValue("enh");
    await user.click(trigger());
    await waitFor(() =>
      expect(trigger()).toHaveAttribute("aria-expanded", "true"),
    );
    expect(searchInput()).toHaveValue("");
    expect(shownGroups()).toEqual(defaultRows);
    await exit.finish();
    expect(searchInput()).toHaveValue("");
    expect(shownGroups()).toEqual(defaultRows);
  });

  it("a key typed during the exit animation reopens with the query plus that key", async () => {
    const { user } = setup();
    await openAndType(user, "enh");
    const exit = holdExitAnimations();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(trigger()).toHaveAttribute("aria-expanded", "false"),
    );
    expect(searchInput(), "the fading search keeps focus").toHaveFocus();
    await user.keyboard("a");
    expectStillOpen();
    expect(searchInput(), "the typed key is kept").toHaveValue("enha");
    expect(shownGroups(), "the rows are recorded for the new query").toEqual([
      ["Label", ["enhancement", 'Filter by label "enha"']],
      ["Author", ['Filter by author "enha"']],
    ]);
    await waitFor(() => expect(highlighted()).toBe("enhancement"));
    await exit.finish();
    expectStillOpen();
    expect(searchInput()).toHaveValue("enha");
  });

  it("an arrow key right after a key typed during the exit animation moves the highlight", async () => {
    const { user } = setup();
    await openAndType(user, "enh");
    const exit = holdExitAnimations();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(trigger()).toHaveAttribute("aria-expanded", "false"),
    );
    const frames = await holdFrames();
    await user.keyboard("a");
    expectStillOpen();
    expect(highlighted()).toBe("enhancement");
    await user.keyboard("{ArrowDown}");
    expect(highlighted()).toBe('Filter by label "enha"');
    await frames.release();
    expect(highlighted(), "the held frames leave it there").toBe(
      'Filter by label "enha"',
    );
    await exit.finish();
    expectStillOpen();
  });

  it("a key typed during the exit animation keeps the selected-first order of the open it interrupts", async () => {
    const { user } = setup({
      labels: ["docs"],
      labelList: ["bug", "dev", "docs"],
    });
    await openBy(user, "pointer");
    await waitFor(() => expect(searchInput()).toHaveFocus());
    const exit = holdExitAnimations();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(trigger()).toHaveAttribute("aria-expanded", "false"),
    );
    await user.keyboard("d");
    expectStillOpen();
    expect(searchInput()).toHaveValue("d");
    const labelRows = ["Label", ["docs", "dev", 'Filter by label "d"']];
    expect(shownGroups()[0]).toEqual(labelRows);
    await exit.finish();
    await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(highlighted()).toBe("dev"));
    await user.keyboard("{Enter}");
    await user.keyboard("{Backspace}d");
    await waitFor(() => expect(searchInput()).toHaveValue("d"));
    // Against the live selection `dev` would sort ahead of `docs`.
    expect(shownGroups()[0], "the snapshot still orders the rows").toEqual(
      labelRows,
    );
  });
});

describe("filter popover, repository switch while open", () => {
  it.each(["", "ali"])(
    "a switch with the query %j typed closes the popover, and a reopen shows the new repository's rows",
    async (query) => {
      const before = useUiStore.getState().repoPath;
      const { user, rerender } = setup();
      if (query) await openAndType(user, query);
      else await openBy(user, "pointer");
      try {
        act(() => {
          const visit = useUiStore.getState().repoVisit;
          useUiStore.setState({ repoPath: "C:/other", repoVisit: visit + 1 });
        });
        rerender({ authorList: ["carol"], labelList: ["wontfix"] });
        await waitFor(() =>
          expect(trigger()).toHaveAttribute("aria-expanded", "false"),
        );
        await waitFor(() =>
          expect(screen.queryAllByRole("option")).toHaveLength(0),
        );
        await openBy(user, "pointer");
        expect(searchInput()).toHaveValue("");
        expect(shownGroups()).toEqual([
          ["Author", ["carol"]],
          ["Label", ["wontfix"]],
        ]);
      } finally {
        act(() => useUiStore.setState({ repoPath: before }));
      }
    },
  );
});

describe("filter popover, typed query on a held axis", () => {
  const AUTHOR_REASON = "This forge can't filter by author.";

  it.each([
    { query: "doc", first: "docs", toggled: ["label", "docs"] as const },
    { query: "ali", first: "alice", toggled: null },
    { query: "b", first: "bob", toggled: null },
    { query: "zz", first: 'Filter by author "zz"', toggled: null },
  ])(
    "with authors held, $query highlights $first and Enter keeps the popover open",
    async ({ query, first, toggled }) => {
      const onToggle = vi.fn();
      const { user } = setup({ onToggle, authorReason: AUTHOR_REASON });
      await openAndType(user, query);
      await waitFor(() => expect(highlighted()).toBe(first));
      expectActiveDescendantOnHighlight();
      await user.keyboard("{Enter}");
      if (toggled) expect(onToggle).toHaveBeenCalledWith(...toggled, true);
      else
        expect(onToggle, "a held row toggles nothing").not.toHaveBeenCalled();
      expectStillOpen();
      expect(searchInput()).toHaveValue(query);
    },
  );

  it("with the label cap reached, Enter on the first matching label does nothing", async () => {
    const onToggle = vi.fn();
    const { user } = setup({
      onToggle,
      labels: ["bug"],
      axisCap: { max: 1, reason: "One label at a time here." },
    });
    await openAndType(user, "doc");
    await waitFor(() => expect(highlighted()).toBe("docs"));
    expect(screen.getByRole("option", { name: /^docs/ })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await user.keyboard("{Enter}");
    expect(onToggle).not.toHaveBeenCalled();
    expectStillOpen();
    expect(highlighted()).toBe("docs");
  });
});
