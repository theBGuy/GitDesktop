import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef, type ReactNode, useState } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { Textarea } from "@/components/ui/textarea";
import {
  FIND_MIRROR_ATTR,
  revealRange,
  revealRangeBeside,
  scrollTextareaToMatch,
  wholeInView,
} from "@/features/find/find-dom";
import {
  getSnapshot,
  resetFindStoreForTests,
  revealCurrent,
  setPainterForTests,
  step,
} from "@/features/find/find-store";
import {
  landOnTextareaMatch,
  SearchableTextarea,
} from "@/features/find/SearchableTextarea";
import { useFindScope } from "@/features/find/use-find-scope";
import { ReviewThreadList } from "@/features/pulls/ReviewThreads";
import type { ReviewThreadOut } from "@/lib/git/types";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { unmockedCommands } from "./setup";

// jsdom has no layout and no Highlight API: these cases prove the two layers'
// text, classes, offsets, selection and focus. Whether they line up on screen,
// scroll smoothly and paint legibly is checked in the running app.

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

vi.mock("@/features/find/highlight-registry", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/find/highlight-registry")
  >()),
  highlightsSupported: vi.fn(() => true),
}));

// The real reveals and view test, on record and replaceable: jsdom has no
// layout to scroll or to judge.
vi.mock("@/features/find/find-dom", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/features/find/find-dom")>();
  return {
    ...real,
    revealRange: vi.fn(real.revealRange),
    revealRangeBeside: vi.fn(real.revealRangeBeside),
    wholeInView: vi.fn(real.wholeInView),
  };
});

const noop = () => undefined;
const classesOf = (el: Element) =>
  (el.getAttribute("class") ?? "").split(/\s+/);

/** The layers of the only searchable textarea in `container`. */
function layers(container: HTMLElement) {
  const wrapper = container.firstElementChild as HTMLElement;
  const mirror = wrapper.querySelector(`[${FIND_MIRROR_ATTR}]`) as HTMLElement;
  const pre = mirror.querySelector("pre") as HTMLElement;
  const area = wrapper.querySelector("textarea") as HTMLTextAreaElement;
  return { wrapper, mirror, pre, area };
}

const textNodes = (el: Element) =>
  [...el.childNodes].filter((n): n is Text => n instanceof Text);

