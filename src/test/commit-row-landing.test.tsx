import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type CommitRow,
  CommitsList,
  useCommitRowLanding,
} from "@/features/conversations/CommitsList";

const row = (id: string): CommitRow => ({
  id,
  subject: `Commit ${id}`,
  shortSha: id,
  author: "Ada",
});

/** A pull request's Commits section, drilled into `opened`, with Back. */
function Section({
  identity,
  section,
  commits,
  opened,
}: {
  identity: string;
  section: "commits" | "files";
  commits: CommitRow[];
  opened: string;
}) {
  const [drilled, setDrilled] = useState<string | null>(opened);
  const landing = useCommitRowLanding(
    identity,
    section === "commits" && drilled === null,
  );
  if (section !== "commits") return <p>Files</p>;
  if (drilled !== null)
    return (
      <>
        <p>Opened {drilled}</p>
        <button
          type="button"
          onClick={() => {
            landing.leave(drilled);
            setDrilled(null);
          }}
        >
          Back to commits
        </button>
      </>
    );
  return (
    <CommitsList
      commits={commits}
      emptyMessage="No commits."
      onSelect={setDrilled}
      selectedId={drilled}
      listRef={landing.listRef}
    />
  );
}

// Frames run only when a test flushes them, so a switch can land between the
// list's render and the landing.
let frames: FrameRequestCallback[] = [];
beforeEach(() => {
  frames = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    frames.push(cb);
    return frames.length;
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const flushFrames = () =>
  act(() => {
    for (const cb of frames.splice(0)) cb(0);
  });

/** Makes `el` a measurable vertical scroll host: `height` px of client box
 *  at `top()` over 5000 px of content, its offset kept on the node. */
function scrollHost(el: HTMLElement, top: () => number, height: number) {
  el.style.overflowY = "auto";
  for (const [key, value] of [
    ["clientHeight", height],
    ["scrollHeight", 5000],
    ["clientTop", 0],
  ] as const)
    Object.defineProperty(el, key, { value, configurable: true });
  Object.defineProperty(el, "scrollTop", {
    value: 0,
    writable: true,
    configurable: true,
  });
  el.getBoundingClientRect = () =>
    DOMRect.fromRect({ x: 0, y: top(), width: 400, height });
}

async function back() {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Back to commits" }));
}

describe("Back from a commit drill-in", () => {
  it("lands focus on the opened commit's row", async () => {
    render(
      <Section
        identity="pr-1"
        section="commits"
        commits={[row("c1"), row("c2"), row("c3")]}
        opened="c2"
      />,
    );
    await back();
    flushFrames();
    expect(document.activeElement?.getAttribute("data-row")).toBe("c2");
  });

  // Control: drop the reveal from landFocus; red: the offsets.
  it("focuses the row without native scrolling, then reveals it through every scroll host", async () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    render(
      <div data-testid="column">
        <Section
          identity="pr-1"
          section="commits"
          commits={[row("c1"), row("c2"), row("c3")]}
          opened="c2"
        />
      </div>,
    );
    await back();
    // A 300 px column whose list viewport (100 px) sits 400 px down it, below
    // its fold, and the row 500 px down the viewport's content.
    const column = screen.getByTestId("column");
    const viewport = document.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    ) as HTMLElement;
    const target = document.querySelector<HTMLElement>(
      '[data-row="c2"]',
    ) as HTMLElement;
    scrollHost(column, () => 0, 300);
    scrollHost(viewport, () => 400 - column.scrollTop, 100);
    const rowTop = () => 900 - viewport.scrollTop - column.scrollTop;
    target.getBoundingClientRect = () =>
      DOMRect.fromRect({ x: 0, y: rowTop(), width: 80, height: 24 });
    focus.mockClear();
    flushFrames();
    const landed = document.activeElement as HTMLElement;
    expect(landed).toBe(target);
    expect(
      focus.mock.contexts.some((el) => el === landed),
      "the landing focused the row",
    ).toBe(true);
    for (const [i, el] of focus.mock.contexts.entries())
      if (el === landed)
        expect(focus.mock.calls[i]).toEqual([{ preventScroll: true }]);
    // Both hosts moved, and the row is whole inside each.
    expect(viewport.scrollTop).toBeGreaterThan(0);
    expect(column.scrollTop).toBeGreaterThan(0);
    const viewportTop = 400 - column.scrollTop;
    expect(rowTop()).toBeGreaterThanOrEqual(viewportTop);
    expect(rowTop() + 24).toBeLessThanOrEqual(viewportTop + 100);
    expect(rowTop()).toBeGreaterThanOrEqual(0);
    expect(rowTop() + 24).toBeLessThanOrEqual(300);
  });

  it.each([
    ["ArrowDown", "c3"],
    ["ArrowUp", "c1"],
  ])("steps %s from the landed row, opening %s", async (key, opened) => {
    render(
      <Section
        identity="pr-1"
        section="commits"
        commits={[row("c1"), row("c2"), row("c3")]}
        opened="c2"
      />,
    );
    await back();
    flushFrames();
    expect(document.activeElement?.getAttribute("data-row")).toBe("c2");
    // jsdom has no scrollIntoView, which the arrow step calls on the new row.
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: vi.fn(),
    });
    try {
      await userEvent.setup().keyboard(`{${key}}`);
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    }
    expect(screen.getByText(`Opened ${opened}`)).toBeInTheDocument();
  });

  it("ignores an Enter still held from Back on the landed row, and opens it on a fresh one", async () => {
    render(
      <Section
        identity="pr-1"
        section="commits"
        commits={[row("c1"), row("c2"), row("c3")]}
        opened="c2"
      />,
    );
    await back();
    flushFrames();
    const landed = document.activeElement as HTMLElement;
    expect(landed.getAttribute("data-row")).toBe("c2");
    // A cancelled keydown is what stops the button's Enter click.
    expect(fireEvent.keyDown(landed, { key: "Enter", repeat: true })).toBe(
      false,
    );
    expect(fireEvent.keyDown(landed, { key: "Enter" })).toBe(true);
    await userEvent.setup().keyboard("{Enter}");
    expect(screen.getByText("Opened c2")).toBeInTheDocument();
  });

  it("lands on the first row when the opened commit left the list", async () => {
    render(
      <Section
        identity="pr-1"
        section="commits"
        commits={[row("c1"), row("c3")]}
        opened="c2"
      />,
    );
    await back();
    flushFrames();
    expect(document.activeElement?.getAttribute("data-row")).toBe("c1");
  });

  it("lands on the list's scroll viewport when the list is empty", async () => {
    render(
      <Section identity="pr-1" section="commits" commits={[]} opened="c2" />,
    );
    await back();
    flushFrames();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.getAttribute("data-slot")).toBe(
      "scroll-area-viewport",
    );
    expect(document.activeElement).toContainElement(
      screen.getByText("No commits."),
    );
  });

  it("lands nothing on the list once another pull request shows before the landing", async () => {
    const commits = [row("c1"), row("c2")];
    const { rerender } = render(
      <Section
        identity="pr-1"
        section="commits"
        commits={commits}
        opened="c2"
      />,
    );
    await back();
    rerender(
      <Section
        identity="pr-2"
        section="commits"
        commits={commits}
        opened="c2"
      />,
    );
    flushFrames();
    expect(document.activeElement).toBe(document.body);
  });

  it("lands nothing once another section shows before the landing", async () => {
    const commits = [row("c1"), row("c2")];
    const { rerender } = render(
      <Section
        identity="pr-1"
        section="commits"
        commits={commits}
        opened="c2"
      />,
    );
    await back();
    rerender(
      <Section identity="pr-1" section="files" commits={commits} opened="c2" />,
    );
    flushFrames();
    expect(document.activeElement).toBe(document.body);
  });

  it("leaves focus the user moved before the landing", async () => {
    render(
      <>
        <button type="button">Elsewhere</button>
        <Section
          identity="pr-1"
          section="commits"
          commits={[row("c1"), row("c2")]}
          opened="c2"
        />
      </>,
    );
    const user = userEvent.setup();
    await back();
    await user.click(screen.getByRole("button", { name: "Elsewhere" }));
    flushFrames();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Elsewhere" }),
    );
  });
});
