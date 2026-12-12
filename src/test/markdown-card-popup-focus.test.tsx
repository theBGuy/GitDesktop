import { Popover } from "@base-ui/react/popover";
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
import { Markdown } from "@/components/markdown/markdown";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { DEFAULT_SETTINGS, loadSettings } from "@/lib/settings/api";
import { unmockedCommands } from "./setup";

// A Markdown link's preview card opens on a keyboard arrival, but never on the
// focus a popup's own focus management puts on the link (its opening focus, a
// focus return).

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

beforeEach(() => {
  // Previews off: the card renders without contacting the linked site.
  vi.mocked(loadSettings).mockResolvedValue({
    ...DEFAULT_SETTINGS,
    fetchLinkPreviews: false,
  });
});

afterEach(() => vi.restoreAllMocks());
afterAll(() => expect(unmockedCommands).toEqual([]));

const TWO_LINKS =
  "[one](https://example.com/one) and [two](https://example.com/two)";

const card = () => document.querySelector('[data-slot="hover-card-content"]');

function withClient(children: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** Two animation frames, the card's focus route being one. */
async function flushFrames() {
  for (let i = 0; i < 2; i++) {
    await act(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
    );
  }
}

/** jsdom's `:focus-visible` heuristic answers from the last key or pointer
 *  event and from earlier evaluations, not from how the browser would judge a
 *  keyboard-modality focus; this stands in for a real engine's answer, TRUE
 *  unless `visible` says otherwise. */
function stubFocusVisible(
  el: Element | typeof HTMLAnchorElement.prototype,
  visible = true,
) {
  const matches = Element.prototype.matches;
  vi.spyOn(el, "matches").mockImplementation(function (
    this: Element,
    selector: string,
  ) {
    return selector === ":focus-visible"
      ? visible
      : matches.call(this, selector);
  });
}

function links(root: ParentNode): HTMLAnchorElement[] {
  const found = Array.from(root.querySelectorAll<HTMLAnchorElement>("a[href]"));
  expect(found).toHaveLength(2);
  return found;
}

/** Its focus moved inside the popup: Base UI focuses a microtask plus one frame
 *  after the open. */
async function openedPopup() {
  const popup = await screen.findByRole("dialog");
  await waitFor(() =>
    expect(popup.contains(document.activeElement)).toBe(true),
  );
  return popup;
}

function DialogHarness({
  trigger = false,
  nestedOpen = false,
  onNestedOpenChange,
}: {
  trigger?: boolean;
  nestedOpen?: boolean;
  onNestedOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(!trigger);
  return (
    <>
      {trigger && (
        <button type="button" onClick={() => setOpen(true)}>
          Open
        </button>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle>Notes</DialogTitle>
          <Markdown>{TWO_LINKS}</Markdown>
          <button type="button">After</button>
          <Dialog
            open={nestedOpen}
            onOpenChange={(o) => onNestedOpenChange?.(o)}
          >
            <DialogContent>
              <DialogTitle>Nested</DialogTitle>
              <button type="button">Inside nested</button>
            </DialogContent>
          </Dialog>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** A dialog's body with a non-modal popover opened from a trigger after it,
 *  focus inside the popover, and every link stubbed `:focus-visible`. */
async function openPopoverInDialog() {
  const user = userEvent.setup();
  stubFocusVisible(HTMLAnchorElement.prototype);
  render(
    withClient(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Notes</DialogTitle>
          <Markdown>{TWO_LINKS}</Markdown>
          <Popover.Root>
            <Popover.Trigger>Add to project</Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner>
                <Popover.Popup aria-label="Projects">
                  <button type="button">Inside popover</button>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
        </DialogContent>
      </Dialog>,
    ),
  );
  const popup = await openedPopup();
  const [first, second] = links(popup);
  const trigger = screen.getByRole("button", { name: "Add to project" });
  await user.click(trigger);
  const inside = await screen.findByRole("button", {
    name: "Inside popover",
  });
  await waitFor(() => expect(inside).toHaveFocus());
  const guard = trigger.previousElementSibling;
  if (!(guard instanceof HTMLElement)) throw new Error("no focus guard");
  expect(guard.hasAttribute("data-base-ui-focus-guard")).toBe(true);
  return { first, second, guard };
}

describe("a preview card inside a dialog", () => {
  it("stays shut when the dialog's opening focus lands on a link (nothing focused before)", async () => {
    // jsdom keeps its last `:focus-visible` answer across a file's tests; the
    // link mounts with the dialog, so the stub covers every anchor.
    stubFocusVisible(HTMLAnchorElement.prototype);
    render(withClient(<DialogHarness />));
    const popup = await openedPopup();
    const [first] = links(popup);
    await waitFor(() => expect(first).toHaveFocus());
    expect(first.matches(":focus-visible")).toBe(true);
    await flushFrames();
    expect(card()).toBeNull();
  });

  it("stays shut when the dialog opens from a clicked trigger outside it", async () => {
    const user = userEvent.setup();
    render(withClient(<DialogHarness trigger />));
    // Measured false here, after the click's pointer history; the link only
    // exists once the dialog opens, so the stub covers every anchor.
    stubFocusVisible(HTMLAnchorElement.prototype);
    await user.click(screen.getByRole("button", { name: "Open" }));
    const popup = await openedPopup();
    const [first] = links(popup);
    await waitFor(() => expect(first).toHaveFocus());
    expect(first.matches(":focus-visible")).toBe(true);
    await flushFrames();
    expect(card()).toBeNull();
  });

  it("opens on a Tab or Shift+Tab between controls of the same dialog", async () => {
    const user = userEvent.setup();
    stubFocusVisible(HTMLAnchorElement.prototype);
    render(withClient(<DialogHarness />));
    const popup = await openedPopup();
    const [first, second] = links(popup);
    await waitFor(() => expect(first).toHaveFocus());

    await user.tab();
    expect(second).toHaveFocus();
    expect(second.matches(":focus-visible")).toBe(true);
    await waitFor(() => expect(card()).not.toBeNull());

    await user.tab();
    expect(screen.getByRole("button", { name: "After" })).toHaveFocus();
    await waitFor(() => expect(card()).toBeNull());

    await user.tab({ shift: true });
    expect(second).toHaveFocus();
    expect(second.matches(":focus-visible")).toBe(true);
    await waitFor(() => expect(card()).not.toBeNull());
  });

  it("opens when a Tab wraps through Base UI's focus guard onto the leading link", async () => {
    const user = userEvent.setup();
    render(withClient(<DialogHarness />));
    const popup = await openedPopup();
    const [first] = links(popup);
    await waitFor(() => expect(first).toHaveFocus());
    await flushFrames();
    expect(card()).toBeNull();

    const close = screen.getByRole("button", { name: "Close" });
    for (let i = 0; i < 5 && document.activeElement !== close; i++) {
      await user.tab();
    }
    expect(close).toHaveFocus();
    await waitFor(() => expect(card()).toBeNull());

    let arrivedFrom = null as EventTarget | null;
    first.addEventListener(
      "focus",
      (e) => {
        arrivedFrom = e.relatedTarget;
      },
      { capture: true },
    );
    stubFocusVisible(first);
    await user.tab();
    await waitFor(() => expect(first).toHaveFocus());
    expect(
      arrivedFrom instanceof Element &&
        arrivedFrom.hasAttribute("data-base-ui-focus-guard"),
    ).toBe(true);
    await waitFor(() => expect(card()).not.toBeNull());
  });

  it("stays shut when a nested popup's close returns focus to a link", async () => {
    const user = userEvent.setup();
    let setNested: (open: boolean) => void = () => undefined;
    function Host() {
      const [nested, setNestedState] = useState(false);
      setNested = setNestedState;
      return (
        <DialogHarness
          nestedOpen={nested}
          onNestedOpenChange={setNestedState}
        />
      );
    }
    render(withClient(<Host />));
    const popup = await openedPopup();
    const [first, second] = links(popup);
    await waitFor(() => expect(first).toHaveFocus());
    stubFocusVisible(second);
    await user.tab();
    expect(second).toHaveFocus();
    expect(second.matches(":focus-visible")).toBe(true);
    await waitFor(() => expect(card()).not.toBeNull());

    act(() => setNested(true));
    const nested = await screen.findByRole("dialog", { name: "Nested" });
    await waitFor(() =>
      expect(nested.contains(document.activeElement)).toBe(true),
    );
    await waitFor(() => expect(card()).toBeNull());

    stubFocusVisible(second);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(second).toHaveFocus());
    expect(second.matches(":focus-visible")).toBe(true);
    await flushFrames();
    expect(card()).toBeNull();
  });

  it("opens on a Shift+Tab out of a nested non-modal popover onto a link", async () => {
    const user = userEvent.setup();
    stubFocusVisible(HTMLAnchorElement.prototype);
    render(
      withClient(
        <Dialog open>
          <DialogContent>
            <DialogTitle>Notes</DialogTitle>
            <Markdown>{TWO_LINKS}</Markdown>
            <Popover.Root>
              <Popover.Trigger>Add to project</Popover.Trigger>
              <Popover.Portal>
                <Popover.Positioner>
                  <Popover.Popup aria-label="Projects">
                    <button type="button">Inside popover</button>
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>
          </DialogContent>
        </Dialog>,
      ),
    );
    const popup = await openedPopup();
    const [first, second] = links(popup);
    // The dialog's opening focus on the leading link stays shut.
    await waitFor(() => expect(first).toHaveFocus());
    await flushFrames();
    expect(card()).toBeNull();

    const trigger = screen.getByRole("button", { name: "Add to project" });
    await user.click(trigger);
    const inside = await screen.findByRole("button", {
      name: "Inside popover",
    });
    await waitFor(() => expect(inside).toHaveFocus());

    let arrivedFrom = undefined as EventTarget | null | undefined;
    second.addEventListener(
      "focus",
      (e) => {
        arrivedFrom = e.relatedTarget;
      },
      { capture: true },
    );
    // The first Shift+Tab returns to the trigger with the popover still open;
    // the second leaves through the trigger's focus guard onto the link.
    await user.tab({ shift: true });
    expect(trigger).toHaveFocus();
    expect(inside.isConnected).toBe(true);
    await user.tab({ shift: true });
    await waitFor(() => expect(second).toHaveFocus());
    // Base UI's close unmounts the focused guard before it moves focus on.
    expect(arrivedFrom).toBeNull();
    expect(screen.queryByRole("button", { name: "Inside popover" })).toBeNull();
    await waitFor(() => expect(card()).not.toBeNull());
  });

  it("opens when a screen reader's cursor lands on a popover trigger's focus guard", async () => {
    const { second, guard } = await openPopoverInDialog();
    let arrivedFrom = undefined as EventTarget | null | undefined;
    second.addEventListener(
      "focus",
      (e) => {
        arrivedFrom = e.relatedTarget;
      },
      { capture: true },
    );
    // VoiceOver's cursor focuses the guard itself (it is focusable on macOS
    // WebKit); no key is pressed.
    act(() => guard.focus());
    await waitFor(() => expect(second).toHaveFocus());
    expect(arrivedFrom).toBeNull();
    await waitFor(() => expect(card()).not.toBeNull());
  });

  it("stays shut on a later focus with no relatedTarget once a guard's focus has ended", async () => {
    const { first, second, guard } = await openPopoverInDialog();
    let arrivedFrom = undefined as EventTarget | null | undefined;
    first.addEventListener(
      "focus",
      (e) => {
        arrivedFrom = e.relatedTarget;
      },
      { capture: true },
    );
    // One task, so the guard's focus event is still the one recorded, its
    // dispatch over: the transfer lands on the second link, the blur cancels
    // that card's open, and the first link's focus comes after the dispatch.
    let transferred = false;
    act(() => {
      guard.focus();
      transferred = document.activeElement === second;
      second.blur();
      first.focus();
    });
    expect(transferred).toBe(true);
    expect(first).toHaveFocus();
    expect(arrivedFrom).toBeNull();
    expect(first.matches(":focus-visible")).toBe(true);
    await flushFrames();
    expect(card()).toBeNull();
  });
});

describe("a preview card inside a raw Base UI popover", () => {
  it("stays shut on the popover's opening focus", async () => {
    const user = userEvent.setup();
    render(
      withClient(
        <Popover.Root>
          <Popover.Trigger>Peek</Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner>
              <Popover.Popup>
                <Markdown>{TWO_LINKS}</Markdown>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>,
      ),
    );
    // Measured order-dependent here (false after a slower earlier test in this
    // file); the link only exists once the popover opens.
    stubFocusVisible(HTMLAnchorElement.prototype);
    await user.click(screen.getByRole("button", { name: "Peek" }));
    const popup = await openedPopup();
    expect(popup.getAttribute("data-slot")).toBeNull();
    const [first] = links(popup);
    await waitFor(() => expect(first).toHaveFocus());
    expect(first.matches(":focus-visible")).toBe(true);
    await flushFrames();
    expect(card()).toBeNull();
  });
});

// Body HTML keeps `role`, so a body can hold a div that claims to be a dialog.
const FAKE_HOST =
  '<div role="dialog"><a href="https://example.com/fake">inside a fake</a></div>';

describe("a body's own role=dialog markup", () => {
  it("is no host: a Tab onto its link opens the card outside any popup", async () => {
    const user = userEvent.setup();
    render(
      withClient(
        <>
          <button type="button">Before</button>
          <Markdown>{FAKE_HOST}</Markdown>
        </>,
      ),
    );
    const link = screen.getByRole("link", { name: "inside a fake" });
    expect(link.closest('[role="dialog"]')).not.toBeNull();
    stubFocusVisible(link);
    act(() => screen.getByRole("button", { name: "Before" }).focus());
    await user.tab();
    expect(link).toHaveFocus();
    expect(link.matches(":focus-visible")).toBe(true);
    await waitFor(() => expect(card()).not.toBeNull());
  });

  it("is no host inside a real dialog: Shift+Tab from its footer opens the card", async () => {
    const user = userEvent.setup();
    render(
      withClient(
        <Dialog open>
          <DialogContent>
            <DialogTitle>Notes</DialogTitle>
            <Markdown>{FAKE_HOST}</Markdown>
            <button type="button">Footer</button>
          </DialogContent>
        </Dialog>,
      ),
    );
    const link = await screen.findByRole("link", { name: "inside a fake" });
    const popup = link.closest('[data-slot="dialog-content"]');
    if (popup === null) throw new Error("no dialog popup rendered");
    await waitFor(() =>
      expect(popup.contains(document.activeElement)).toBe(true),
    );
    stubFocusVisible(link);
    const footer = screen.getByRole("button", { name: "Footer" });
    for (let i = 0; i < 3 && document.activeElement !== footer; i++) {
      await user.tab();
    }
    expect(footer).toHaveFocus();
    await waitFor(() => expect(card()).toBeNull());
    await user.tab({ shift: true });
    expect(link).toHaveFocus();
    expect(link.matches(":focus-visible")).toBe(true);
    await waitFor(() => expect(card()).not.toBeNull());
  });

  it("is no host: a script focus onto its link from outside opens the card", async () => {
    render(
      withClient(
        <>
          <button type="button">Before</button>
          <Markdown>{FAKE_HOST}</Markdown>
        </>,
      ),
    );
    const link = screen.getByRole("link", { name: "inside a fake" });
    stubFocusVisible(link);
    act(() => screen.getByRole("button", { name: "Before" }).focus());
    act(() => link.focus());
    expect(link).toHaveFocus();
    expect(link.matches(":focus-visible")).toBe(true);
    await waitFor(() => expect(card()).not.toBeNull());
  });

  it("is no host inside a real dialog: a script focus from its footer opens the card", async () => {
    render(
      withClient(
        <Dialog open>
          <DialogContent>
            <DialogTitle>Notes</DialogTitle>
            <Markdown>{FAKE_HOST}</Markdown>
            <button type="button">Footer</button>
          </DialogContent>
        </Dialog>,
      ),
    );
    const link = await screen.findByRole("link", { name: "inside a fake" });
    const popup = link.closest('[data-slot="dialog-content"]');
    if (popup === null) throw new Error("no dialog popup rendered");
    await waitFor(() =>
      expect(popup.contains(document.activeElement)).toBe(true),
    );
    const footer = screen.getByRole("button", { name: "Footer" });
    act(() => footer.focus());
    expect(footer).toHaveFocus();
    await flushFrames();
    expect(card()).toBeNull();
    stubFocusVisible(link);
    act(() => link.focus());
    expect(link).toHaveFocus();
    expect(link.matches(":focus-visible")).toBe(true);
    await waitFor(() => expect(card()).not.toBeNull());
  });
});

describe("a preview card outside any popup", () => {
  it("opens on a script focus with nothing focused before", async () => {
    render(withClient(<Markdown>{TWO_LINKS}</Markdown>));
    const [first] = links(document);
    // Measured false after the earlier tests' history in this file.
    stubFocusVisible(first);
    act(() => first.focus());
    expect(first).toHaveFocus();
    expect(first.matches(":focus-visible")).toBe(true);
    await waitFor(() => expect(card()).not.toBeNull());
  });

  it("stays shut on a focus that isn't :focus-visible", async () => {
    render(withClient(<Markdown>{TWO_LINKS}</Markdown>));
    const [first] = links(document);
    stubFocusVisible(first, false);
    act(() => first.focus());
    expect(first).toHaveFocus();
    expect(first.matches(":focus-visible")).toBe(false);
    await flushFrames();
    expect(card()).toBeNull();
  });
});