afterEach(() => {
  resetFindStoreForTests();
  setPainterForTests(null);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("the mirror's text", () => {
  const cr = String.fromCharCode(13);
  const rocket = String.fromCodePoint(0x1f680);

  it.each([
    ["CRLF and a lone CR", `one${cr}\ntwo${cr}three\n\nfour`, false],
    ["tabs, runs of spaces and an emoji", `\ta  b\t${rocket}  c`, false],
    ["a trailing newline", "one\ntwo\n", true],
    ["a trailing CRLF", `one${cr}\n`, true],
    ["only a newline", "\n", true],
  ])("equals the textarea's value for %s", (_, value, lineBreak) => {
    const { container } = render(
      <SearchableTextarea value={value} onChange={noop} />,
    );
    const { pre, area } = layers(container);
    const nodes = textNodes(pre);
    expect(nodes).toHaveLength(1);
    expect(nodes[0].data).toBe(area.value);
    expect(pre.querySelectorAll("br")).toHaveLength(lineBreak ? 1 : 0);
    expect(pre.childNodes).toHaveLength(lineBreak ? 2 : 1);
  });

  it("is a lone line break for an empty value", () => {
    const { container } = render(
      <SearchableTextarea value="" onChange={noop} />,
    );
    const { pre } = layers(container);
    expect(pre.textContent).toBe("");
    expect([...pre.children].map((el) => el.localName)).toEqual(["br"]);
  });

  it("keeps its text node across an edit, a trailing newline coming and going included", () => {
    const { container, rerender } = render(
      <SearchableTextarea value="one" onChange={noop} />,
    );
    const { pre } = layers(container);
    const [node] = textNodes(pre);
    for (const value of ["one two", "one two\n", "three"]) {
      rerender(<SearchableTextarea value={value} onChange={noop} />);
      expect(textNodes(pre)).toEqual([node]);
      expect(node.data).toBe(value);
    }
  });
});

describe("the two layers", () => {
  it("take the caller's className on both and every other prop on the textarea alone", () => {
    const ref = createRef<HTMLTextAreaElement>();
    const { container } = render(
      <SearchableTextarea
        ref={ref}
        value="text"
        onChange={noop}
        readOnly
        id="message"
        aria-label="Description"
        data-message-field="body"
        className="font-mono max-h-[60vh] resize-y"
        wrapperClassName="min-h-24"
      />,
    );
    const { wrapper, mirror, area } = layers(container);
    expect(ref.current).toBe(area);
    expect(area).toHaveAttribute("readonly");
    expect(area).toHaveAttribute("data-message-field", "body");
    expect(screen.getByRole("textbox", { name: "Description" })).toBe(area);
    for (const name of ["id", "aria-label", "data-message-field", "readonly"])
      for (const el of [wrapper, mirror]) expect(el).not.toHaveAttribute(name);
    for (const el of [mirror, area])
      expect(classesOf(el)).toEqual(
        expect.arrayContaining(["font-mono", "max-h-[60vh]"]),
      );
    expect(classesOf(wrapper)).toEqual(
      expect.arrayContaining([
        "relative",
        "flex",
        "flex-col",
        "dark:bg-input/30",
        "min-h-24",
      ]),
    );
  });

  it("keep the mirror out of the way of every reader, press and Tab", () => {
    const { container } = render(
      <SearchableTextarea
        value="text"
        onChange={noop}
        className="resize-y overflow-y-auto text-foreground"
      />,
    );
    const { mirror, area } = layers(container);
    expect(mirror).toHaveAttribute("aria-hidden", "true");
    expect(mirror).toHaveAttribute("tabindex", "-1");
    expect(classesOf(mirror)).toEqual(
      expect.arrayContaining([
        "absolute",
        "inset-0",
        "border-transparent",
        "ph-no-capture",
        "pointer-events-none",
        "select-none",
        "text-transparent",
        "resize-none",
        "overflow-x-hidden",
        "overflow-y-auto",
      ]),
    );
    // The overrides come last: a caller's class can't undo them.
    expect(classesOf(mirror)).not.toContain("resize-y");
    expect(classesOf(mirror)).not.toContain("text-foreground");
    // The textarea paints over the mirror, so its own fill moves behind both.
    expect(mirror.nextElementSibling).toBe(area);
    expect(classesOf(area)).toEqual(
      expect.arrayContaining([
        "relative",
        "bg-transparent",
        "dark:bg-transparent",
        "resize-y",
        "text-foreground",
      ]),
    );
    expect(classesOf(area)).not.toContain("dark:bg-input/30");
  });

  it("carry the same padding, text size, font and border width, so lines wrap alike", () => {
    const { container } = render(
      <SearchableTextarea value="text" onChange={noop} className="font-mono" />,
    );
    const { mirror, area } = layers(container);
    // A breakpoint's own size has to be the mirror's too, so its prefix drops.
    const metrics = (el: Element) =>
      [
        ...new Set(
          classesOf(el)
            .map((c) => c.replace(/^(?:sm|md|lg|xl|2xl):/, ""))
            .filter((c) =>
              /^(?:p[xytrbles]?-|text-(?:\[|xs$|sm$|base$|lg$)|font-|leading-|tracking-|border(?:-[xytrbl])?(?:-\d+)?$)/.test(
                c,
              ),
            ),
        ),
      ].sort();
    expect(metrics(mirror)).toEqual(metrics(area));
    expect(metrics(mirror)).toEqual([
      "border",
      "font-mono",
      "px-2.5",
      "py-2",
      "text-xs",
    ]);
  });

  it("both reserve a scrollbar's width, which a plain textarea does not", () => {
    const { container } = render(
      <SearchableTextarea value="text" onChange={noop} className="resize-y" />,
    );
    const { mirror, area } = layers(container);
    const plain = render(<Textarea value="text" onChange={noop} />);
    const reserved = "[scrollbar-gutter:stable]";
    expect(classesOf(mirror)).toContain(reserved);
    expect(classesOf(area)).toContain(reserved);
    expect(
      classesOf(plain.container.querySelector("textarea") as Element),
    ).not.toContain(reserved);
  });

  it("leave the layout together while concealed", () => {
    const { container, rerender } = render(
      <SearchableTextarea value="text" onChange={noop} concealed />,
    );
    const { wrapper } = layers(container);
    expect(wrapper).toHaveAttribute("hidden");
    rerender(<SearchableTextarea value="text" onChange={noop} />);
    expect(wrapper).not.toHaveAttribute("hidden");
  });
});

describe("the two layers' scroll", () => {
  /** Records writes to the element's scrollTop from here on. */
  function recordWrites(el: HTMLElement) {
    const writes: number[] = [];
    let at = el.scrollTop;
    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      get: () => at,
      set: (v: number) => {
        writes.push(v);
        at = v;
      },
    });
    return {
      writes,
      /** The user's own scroll: no write of ours. */
      move: (v: number) => {
        at = v;
      },
    };
  }

  it("the mirror follows the textarea, and its late event never pulls a moving textarea back", () => {
    const onScroll = vi.fn();
    const { container } = render(
      <SearchableTextarea value="text" onChange={noop} onScroll={onScroll} />,
    );
    const { mirror, area } = layers(container);
    const textarea = recordWrites(area);
    textarea.move(120);
    fireEvent.scroll(area);
    expect(mirror.scrollTop).toBe(120);
    expect(onScroll).toHaveBeenCalledTimes(1);
    // A smooth scroll has moved on by the time the mirror's event arrives.
    textarea.move(160);
    fireEvent.scroll(mirror);
    expect(textarea.writes).toEqual([]);
    expect(area.scrollTop).toBe(160);
    fireEvent.scroll(area);
    expect(mirror.scrollTop).toBe(160);
  });

  it("a mirror that fell behind catches up when its text lands and when it shows again", () => {
    const { container, rerender } = render(
      <SearchableTextarea value="text" onChange={noop} />,
    );
    const { mirror, area } = layers(container);
    area.scrollTop = 80;
    rerender(<SearchableTextarea value="text more" onChange={noop} />);
    expect(mirror.scrollTop).toBe(80);
    rerender(
      <SearchableTextarea value="text more" onChange={noop} concealed />,
    );
    mirror.scrollTop = 0;
    rerender(<SearchableTextarea value="text more" onChange={noop} />);
    expect(mirror.scrollTop).toBe(80);
  });
});

interface HostProps {
  first?: string;
  second?: string | null;
  scopeKey?: string;
  land?: ((match: Range) => boolean) | null;
  concealed?: boolean;
  readOnly?: boolean;
  onReset?: () => void;
  onScroll?: () => void;
  revealInScrollHost?: boolean;
  /** Drawn in the pane, outside what find searches. */
  aside?: ReactNode;
}

/** A pane shaped as a dialog body is: a title field, one or two descriptions. */
function Host({
  first = "foo one\nfoo two",
  second = null,
  scopeKey = "a",
  land = landOnTextareaMatch,
  concealed,
  readOnly,
  onReset,
  onScroll,
  revealInScrollHost,
  aside,
}: HostProps) {
  const [typed, setTyped] = useState<string | null>(null);
  const find = useFindScope({
    scopeKey,
    available: true,
    rowPad: "px-4",
    watchProse: true,
    landOnMatch: land ?? undefined,
    revealInScrollHost,
  });
  return (
    <div
      ref={find.paneRef}
      tabIndex={-1}
      onKeyDown={find.onPaneKeyDown}
      data-testid="pane"
    >
      {find.bar}
      {aside}
      <div ref={find.rootRef}>
        <input aria-label="Title" defaultValue="foo title" />
        <button type="button" onClick={onReset}>
          Reset
        </button>
        <SearchableTextarea
          aria-label="First"
          value={typed ?? first}
          onChange={(e) => setTyped(e.target.value)}
          concealed={concealed}
          readOnly={readOnly}
          onScroll={onScroll}
        />
        {second !== null && (
          <SearchableTextarea
            aria-label="Second"
            value={second}
            onChange={noop}
          />
        )}
      </div>
    </div>
  );
}

const area = (name: "First" | "Second") =>
  screen.getByLabelText<HTMLTextAreaElement>(name);
const title = () => screen.getByLabelText("Title");
const findField = () => screen.getByRole("textbox", { name: "Find" });
const status = () => screen.getByRole("status");
const selected = (el: HTMLTextAreaElement) =>
  el.value.slice(el.selectionStart, el.selectionEnd);
const nextFrame = () =>
  act(() => new Promise((r) => requestAnimationFrame(() => r(null))));

type User = ReturnType<typeof userEvent.setup>;

let painted: string[] = [];

/** Renders the host and opens find on `query` from the title field, or from
 *  `from`. */
async function openHost(query: string, props: HostProps = {}, from = title) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const tree = (next: HostProps) => (
    <QueryClientProvider client={client}>
      <Host {...next} />
    </QueryClientProvider>
  );
  const view = render(tree(props));
  act(() => from().focus());
  act(() => {
    dispatchAction("find-in-page");
  });
  const user = userEvent.setup();
  await user.type(findField(), query);
  await nextFrame();
  return {
    user,
    unmount: view.unmount,
    rerenderHost: (next: HostProps) => view.rerender(tree(next)),
  };
}

