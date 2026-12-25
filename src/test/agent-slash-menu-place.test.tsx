import "./fixtures/agent/composer-mocks";
import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  box,
  drawComposer,
  flush,
  resetComposer,
} from "./fixtures/agent/composer-harness";
import { session } from "./fixtures/agent/composer-sessions";

const HEIGHT = 100;

/** Where the message box stands in the window; jsdom lays nothing out. */
const at = { top: 600, left: 40, width: 500 };

beforeEach(async () => {
  await resetComposer();
  Object.assign(at, { top: 600, left: 40, width: 500 });
});
afterEach(() => vi.restoreAllMocks());

const list = () => screen.getByRole("listbox", { name: "Commands" });
const px = (value: string) => Number.parseFloat(value);

async function drawAt(top: number) {
  at.top = top;
  const { user } = await drawComposer([session("a")]);
  const anchor = box().parentElement as HTMLElement;
  anchor.getBoundingClientRect = () =>
    ({ ...at, bottom: at.top + HEIGHT }) as DOMRect;
  await user.type(box(), "/");
  await act(flush);
  return user;
}

describe("the / list", () => {
  it("floats on the box, as wide as it, up to eight rows high", async () => {
    await drawAt(600);
    expect(list()).toHaveClass("fixed");
    expect(list().style).toMatchObject({
      left: "40px",
      width: "500px",
      bottom: `${window.innerHeight - 600 + 4}px`,
      maxHeight: "226px",
    });
  });

  it("gets lower with the room above the box", async () => {
    await drawAt(150);
    expect(list().style.maxHeight).toBe("146px");
    expect(list().style.top).toBe("");
  });

  it("stays above while two rows fit there", async () => {
    await drawAt(62);
    expect(list().style.maxHeight).toBe("58px");
  });

  it("opens below the box when they don't", async () => {
    await drawAt(61);
    expect(list().style.bottom).toBe("");
    expect(list().style.top).toBe(`${61 + HEIGHT + 4}px`);
    expect(list().style.maxHeight).toBe("226px");
  });

  it("takes the larger side when two rows fit on neither", async () => {
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(190);
    await drawAt(40);
    // 36 px above, 46 px below.
    expect(px(list().style.top)).toBe(144);
    expect(list().style.maxHeight).toBe("46px");
  });

  it("follows the box while the page scrolls or the window changes", async () => {
    await drawAt(600);
    at.top = 200;
    fireEvent.scroll(document.body);
    await vi.waitFor(() => expect(list().style.maxHeight).toBe("196px"));
    at.top = 120;
    fireEvent(window, new Event("resize"));
    expect(list().style.maxHeight).toBe("116px");
  });

  it("lets go of the window once it closes", async () => {
    const added = vi.spyOn(window, "addEventListener");
    const removed = vi.spyOn(window, "removeEventListener");
    const user = await drawAt(600);
    const heard = (calls: typeof added.mock.calls, type: string) =>
      calls.filter(([kind]) => kind === type).map(([, listener]) => listener);
    const scrolls = heard(added.mock.calls, "scroll");
    expect(scrolls).not.toEqual([]);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(heard(removed.mock.calls, "scroll")).toEqual(scrolls);
    expect(heard(removed.mock.calls, "resize")).toEqual(
      expect.arrayContaining(heard(added.mock.calls, "resize").slice(-1)),
    );
  });

  it("brings its row into view after an arrow, and after more was typed", async () => {
    const seen = vi.spyOn(Element.prototype, "scrollIntoView");
    const user = await drawAt(600);
    const last = () => seen.mock.contexts.at(-1);
    await user.keyboard("{ArrowDown}");
    expect(last()).toBe(screen.getByRole("option", { selected: true }));
    await user.keyboard("{ArrowUp}");
    seen.mockClear();
    await user.type(box(), "re");
    expect(last()).toBe(screen.getByRole("option", { selected: true }));
  });
});

describe("the @ list", () => {
  async function drawFilesAt(top: number) {
    const { user } = await drawComposer([session("a")]);
    box().getBoundingClientRect = () => ({ left: 40, top }) as DOMRect;
    await user.type(box(), "@rep");
    await act(flush);
    const files = screen.getByRole("listbox", { name: "Mention suggestions" });
    const floating = files.closest<HTMLElement>("[style]");
    return { user, style: floating?.style };
  }

  it("opens below the text", async () => {
    const { style } = await drawFilesAt(100);
    expect(style?.bottom).toBe("");
    expect(px(style?.top ?? "")).toBeGreaterThan(100);
  });

  it("opens above it once the room below is short", async () => {
    const { style } = await drawFilesAt(window.innerHeight - 20);
    expect(style?.top).toBe("");
    expect(style?.bottom).toBe("22px");
  });

  it("goes round its ends and brings its row into view", async () => {
    const seen = vi.spyOn(Element.prototype, "scrollIntoView");
    const { user } = await drawFilesAt(100);
    await user.keyboard("{ArrowUp}");
    const selected = screen.getByRole("option", { selected: true });
    expect(selected).toBe(screen.getAllByRole("option").at(-1));
    expect(seen.mock.contexts.at(-1)).toBe(selected);
  });
});
