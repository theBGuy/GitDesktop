import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  BoardCardMenuItems,
  type BoardMenuActions,
  type BulkMenuState,
} from "@/features/projects/BoardCardMenu";
import { openRowLabels } from "@/features/projects/card-destination";
import {
  OPEN_IN_NEW_TAB,
  OPEN_IN_NEW_TAB_HELD,
} from "@/features/repo-tabs/strings";
import type { BoardItem } from "@/lib/git/types";

const ITEM: BoardItem = {
  itemId: "PVTI_1",
  isArchived: false,
  content: {
    kind: "issue",
    id: "I_1",
    number: 7,
    title: "Card one",
    state: "OPEN",
    stateReason: null,
    repoNameWithOwner: "o/r",
    assignees: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    viewerCanSetFields: false,
  },
  fieldValues: [],
  addedAt: "2026-01-01T00:00:00Z",
};

const NOOP_PLANS = {
  up: { kind: "noop" },
  down: { kind: "noop" },
  top: { kind: "noop" },
  bottom: { kind: "noop" },
} as const;

function bulkState(): BulkMenuState {
  const row = { label: "Row", reason: undefined };
  return {
    move: row,
    fields: { label: "Set fields on 2 cards", reason: undefined },
    archive: { label: "Archive 2 cards", reason: undefined },
    restore: { label: "Restore 2 cards", reason: undefined },
    remove: { label: "Remove 2 cards", reason: undefined },
    actions: {
      move: vi.fn(),
      fields: vi.fn(),
      archive: vi.fn(),
      restore: vi.fn(),
      remove: vi.fn(),
    },
  };
}

function actionSpies(): BoardMenuActions {
  return {
    open: vi.fn(),
    openOnWeb: vi.fn(),
    showDetails: vi.fn(),
    move: vi.fn(),
    reorder: vi.fn(),
    editDraft: vi.fn(),
    convert: vi.fn(),
    archive: vi.fn(),
    restore: vi.fn(),
    remove: vi.fn(),
  };
}

async function openMenu(
  openRows: { primary: string; secondary: string | null } | null,
  bulk: BulkMenuState | null = null,
) {
  const actions = actionSpies();
  const user = userEvent.setup();
  render(
    <ContextMenu>
      <ContextMenuTrigger>
        <div data-testid="card">card</div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <BoardCardMenuItems
          target={{ item: ITEM, valueColumnId: "c1" }}
          noun="card"
          bulk={bulk}
          columns={[]}
          openRows={openRows}
          heldReason={undefined}
          actionHeldReason={undefined}
          editHeldReason={undefined}
          reorderHeldReason={undefined}
          reorderPlans={NOOP_PLANS}
          canPeek
          actions={actions}
        />
      </ContextMenuContent>
    </ContextMenu>,
  );
  await user.pointer({
    keys: "[MouseRight]",
    target: screen.getByTestId("card"),
  });
  const menu = await openedMenu();
  return { user, menu, actions };
}

/** The open menu once it holds focus: Base UI focuses it a frame after it
 *  mounts, and a key sent before then misses the menu. */
async function openedMenu() {
  const menu = await screen.findByRole("menu");
  await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
  return menu;
}

function labels(menu: HTMLElement): string[] {
  return within(menu)
    .getAllByRole("menuitem")
    .map((el) => el.textContent ?? "");
}

/** The rows above the first separator, in DOM order. */
function rowsAboveSeparator(menu: HTMLElement): string[] {
  const out: string[] = [];
  for (const el of menu.querySelectorAll(
    '[role="menuitem"], [role="separator"]',
  )) {
    if (el.getAttribute("role") === "separator") break;
    out.push(el.textContent ?? "");
  }
  return out;
}