describe("find over a searchable textarea", () => {
  beforeEach(() => {
    vi.mocked(loadSettings).mockImplementation(async () =>
      structuredClone(DEFAULT_SETTINGS),
    );
    painted = [];
    setPainterForTests(() => ({
      paint: (all) => {
        painted = all.map((r) => r.toString());
      },
      clear: () => {
        painted = [];
      },
    }));
  });

  it("matches the text's own whitespace, never folded", async () => {
    const { user } = await openHost("a  b", {
      first: "a b, a  b, a\tb, a\nb, a  b",
    });
    expect(status()).toHaveTextContent("1 of 2");
    await user.keyboard("{Escape}");
    expect(selected(area("First"))).toBe("a  b");
    expect(area("First").selectionStart).toBe(5);
  });

  it("opens nothing over an empty or blank text", async () => {
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <Host first={"  \n\t\n"} second="" />
      </QueryClientProvider>,
    );
    act(() => {
      dispatchAction("find-in-page");
    });
    expect(getSnapshot().openOn).toBeNull();
  });

  it("counts two textareas in order and lands in the one holding the match", async () => {
    const { user } = await openHost("foo", {
      first: "foo one\nfoo two",
      second: "three\n  foo",
    });
    expect(status()).toHaveTextContent("1 of 3");
    await user.keyboard("{Enter}{Enter}");
    expect(status()).toHaveTextContent("3 of 3");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("search")).toBeNull();
    expect(area("Second")).toHaveFocus();
    expect(area("Second").selectionStart).toBe(8);
    expect(selected(area("Second"))).toBe("foo");
  });

  it("counts none while concealed, and again once shown", async () => {
    const { rerenderHost } = await openHost("foo");
    expect(status()).toHaveTextContent("1 of 2");
    rerenderHost({ concealed: true });
    await nextFrame();
    expect(status()).toHaveTextContent("No matches");
    rerenderHost({ concealed: false });
    await nextFrame();
    expect(status()).toHaveTextContent(/^1 of 2$/);
  });

  it("an edit under the open bar re-counts, keeps the ordinal and moves no focus or caret", async () => {
    const { user, rerenderHost } = await openHost("foo", {
      first: "foo foo foo",
    });
    await user.keyboard("{Enter}");
    expect(status()).toHaveTextContent("2 of 3");
    // Replacing a value moves the caret by itself, so the call is the evidence.
    const select = vi.spyOn(area("First"), "setSelectionRange");
    const focus = vi.spyOn(area("First"), "focus");
    rerenderHost({ first: "foo foo foo and foo" });
    await nextFrame();
    expect(status()).toHaveTextContent("2 of 4");
    expect(painted).toEqual(["foo", "foo", "foo", "foo"]);
    expect(findField()).toHaveFocus();
    expect(focus).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
  });

  it.each([
    ["Escape", false],
    ["the close button", true],
  ])(
    "%s selects the current match over the visible opener",
    async (_, button) => {
      const { user } = await openHost("foo");
      await user.keyboard("{Enter}");
      const focus = vi.spyOn(area("First"), "focus");
      if (button)
        await user.click(screen.getByRole("button", { name: "Close find" }));
      else await user.keyboard("{Escape}");
      expect(area("First")).toHaveFocus();
      expect(area("First").selectionStart).toBe(8);
      expect(selected(area("First"))).toBe("foo");
      // jsdom's focus ignores its options, so the call itself is the evidence.
      expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
    },
  );

  it("selects in a read-only textarea too", async () => {
    const { user } = await openHost("foo", { readOnly: true });
    await user.keyboard("{Escape}");
    expect(area("First")).toHaveFocus();
    expect(selected(area("First"))).toBe("foo");
  });

  it.each([
    ["no current match", "absent", landOnTextareaMatch],
    ["no landOnMatch", "foo", null],
    ["a landOnMatch that refuses", "foo", () => false],
  ])("with %s the opener takes focus back", async (_, query, land) => {
    const { user } = await openHost(query, { land });
    await user.keyboard("{Escape}");
    expect(title()).toHaveFocus();
    expect(selected(area("First"))).toBe("");
  });

  it("Escape in a field of the pane closes the bar and leaves its focus and caret", async () => {
    const land = vi.fn(landOnTextareaMatch);
    const { user } = await openHost("foo", { land });
    act(() => area("First").focus());
    area("First").setSelectionRange(5, 5);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("search")).toBeNull();
    expect(area("First")).toHaveFocus();
    expect(area("First").selectionStart).toBe(5);
    expect(area("First").selectionEnd).toBe(5);
    expect(land).not.toHaveBeenCalled();
  });

  it("Escape in a field with no match stays there too, never back to the opener", async () => {
    const { user } = await openHost("absent");
    expect(status()).toHaveTextContent("No matches");
    act(() => area("First").focus());
    area("First").setSelectionRange(5, 5);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("search")).toBeNull();
    expect(area("First")).toHaveFocus();
    expect(area("First").selectionStart).toBe(5);
    expect(area("First").selectionEnd).toBe(5);
  });

  it("the close button selects the match even with focus in a field of the pane", async () => {
    const { user } = await openHost("foo");
    act(() => title().focus());
    // fireEvent, as WebKit: a click leaves focus where it was.
    fireEvent.click(screen.getByRole("button", { name: "Close find" }));
    expect(area("First")).toHaveFocus();
    expect(selected(area("First"))).toBe("foo");
    await user.keyboard("{Escape}");
  });

  it("Escape on a button of the pane closes the bar, keeps focus there and selects nothing", async () => {
    const land = vi.fn(landOnTextareaMatch);
    const { user } = await openHost("foo", { land });
    const reset = screen.getByRole("button", { name: "Reset" });
    act(() => reset.focus());
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("search")).toBeNull();
    expect(reset).toHaveFocus();
    expect(selected(area("First"))).toBe("");
    expect(land).not.toHaveBeenCalled();
  });

  it("without landOnMatch that Escape still hands focus to the opener", async () => {
    const { user } = await openHost("foo", { land: null });
    act(() => screen.getByRole("button", { name: "Reset" }).focus());
    await user.keyboard("{Escape}");
    expect(title()).toHaveFocus();
  });

  it("a forced close asks for no landing and selects nothing", async () => {
    const land = vi.fn(landOnTextareaMatch);
    const { rerenderHost } = await openHost("foo", { land });
    rerenderHost({ land, scopeKey: "b" });
    expect(screen.queryByRole("search")).toBeNull();
    expect(land).not.toHaveBeenCalled();
    expect(screen.getByTestId("pane")).toHaveFocus();
    expect(selected(area("First"))).toBe("");
  });

  /** The offsets of the matches revealed from here on, with whether the bar
   *  still marked them and what held focus. */
  function recordReveals() {
    const seen: { at: number; painted: number; focus: Element | null }[] = [];
    vi.mocked(revealRange).mockImplementation((range) => {
      seen.push({
        at: range.startOffset,
        painted: painted.length,
        focus: document.activeElement,
      });
    });
    onTestFinished(() => void vi.mocked(revealRange).mockReset());
    return seen;
  }

  it.each([
    ["Escape", (user: User) => user.keyboard("{Escape}")],
    [
      "the close button",
      (user: User) =>
        user.click(screen.getByRole("button", { name: "Close find" })),
    ],
  ])(
    "%s shows the match it lands on, before its marks go",
    async (_, press) => {
      const { user } = await openHost("foo");
      await user.keyboard("{Enter}");
      const reveals = recordReveals();
      await press(user);
      expect(reveals).toEqual([{ at: 8, painted: 2, focus: area("First") }]);
      expect(painted).toEqual([]);
    },
  );

  it("a close that lands elsewhere, or nowhere, reveals nothing", async () => {
    const { user, rerenderHost } = await openHost("foo");
    const reveals = recordReveals();
    const reopen = () =>
      act(() => {
        dispatchAction("find-in-page");
      });
    // Escape in a field of the pane.
    act(() => area("First").focus());
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("search")).toBeNull();
    expect(reveals).toEqual([]);
    // A forced close.
    reopen();
    reveals.length = 0;
    rerenderHost({ scopeKey: "b" });
    expect(screen.queryByRole("search")).toBeNull();
    expect(reveals).toEqual([]);
    // A landing that refuses, and a host without one.
    for (const land of [() => false, null]) {
      rerenderHost({ scopeKey: "b", land });
      reopen();
      reveals.length = 0;
      act(() => findField().focus());
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("search")).toBeNull();
      expect(reveals).toEqual([]);
    }
  });

  describe("a step that scrolls the match into view", () => {
    const mirrorOf = (match: Range) =>
      match.startContainer.parentElement?.closest(
        `[${FIND_MIRROR_ATTR}]`,
      ) as HTMLElement;
    const offsets = (name: "First" | "Second" = "First") => {
      const field = area(name);
      return [field.previousElementSibling?.scrollTop, field.scrollTop];
    };

    /** Reveals put the match at `top` in its mirror from here on. */
    function revealAt(top: number) {
      vi.mocked(revealRange).mockImplementation((match) => {
        mirrorOf(match).scrollTop = top;
      });
      onTestFinished(() => void vi.mocked(revealRange).mockReset());
    }

    it("moves the textarea with it before the step returns", async () => {
      await openHost("foo");
      expect(offsets()).toEqual([0, 0]);
      revealAt(300);
      let atReturn: unknown;
      // Read inside the act: even a microtask of the step's comes later.
      act(() => {
        step(1);
        atReturn = offsets();
      });
      expect(atReturn).toEqual([300, 300]);
    });

    it("moves only the textarea that holds the match", async () => {
      await openHost("foo", { second: "foo three" });
      revealAt(300);
      act(() => step(-1));
      expect(status()).toHaveTextContent("3 of 3");
      expect(offsets("Second")).toEqual([300, 300]);
      expect(offsets("First")).toEqual([0, 0]);
    });

    it.each([
      ["longer text", "foo one\nfoo two\nand more"],
      ["shorter text", "foo one\nfoo"],
      ["text with a new start", "a new start, foo one\nfoo two"],
    ])("keeps its place when %s lands next", async (_, first) => {
      const { user, rerenderHost } = await openHost("foo");
      revealAt(300);
      await user.keyboard("{Enter}");
      rerenderHost({ first });
      expect(offsets()).toEqual([300, 300]);
    });

    it("is not undone by a textarea scroll whose event arrives after it", async () => {
      const onScroll = vi.fn();
      const { user } = await openHost("foo", { onScroll });
      revealAt(300);
      area("First").scrollTop = 700;
      await user.keyboard("{Enter}");
      fireEvent.scroll(area("First"));
      expect(offsets()).toEqual([300, 300]);
      expect(onScroll).toHaveBeenCalledTimes(1);
    });

    it("moves the textarea to where making room for the bar's row leaves the match", async () => {
      const { user } = await openHost("foo", { revealInScrollHost: true });
      revealAt(300);
      vi.mocked(wholeInView).mockReturnValue(false);
      vi.mocked(revealRangeBeside).mockImplementation((match) => {
        mirrorOf(match).scrollTop = 260;
      });
      onTestFinished(() => {
        vi.mocked(wholeInView).mockReset();
        vi.mocked(revealRangeBeside).mockReset();
      });
      await user.keyboard("{Enter}");
      expect(revealRangeBeside).toHaveBeenCalled();
      expect(offsets()).toEqual([260, 260]);
    });
  });

  it("an Enter held on Close find presses nothing it lands on, with or without landOnMatch", async () => {
    for (const land of [landOnTextareaMatch, null]) {
      const onReset = vi.fn();
      const reset = () => screen.getByRole("button", { name: "Reset" });
      const { user, unmount } = await openHost(
        land ? "absent" : "foo",
        { land, onReset },
        reset,
      );
      act(() => screen.getByRole("button", { name: "Close find" }).focus());
      await user.keyboard("{Enter>5/}");
      expect(screen.queryByRole("search")).toBeNull();
      expect(reset()).toHaveFocus();
      expect(onReset).not.toHaveBeenCalled();
      await user.keyboard("{Enter}");
      expect(onReset).toHaveBeenCalledTimes(1);
      unmount();
    }
  });

  it("an Enter held on Close find never toggles a review thread it lands on", async () => {
    const thread: ReviewThreadOut = {
      id: "T1",
      reviewId: "",
      path: "a.ts",
      line: 1,
      startLine: 0,
      side: "new",
      isResolved: false,
      isOutdated: false,
      diffHunk: "",
      comments: [],
    };
    const header = () =>
      document.querySelector<HTMLElement>("[data-thread-id]") as HTMLElement;
    const { user } = await openHost(
      "absent",
      { aside: <ReviewThreadList threads={[thread]} onQuote={noop} /> },
      header,
    );
    const toggles: MutationRecord[] = [];
    const watch = new MutationObserver((r) => void toggles.push(...r));
    onTestFinished(() => watch.disconnect());
    watch.observe(header(), { attributeFilter: ["aria-expanded"] });
    act(() => screen.getByRole("button", { name: "Close find" }).focus());
    await user.keyboard("{Enter>5/}");
    expect(screen.queryByRole("search")).toBeNull();
    expect(header()).toHaveFocus();
    expect(toggles).toHaveLength(0);
    await user.keyboard("{Enter}");
    expect(toggles).toHaveLength(1);
  });

  /** Holds the re-count's frame, replaces the text and lets the observer hear
   *  of it, so the next close finds a re-count still queued. */
  async function replaceUnderHeldFrame(
    rerenderHost: (next: HostProps) => void,
    first: string,
  ) {
    const frames = vi
      .spyOn(globalThis, "requestAnimationFrame")
      .mockImplementation(() => 0);
    onTestFinished(() => frames.mockRestore());
    rerenderHost({ first });
    await act(() => Promise.resolve());
    expect(frames).toHaveBeenCalled();
  }

  describe("in the frame before a changed text is counted again", () => {
    const three = "foo one\nfoo two\nfoo three";

    it("a step goes on from the match's new place", async () => {
      const { rerenderHost } = await openHost("foo", { first: three });
      const reveals = recordReveals();
      await replaceUnderHeldFrame(rerenderHost, `a new start, ${three}`);
      act(() => step(1));
      expect(reveals.map((r) => r.at)).toEqual([21]);
      expect(status()).toHaveTextContent("2 of 3");
    });

    it("a step over fewer matches stays among them, and over none reveals nothing", async () => {
      const { rerenderHost } = await openHost("foo", { first: three });
      act(() => step(1));
      const reveals = recordReveals();
      await replaceUnderHeldFrame(rerenderHost, "only foo");
      act(() => step(1));
      expect(reveals.map((r) => r.at)).toEqual([5]);
      expect(status()).toHaveTextContent("1 of 1");
      rerenderHost({ first: "nothing here" });
      await act(() => Promise.resolve());
      act(() => step(1));
      expect(reveals).toHaveLength(1);
      expect(getSnapshot()).toMatchObject({ count: 0, current: -1 });
    });

    it("the host's own reveal shows the match's new place", async () => {
      const { rerenderHost } = await openHost("foo", { first: three });
      act(() => step(1));
      const reveals = recordReveals();
      await replaceUnderHeldFrame(rerenderHost, `a new start, ${three}`);
      act(() => revealCurrent(getSnapshot().openOn as string));
      expect(reveals.map((r) => r.at)).toEqual([21]);
      expect(status()).toHaveTextContent("2 of 3");
    });
  });

  it("text replaced in the frame of the close: the match's new place is selected", async () => {
    const { user, rerenderHost } = await openHost("foo");
    await user.keyboard("{Enter}");
    await replaceUnderHeldFrame(
      rerenderHost,
      "a longer start, foo one, foo two",
    );
    fireEvent.keyDown(findField(), { key: "Escape" });
    expect(area("First")).toHaveFocus();
    expect(area("First").selectionStart).toBe(25);
    expect(selected(area("First"))).toBe("foo");
  });

  it("text replaced in the frame of the close by one without a match: the opener", async () => {
    const { rerenderHost } = await openHost("foo");
    await replaceUnderHeldFrame(rerenderHost, "nothing here");
    fireEvent.keyDown(findField(), { key: "Escape" });
    expect(title()).toHaveFocus();
    expect(selected(area("First"))).toBe("");
  });
});

