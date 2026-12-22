import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentProps, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SelectionHint,
  SelectionHintReserve,
} from "@/components/selection-hint";
import { TabPanel } from "@/features/repository/TabPanel";
import { formatBinding } from "@/lib/hotkeys/binding";
import {
  COLLAPSED,
  expectStaysInFlow,
  FOCUSABLE,
  laidOutWrap,
  RecordingResizeObserver,
  transitionsVisibility,
} from "./narrow-layout";

type HintProps = ComponentProps<typeof SelectionHint>;

const MOD = formatBinding("mod");
const VISIBLE = "@max-[22rem]/selection-hint:visible";
const fullText = (noun: string) =>
  `${MOD}-click to select ${noun}s individually, Shift-click for a range.`;

/** The hint between two outside controls, with its props settable from the
 *  test. */
function renderHint(initial: Partial<HintProps> = {}) {
  let set: (next: Partial<HintProps>) => void = () => undefined;
  let setTab: (visible: boolean) => void = () => undefined;
  function Host() {
    const [props, setProps] = useState<HintProps>({
      noun: "file",
      shown: true,
      active: true,
      onDismiss: async () => undefined,
      ...initial,
    });
    const [visible, setVisible] = useState(true);
    set = (next) => setProps((p) => ({ ...p, ...next }));
    setTab = setVisible;
    return (
      <>
        <button type="button">Before</button>
        <TabPanel active={visible}>
          <SelectionHint {...props} />
        </TabPanel>
        <button type="button">After</button>
      </>
    );
  }
  const view = render(<Host />);
  return {
    ...view,
    update: (next: Partial<HintProps>) => act(() => set(next)),
    showTab: (visible: boolean) => act(() => setTab(visible)),
  };
}

/** The hint with each dismiss's write left for the test to settle. */
function renderPendingWrites() {
  const writes: { resolve: () => void; reject: (e: Error) => void }[] = [];
  const view = renderHint({
    onDismiss: () =>
      new Promise<void>((resolve, reject) => {
        writes.push({ resolve, reject });
      }),
  });
  return { ...view, writes };
}

const more = (noun = "file") =>
  screen.getByRole("button", { name: `More about selecting several ${noun}s` });
const dismiss = () => screen.getByRole("button", { name: "Don't show again" });
const sink = (container: HTMLElement) =>
  container.querySelector('span.sr-only[tabindex="-1"]');
const nextFrame = () =>
  act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));

/** Past every microtask, frame and exit timer a focus return could ride. */
const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 200));
    await new Promise<void>((r) => requestAnimationFrame(() => r()));
  });

/** Focus onto the page body, as a browser drops it from a subtree it hides;
 *  jsdom leaves it on the hidden control and ignores that control's blur. */
const dropFocus = () => {
  const other = screen.getByRole("button", { name: "Before" });
  other.focus();
  other.blur();
};

async function openMore(user: ReturnType<typeof userEvent.setup>) {
  await user.click(more());
  const dialog = await screen.findByRole("dialog");
  await waitFor(() =>
    expect(dialog.contains(document.activeElement)).toBe(true),
  );
  return dialog;
}

beforeEach(() => {
  RecordingResizeObserver.made = [];
  vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the selection hint's two forms", () => {
  it("hides the full sentence where the condensed line shows, under its own container", () => {
    renderHint();
    const condensed = more().parentElement as HTMLElement;
    expect(
      condensed.closest('[class~="@container/selection-hint"]'),
    ).not.toBeNull();
    expect(screen.getByText(fullText("file"))).toHaveClass(
      "@max-[22rem]/selection-hint:hidden",
      { exact: true },
    );
    expect(condensed).toHaveClass(
      VISIBLE,
      "@max-[22rem]/selection-hint:size-auto",
      "@max-[22rem]/selection-hint:overflow-visible",
    );
    expect(condensed.firstElementChild).toHaveTextContent(
      `${MOD}-click selects more.`,
    );
    const button = dismiss();
    expect(button).toHaveAttribute("title", "Don't show again");
    expect(button.querySelector("svg")).toHaveClass(
      "hidden",
      "@max-[22rem]/selection-hint:block",
    );
    expect(button.querySelector("span")).toHaveClass(
      "@max-[22rem]/selection-hint:sr-only",
    );
  });

  it("folds the condensed line in flow, with no visibility transition", () => {
    renderHint();
    const condensed = more().parentElement as HTMLElement;
    expect(condensed).toHaveClass(...COLLAPSED);
    expectStaysInFlow(condensed);
    const controls = [condensed, ...condensed.querySelectorAll(FOCUSABLE)];
    expect(controls).toHaveLength(2);
    expect(controls.filter(transitionsVisibility)).toEqual([]);
  });

  it.each(["file", "card", "row"] as const)(
    "words the sentence, More's name and the title for a %s",
    async (noun) => {
      renderHint({ noun });
      expect(screen.getByText(fullText(noun))).toBeTruthy();
      await userEvent.setup().click(more(noun));
      const dialog = await screen.findByRole("dialog", {
        name: `Select several ${noun}s`,
      });
      expect(dialog).toHaveTextContent(fullText(noun));
    },
  );
});