describe("the card menu's Open rows", () => {
  it("draws the primary row, then the web row, above the separator", async () => {
    const { menu } = await openMenu({
      primary: "Open in harbor",
      secondary: "Open on GitHub",
    });
    expect(rowsAboveSeparator(menu)).toEqual([
      "Open in harbor",
      "Open on GitHub",
    ]);
    expect(labels(menu).slice(0, 2)).toEqual([
      "Open in harbor",
      "Open on GitHub",
    ]);
  });

  it("draws one row when the primary row already opens the web page", async () => {
    const { menu } = await openMenu({
      primary: "Open on GitHub",
      secondary: null,
    });
    expect(rowsAboveSeparator(menu)).toEqual(["Open on GitHub"]);
    expect(labels(menu).filter((l) => l.startsWith("Open"))).toEqual([
      "Open on GitHub",
    ]);
  });

  it("draws no Open row for a draft or a redacted card", async () => {
    const { menu } = await openMenu(null);
    expect(labels(menu).some((l) => l.startsWith("Open"))).toBe(false);
  });

  it("runs the primary row's action alone", async () => {
    const { user, menu, actions } = await openMenu({
      primary: "Open",
      secondary: "Open on GitHub",
    });
    await user.click(within(menu).getByRole("menuitem", { name: "Open" }));
    expect(actions.open).toHaveBeenCalledTimes(1);
    expect(actions.openOnWeb).not.toHaveBeenCalled();
  });

  it("runs the web row's action alone", async () => {
    const { user, menu, actions } = await openMenu({
      primary: "Open in Upstream",
      secondary: "Open on GitHub",
    });
    await user.click(
      within(menu).getByRole("menuitem", { name: "Open on GitHub" }),
    );
    expect(actions.openOnWeb).toHaveBeenCalledTimes(1);
    expect(actions.open).not.toHaveBeenCalled();
  });

  it("reaches the two rows by arrow keys, in order", async () => {
    const { user, menu } = await openMenu({
      primary: "Open in Fork",
      secondary: "Open on GitHub",
    });
    const rows = within(menu).getAllByRole("menuitem");
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(rows[0]);
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(rows[1]);
    expect(rows[1].textContent).toBe("Open on GitHub");
  });

  it("keeps both rows on the bulk menu, acting on the target card", async () => {
    const { user, menu, actions } = await openMenu(
      { primary: "Open in harbor", secondary: "Open on GitHub" },
      bulkState(),
    );
    expect(rowsAboveSeparator(menu)).toEqual([
      "Open in harbor",
      "Open on GitHub",
    ]);
    await user.click(
      within(menu).getByRole("menuitem", { name: "Open on GitHub" }),
    );
    expect(actions.openOnWeb).toHaveBeenCalledTimes(1);
  });
});

async function openMenuWithNewTab(
  openRows: { primary: string; secondary: string | null } | null,
  newTab: { held: boolean; run: () => void } | undefined,
  item: BoardItem = ITEM,
) {
  const actions = actionSpies();
  const user = userEvent.setup();
  render(
    <ContextMenu>
      <ContextMenuTrigger>
        <div data-testid="card">card</div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <BoardCardMenuItems
          target={{ item, valueColumnId: "c1" }}
          noun="card"
          bulk={null}
          columns={[]}
          openRows={openRows}
          heldReason={undefined}
          actionHeldReason={undefined}
          editHeldReason={undefined}
          reorderHeldReason={undefined}
          reorderPlans={NOOP_PLANS}
          canPeek
          actions={actions}
          newTab={newTab}
        />
      </ContextMenuContent>
    </ContextMenu>,
  );
  await user.pointer({
    keys: "[MouseRight]",
    target: screen.getByTestId("card"),
  });
  const menu = await openedMenu();
  return { user, menu, actions };
}

