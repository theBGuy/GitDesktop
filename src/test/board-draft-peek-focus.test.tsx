import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useState } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { BoardCard } from "@/features/projects/BoardCard";
import { TitleCell } from "@/features/projects/TableCell";
import type { BoardItem } from "@/lib/git/types";
import { DEFAULT_SETTINGS, loadSettings } from "@/lib/settings/api";
import { unmockedCommands } from "./setup";

// A project draft's notes open on the peek itself, so a reflexive Enter can't
// follow a link and no link's preview card pops open unasked.

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue({
    ...DEFAULT_SETTINGS,
    fetchLinkPreviews: false,
  });
});

afterEach(() => vi.restoreAllMocks());
afterAll(() => expect(unmockedCommands).toEqual([]));

const LEADING_LINK = "See [the spec](https://example.com/spec) first.";

function draft(body: string): BoardItem {
  return {
    itemId: "PVTI_D",
    isArchived: false,
    content: {
      kind: "draft",
      id: "DI_D",
      title: "Draft one",
      body,
      assignees: [],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    },
    fieldValues: [],
    addedAt: "2026-01-01T00:00:00Z",
  };
}

const card = () => document.querySelector('[data-slot="hover-card-content"]');

function withClient(children: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

async function flushFrames() {
  for (let i = 0; i < 2; i++) {
    await act(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
    );
  }
}

/** jsdom's `:focus-visible` heuristic answers from the last key or pointer
 *  event and from earlier evaluations (it reads false under full-suite load);
 *  this stands in for a real engine's TRUE on a Tab arrival. */
function stubFocusVisible(el: Element) {
  const matches = Element.prototype.matches;
  vi.spyOn(el, "matches").mockImplementation(function (
    this: Element,
    selector: string,
  ) {
    return selector === ":focus-visible" ? true : matches.call(this, selector);
  });
}

/** Its focus moved inside the popup: Base UI focuses a microtask plus one frame
 *  after the open. */
async function openedPeek() {
  const popup = await screen.findByRole("dialog");
  await waitFor(() =>
    expect(popup.contains(document.activeElement)).toBe(true),
  );
  return popup;
}

const NO_FIELDS: never[] = [];

function renderCard(item: BoardItem) {
  render(
    withClient(
      <BoardCard
        item={item}
        index={0}
        setSize={1}
        columnIndex={0}
        selected={false}
        checked={false}
        busy={false}
        peek={false}
        rovingTab={0}
        repoSlug="o/r"
        ghHost={null}
        chipFields={NO_FIELDS}
        onFocus={vi.fn()}
        onPeekChange={vi.fn()}
        onOpen={vi.fn()}
      />,
    ),
  );
  return screen.getByRole("option");
}

describe("a board card's draft notes", () => {
  it.each([
    ["a pointer click", "pointer"],
    ["keyboard activation", "keyboard"],
  ] as const)(
    "open on the peek itself by %s, with no card",
    async (_label, how) => {
      const user = userEvent.setup();
      const trigger = renderCard(draft(LEADING_LINK));
      if (how === "pointer") await user.click(trigger);
      else {
        await user.tab();
        expect(trigger).toHaveFocus();
        await user.keyboard("{Enter}");
      }
      const popup = await openedPeek();
      expect(popup.querySelector("a[href]")).not.toBeNull();
      await waitFor(() => expect(popup).toHaveFocus());
      await flushFrames();
      expect(card()).toBeNull();
    },
  );

  it("then reach the link with Tab, which opens its card", async () => {
    const user = userEvent.setup();
    await user.click(renderCard(draft(LEADING_LINK)));
    const popup = await openedPeek();
    await waitFor(() => expect(popup).toHaveFocus());
    const link = popup.querySelector<HTMLAnchorElement>("a[href]");
    if (link === null) throw new Error("no link rendered");
    let arrivedFrom: EventTarget | null = null;
    link.addEventListener(
      "focus",
      (e) => {
        arrivedFrom = e.relatedTarget;
      },
      { capture: true },
    );
    stubFocusVisible(link);
    await user.tab();
    expect(link).toHaveFocus();
    expect(arrivedFrom).toBe(popup);
    expect(link.matches(":focus-visible")).toBe(true);
    await waitFor(() => expect(card()).not.toBeNull());
  });

  it("close on Escape with focus back on the card", async () => {
    const user = userEvent.setup();
    const trigger = renderCard(draft(LEADING_LINK));
    await user.click(trigger);
    const popup = await openedPeek();
    await waitFor(() => expect(popup).toHaveFocus());
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(trigger.getAttribute("aria-expanded")).toBe("false"),
    );
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("open on the peek when they hold nothing tabbable", async () => {
    const user = userEvent.setup();
    await user.click(renderCard(draft("Plain notes, no links.")));
    const popup = await openedPeek();
    expect(popup.querySelector("a, summary, [tabindex='0']")).toBeNull();
    await waitFor(() => expect(popup).toHaveFocus());
  });
});

describe("a table Title cell's draft peek", () => {
  it("opens on the peek itself, with no card, and Escape closes it", async () => {
    const user = userEvent.setup();
    const item = draft(LEADING_LINK);
    const onPeekChange = vi.fn();
    // The table owns `peek`: a close request unmounts the peek.
    function Table() {
      const [peek, setPeek] = useState(true);
      return (
        <TitleCell
          item={item}
          rowKey={`item:${item.itemId}`}
          colIndex={0}
          width={240}
          tabbable
          onCellFocus={vi.fn()}
          checked={false}
          peek={peek}
          onPeekChange={(id) => {
            onPeekChange(id);
            setPeek(id !== null);
          }}
        />
      );
    }
    render(withClient(<Table />));
    const popup = await openedPeek();
    expect(popup.querySelector("a[href]")).not.toBeNull();
    await waitFor(() => expect(popup).toHaveFocus());
    await flushFrames();
    expect(card()).toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(onPeekChange).toHaveBeenCalledWith(null));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(screen.getByRole("gridcell")).toHaveFocus());
  });
});