describe("the selection hint's More popover", () => {
  it("opens on the full sentence, returns to More on Escape, and a widen closes it onto the landing span", async () => {
    const user = userEvent.setup();
    renderHint();
    const trigger = more();
    const wrap = trigger.parentElement as HTMLElement;
    const widen = laidOutWrap(wrap);
    expect(await openMore(user)).toHaveTextContent(fullText("file"));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await nextFrame();
    expect(document.activeElement).toBe(trigger);

    await openMore(user);
    widen();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(document.activeElement).toBe(wrap.parentElement);
    expect(wrap.parentElement).toHaveAttribute("tabindex", "-1");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await nextFrame();
    expect(document.activeElement).toBe(wrap.parentElement);
  });

  it("closes when the tab goes inactive and stays closed when it returns", async () => {
    const { update } = renderHint();
    await openMore(userEvent.setup());
    update({ active: false });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    update({ active: true });
    await nextFrame();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(more()).toHaveAttribute("aria-expanded", "false");
  });
});

describe("dismissing the selection hint", () => {
  it("lands focus from the X on the sink once the strip leaves", async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn(async () => undefined);
    const { container, update } = renderHint({ onDismiss });
    dismiss().focus();
    fireEvent.click(dismiss());
    expect(onDismiss).toHaveBeenCalledTimes(1);
    update({ shown: false });
    expect(screen.queryByRole("button", { name: /Don't show/ })).toBeNull();
    expect(document.activeElement).toBe(sink(container));
    await user.tab();
    expect(screen.getByRole("button", { name: "After" })).toHaveFocus();
  });

  it("leaves focus held on another control alone", () => {
    const { update } = renderHint();
    const other = screen.getByRole("button", { name: "Before" });
    other.focus();
    fireEvent.click(dismiss());
    update({ shown: false });
    expect(other).toHaveFocus();
  });

  it("never pulls focus that was elsewhere at the press and has since left", () => {
    const { update } = renderHint();
    const other = screen.getByRole("button", { name: "Before" });
    other.focus();
    fireEvent.click(dismiss());
    other.blur();
    update({ shown: false });
    expect(document.activeElement).toBe(document.body);
  });

  it("leaves focus that moved to another control after the press alone", () => {
    const { update } = renderHint();
    dismiss().focus();
    fireEvent.click(dismiss());
    const other = screen.getByRole("button", { name: "After" });
    other.focus();
    update({ shown: false });
    expect(other).toHaveFocus();
  });

  it("pulls no focus that left the X while its write ran", async () => {
    const { writes, update } = renderPendingWrites();
    dismiss().focus();
    fireEvent.click(dismiss());
    dropFocus();
    await act(async () => writes[0].resolve());
    update({ shown: false });
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it("pulls no focus when the strip leaves in a tab hidden while the write ran", async () => {
    const { writes, update, showTab } = renderPendingWrites();
    dismiss().focus();
    fireEvent.click(dismiss());
    showTab(false);
    dropFocus();
    await act(async () => writes[0].resolve());
    update({ shown: false });
    showTab(true);
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it("keeps the strip on a rejected write and claims nothing for a later leave", async () => {
    const { update } = renderHint({
      onDismiss: async () => {
        throw new Error("disk full");
      },
    });
    const button = dismiss();
    button.focus();
    fireEvent.click(button);
    await act(async () => undefined);
    expect(dismiss()).toBe(button);
    button.blur();
    update({ shown: false });
    expect(document.activeElement).toBe(document.body);
  });
});

describe("the selection hint leaving by itself", () => {
  it.each([
    { from: "More", focus: async () => more().focus() },
    { from: "the dismiss button", focus: async () => dismiss().focus() },
    {
      from: "the open popover",
      focus: async () => {
        await openMore(userEvent.setup());
      },
    },
  ])("lands focus from $from on the sink and keeps it there", async (c) => {
    const { container, update } = renderHint();
    await act(c.focus);
    const held = document.activeElement;
    expect(held).not.toBe(document.body);
    update({ shown: false });
    expect(held?.isConnected).toBe(false);
    expect(document.activeElement).toBe(sink(container));
    await settle();
    expect(document.activeElement).toBe(sink(container));
  });

  it("leaves focus on an outside control alone", async () => {
    const { update } = renderHint();
    const other = screen.getByRole("button", { name: "Before" });
    other.focus();
    update({ shown: false });
    await settle();
    expect(other).toHaveFocus();
  });

  it("pulls no focus off the page body", async () => {
    const { update } = renderHint();
    expect(document.activeElement).toBe(document.body);
    update({ shown: false });
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it("claims nothing for a later leave", async () => {
    const { container, update } = renderHint();
    more().focus();
    update({ shown: false });
    expect(document.activeElement).toBe(sink(container));
    (document.activeElement as HTMLElement).blur();
    update({ shown: true });
    update({ shown: false });
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it("moves nothing when its tab hides with focus inside and shows again", async () => {
    const { update, showTab } = renderHint();
    more().focus();
    showTab(false);
    dropFocus();
    showTab(true);
    await settle();
    expect(document.activeElement).toBe(document.body);
    // The hide left no claim for a later leave either.
    update({ shown: false });
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it("moves nothing when it leaves while its tab is hidden", async () => {
    const { update, showTab } = renderHint();
    const button = more();
    button.focus();
    act(() => {
      showTab(false);
      update({ shown: false, active: false });
    });
    showTab(true);
    await settle();
    expect(document.activeElement).toBe(document.body);
  });
});

/** Every element's class list under (and with) `root`, in tree order. The
 *  icon's own children carry none. */
const classLists = (root: Element) =>
  [root, ...root.querySelectorAll("*")]
    .filter((el) => !el.closest("svg") || el.tagName === "svg")
    .map((el) => Array.from(el.classList));

describe("the loading frame's reservation", () => {
  it("exposes nothing, focuses nothing and never turns visible", () => {
    const { container } = render(<SelectionHintReserve noun="card" />);
    const strip = container.querySelector('[aria-hidden="true"]');
    expect(strip).toHaveTextContent(fullText("card"));
    expect(screen.queryAllByRole("button")).toEqual([]);
    expect(container.querySelectorAll(FOCUSABLE)).toHaveLength(0);
    expect(container.querySelectorAll("[title]")).toHaveLength(0);
    expect(
      classLists(container)
        .flat()
        .filter((c) => c === "visible" || c.endsWith(":visible")),
    ).toEqual([]);
  });

  it("carries the real strip's classes element by element", () => {
    const real = renderHint({ noun: "card", className: "mb-2 px-2.5" });
    const realRoot = dismiss().parentElement as HTMLElement;
    const held = render(
      <SelectionHintReserve noun="card" className="mb-2 px-2.5" />,
    );
    const heldRoot = held.container.querySelector(
      '[aria-hidden="true"]',
    ) as HTMLElement;
    const children = new Set(Array.from(heldRoot.children));
    const heldLists = [heldRoot, ...heldRoot.querySelectorAll("*")]
      .filter((el) => !el.closest("svg") || el.tagName === "svg")
      // InfoNote's own `reserve` wrapper around the action.
      .filter((el) => !(children.has(el) && el.classList.contains("contents")))
      .map((el) =>
        Array.from(el.classList).filter(
          (c) => !(children.has(el) && c === "invisible"),
        ),
      );
    const realLists = classLists(realRoot).map((list) =>
      list.filter((c) => c !== VISIBLE),
    );
    expect(realLists.length).toBeGreaterThan(8);
    expect(heldLists).toEqual(realLists);
    expect(heldRoot).toHaveClass("mb-2", "px-2.5");
    expect(real.container).toContainElement(realRoot);
  });
});