describe("the card menu's Open in new tab row", () => {
  const LOCAL_ROWS = { primary: "Open in harbor", secondary: "Open on GitHub" };

  it("draws it first, above the Open rows, when the card opens inside the app", async () => {
    const { menu } = await openMenuWithNewTab(LOCAL_ROWS, {
      held: false,
      run: vi.fn(),
    });
    expect(rowsAboveSeparator(menu)).toEqual([
      OPEN_IN_NEW_TAB,
      "Open in harbor",
      "Open on GitHub",
    ]);
  });

  it("draws none when the card's one row is the web row", async () => {
    const { menu } = await openMenuWithNewTab(
      { primary: "Open on GitHub", secondary: null },
      { held: false, run: vi.fn() },
    );
    expect(rowsAboveSeparator(menu)).toEqual(["Open on GitHub"]);
  });

  // The open repository is the issue card's own, so only the content kind
  // keeps a card's rows from opening inside the app.
  const HERE_CTX = {
    repoSlug: "o/r",
    otherSide: null,
    forgeHost: "github.com",
    recents: [],
    upstreamOf: () => undefined,
    forgeAuthority: null,
  };

  it("the issue card under the same context draws it", async () => {
    const rows = openRowLabels(ITEM, HERE_CTX);
    expect(rows?.secondary).not.toBeNull();
    const { menu } = await openMenuWithNewTab(rows, {
      held: false,
      run: vi.fn(),
    });
    expect(labels(menu)).toContain(OPEN_IN_NEW_TAB);
  });

  it.each([
    [
      "draft",
      {
        kind: "draft",
        id: "DI_1",
        title: "A note",
        body: "",
        assignees: [],
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ],
    ["redacted", { kind: "redacted" }],
  ] satisfies [string, BoardItem["content"]][])(
    "draws none for a %s card",
    async (_kind, content) => {
      const card = { ...ITEM, content };
      const rows = openRowLabels(card, HERE_CTX);
      expect(rows).toBeNull();
      const { menu } = await openMenuWithNewTab(
        rows,
        { held: false, run: vi.fn() },
        card,
      );
      expect(labels(menu)).not.toContain(OPEN_IN_NEW_TAB);
      expect(labels(menu)).not.toContain("Open on GitHub");
    },
  );

  it("draws none with the prop absent", async () => {
    const { menu } = await openMenuWithNewTab(LOCAL_ROWS, undefined);
    expect(rowsAboveSeparator(menu)).toEqual([
      "Open in harbor",
      "Open on GitHub",
    ]);
  });

  it("runs the prop's own action alone", async () => {
    const run = vi.fn();
    const { user, menu, actions } = await openMenuWithNewTab(LOCAL_ROWS, {
      held: false,
      run,
    });
    await user.click(
      within(menu).getByRole("menuitem", { name: OPEN_IN_NEW_TAB }),
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(actions.open).not.toHaveBeenCalled();
    expect(actions.openOnWeb).not.toHaveBeenCalled();
  });

  it("holds with its reason on the label while a tab add runs", async () => {
    const run = vi.fn();
    const { user, menu } = await openMenuWithNewTab(LOCAL_ROWS, {
      held: true,
      run,
    });
    const row = within(menu).getByRole("menuitem", {
      name: OPEN_IN_NEW_TAB_HELD,
    });
    expect(row).toHaveAttribute("aria-disabled", "true");
    expect(rowsAboveSeparator(menu)[0]).toBe(OPEN_IN_NEW_TAB_HELD);
    await user.click(row);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("the card menu for a fork clone that can't open the card", () => {
  it("draws the one browser row, its reason riding the label", async () => {
    const rows = openRowLabels(ITEM, {
      repoSlug: "me/elsewhere",
      otherSide: null,
      forgeHost: "github.com",
      recents: [
        {
          path: "C:/src/r-fork",
          name: "r-fork",
          lastOpenedAt: "2026-01-01T00:00:00Z",
          host: "github.com",
          owner: "me",
          repoName: "r",
          provider: "github",
          isFork: true,
          forkParent: "o/r",
        },
      ],
      upstreamOf: () => ({
        host: "",
        authority: "",
        path: "",
        provider: "github",
      }),
      forgeAuthority: null,
    });
    const { user, menu, actions } = await openMenu(rows);
    expect(rowsAboveSeparator(menu)).toEqual([
      "Open on GitHub (add an upstream remote to open it here)",
    ]);
    // The row names the web page, so it opens that, with no re-check.
    await user.click(
      within(menu).getByRole("menuitem", {
        name: "Open on GitHub (add an upstream remote to open it here)",
      }),
    );
    expect(actions.openOnWeb).toHaveBeenCalledTimes(1);
    expect(actions.open).not.toHaveBeenCalled();
  });
});