describe("scrollTextareaToMatch", () => {
  it("moves nothing for a match in a Markdown body, a textarea beside it included", () => {
    const { container } = render(
      <div>
        <div className="markdown-body">
          <p>foo</p>
        </div>
        <Textarea defaultValue="foo" />
      </div>,
    );
    const body = container.querySelector(".markdown-body") as HTMLElement;
    const field = container.querySelector("textarea") as HTMLTextAreaElement;
    body.scrollTop = 300;
    field.scrollTop = 50;
    const match = document.createRange();
    match.selectNodeContents(body.querySelector("p") as HTMLElement);
    scrollTextareaToMatch(match);
    expect(field.scrollTop).toBe(50);
    expect(body.scrollTop).toBe(300);
  });
});

describe("landOnTextareaMatch", () => {
  function match(container: HTMLElement, start: number, end: number) {
    const range = document.createRange();
    const [node] = textNodes(layers(container).pre);
    range.setStart(node, start);
    range.setEnd(node, end);
    return range;
  }

  it("refuses while the mirror is behind the textarea, selecting no wrong slice", () => {
    const { container } = render(
      <SearchableTextarea value="foo bar" onChange={noop} />,
    );
    const { area: field } = layers(container);
    const range = match(container, 0, 3);
    // The textarea already holds newer text than the mirror drew.
    field.value = "a foo bar";
    field.setSelectionRange(9, 9);
    expect(landOnTextareaMatch(range)).toBe(false);
    expect(field).not.toHaveFocus();
    expect(field.selectionStart).toBe(9);
    // Control: the same offsets over the same words land.
    field.value = "foo bar";
    expect(landOnTextareaMatch(range)).toBe(true);
    expect(selected(field)).toBe("foo");
  });

  it("refuses a collapsed range, as a replaced text leaves, and one outside any mirror", () => {
    const { container } = render(
      <SearchableTextarea value="foo bar" onChange={noop} />,
    );
    expect(landOnTextareaMatch(match(container, 0, 0))).toBe(false);
    const prose = document.createElement("p");
    prose.textContent = "foo";
    container.append(prose);
    const range = document.createRange();
    range.selectNodeContents(prose.firstChild as Text);
    expect(landOnTextareaMatch(range)).toBe(false);
    expect(document.body).toHaveFocus();
  });
});
