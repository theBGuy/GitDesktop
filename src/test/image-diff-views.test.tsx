// The image panes' comparison views: when the switcher shows, what each view
// arranges, and what a view change must leave alone (the images, focus, the
// settle reports, the reader's line). jsdom lays out, decodes and blends
// nothing, so fit, clip and blend are asserted as styles, never as pixels.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  type ComponentProps,
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useModeLineAnchor } from "@/features/diff/DiffSurface";
import {
  DiffPaneHold,
  type DiffPaneHoldValue,
} from "@/features/diff/diff-pane-hold";
import { ImagePanes } from "@/features/diff/ImageDiff";
import {
  chromeWidth,
  type ImageSize,
} from "@/features/diff/image-view-geometry";
import { IMAGE_DIFF_VIEW_LABELS } from "@/features/diff/image-views";
import type { LineKeeper } from "@/features/diff/snapshot-mark";
import { TabPanel } from "@/features/repository/TabPanel";
import {
  CommandPalette,
  type PaletteOpener,
  readPaletteOpener,
} from "@/features/shortcuts/CommandPalette";
import { type FileBytes, forgeFileAtSha, gitFileBase64 } from "@/lib/git/api";
import { fileAtRevOptions } from "@/lib/git/queries";
import {
  dispatchAction,
  useAvailableActions,
  useHotkeyAction,
  useHotkeysListener,
} from "@/lib/hotkeys/hotkeys";
import {
  type AppSettings,
  IMAGE_DIFF_VIEWS,
  loadSettings,
  type SettingsPatch,
  saveSettingsPatch,
} from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import type { ImageDiffView } from "@/lib/settings/image-diff-view";
import { settingsKeys } from "@/lib/settings/queries";
import { toastError } from "@/lib/toast";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeFileAtSha: vi.fn(),
  gitFileBase64: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsPatch: vi.fn(),
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));

// `isMac` is read once at import, and jsdom's empty platform makes it false.
const platform = vi.hoisted(() => ({ mac: false }));
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isMac() {
    return platform.mac;
  },
}));

type Side = FileBytes | null | "fails" | "pends";
/** Each side's answer, by the rev it is read at ("" = the working tree). */
let sides: Record<string, Side> = {};
let stored: AppSettings;

const OLD_SHA = "a".repeat(40);
const NEW_SHA = "b".repeat(40);
const NEW2_SHA = "c".repeat(40);

const image = (text: string, size: number | null = 2048): FileBytes => ({
  base64: btoa(text),
  mime: "image/png",
  tooLarge: false,
  size,
});
const refused: FileBytes = {
  base64: null,
  mime: null,
  tooLarge: true,
  size: null,
};

async function answer(rev: string | null): Promise<FileBytes | null> {
  const side = sides[rev ?? ""] ?? null;
  if (side === "pends") return new Promise(() => undefined);
  if (side === "fails") throw new Error("no such object");
  return side;
}

beforeEach(() => {
  platform.mac = false;
  sides = { OLD: image("old"), NEW: image("new") };
  stored = structuredClone(DEFAULT_SETTINGS);
  vi.mocked(gitFileBase64).mockImplementation((_repo, rev) => answer(rev));
  vi.mocked(forgeFileAtSha).mockImplementation((_repo, sha) => answer(sha));
  vi.mocked(loadSettings).mockImplementation(async () => stored);
  vi.mocked(saveSettingsPatch)
    .mockReset()
    .mockImplementation(async (patch: SettingsPatch) => {
      stored = { ...stored, ...patch } as AppSettings;
      return stored;
    });
  vi.mocked(toastError).mockClear();
});

// jsdom has no pointer capture: a stand-in that holds one until released, by
// the element that took it.
const captured = new Map<number, Element>();
beforeEach(() => {
  captured.clear();
  Object.assign(HTMLElement.prototype, {
    setPointerCapture(this: Element, id: number) {
      captured.set(id, this);
    },
    hasPointerCapture(this: Element, id: number) {
      return captured.get(id) === this;
    },
  });
});
afterEach(() => {
  for (const name of ["setPointerCapture", "hasPointerCapture"])
    Reflect.deleteProperty(HTMLElement.prototype, name);
});

// jsdom gives no element a layout box: each image has one outside a hidden tab.
beforeEach(() => {
  Object.defineProperty(HTMLImageElement.prototype, "getClientRects", {
    configurable: true,
    value(this: HTMLElement) {
      return this.closest('[style*="display: none"]') ? [] : [{}];
    },
  });
});
afterEach(() => {
  Reflect.deleteProperty(HTMLImageElement.prototype, "getClientRects");
});

// jsdom's parser drops a conic gradient: keep what React writes beside it.
const GRADIENT = "--test-background-image";
const styles = Object.getPrototypeOf(document.createElement("p").style);
const backgroundImage = Object.getOwnPropertyDescriptor(
  styles,
  "backgroundImage",
);
beforeEach(() => {
  Object.defineProperty(styles, "backgroundImage", {
    configurable: true,
    set(this: CSSStyleDeclaration, value: string) {
      this.setProperty(GRADIENT, value);
    },
  });
});
afterEach(() => {
  if (backgroundImage)
    Object.defineProperty(styles, "backgroundImage", backgroundImage);
});

type Props = Partial<ComponentProps<typeof ImagePanes>>;
interface Opts {
  view?: ImageDiffView;
  settings?: Partial<AppSettings>;
  props?: Props;
  hold?: Partial<DiffPaneHoldValue>;
  beside?: ReactNode;
}

const LOCAL: Props = { revs: { old: "OLD", new: "NEW" } };
const FORGE: Props = {
  revs: { old: OLD_SHA, new: NEW_SHA },
  forgePatch: { source: { lens: "origin" } },
};

function mount({ view, settings, props, hold, beside }: Opts = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  stored = {
    ...stored,
    ...settings,
    imageDiffView: view ?? "side-by-side",
  };
  client.setQueryData(settingsKeys.settings, stored);
  const reports: boolean[] = [];
  // One object: a new one per render would re-report every gate.
  const value: DiffPaneHoldValue = {
    interactive: true,
    phase: "shown",
    reportSettled: (settled) => {
      reports.push(settled);
      return () => undefined;
    },
    ...hold,
  };
  const ui = (p: Props) => (
    <QueryClientProvider client={client}>
      <DiffPaneHold.Provider value={value}>
        <ImagePanes
          repoPath="/repo"
          filePath="a.png"
          oldPath="a.png"
          revs={{ old: "OLD", new: "NEW" }}
          {...p}
        />
      </DiffPaneHold.Provider>
      {beside}
    </QueryClientProvider>
  );
  const pane = render(ui({ ...LOCAL, ...props }));
  return {
    ...pane,
    client,
    reports,
    root: () => pane.container.querySelector<HTMLElement>('[tabindex="-1"]'),
    update: (p: Props) => pane.rerender(ui({ ...LOCAL, ...props, ...p })),
    /** The stored view changes behind the panes (a re-read of the settings). */
    storeView: (next: ImageDiffView) =>
      act(async () => {
        stored = { ...stored, imageDiffView: next };
        client.setQueryData(settingsKeys.settings, stored);
        // react-query tells its observers in a later task.
        await new Promise((resolve) => setTimeout(resolve, 0));
      }),
  };
}

const img = (alt: string) => screen.getByAltText<HTMLImageElement>(alt);
/** The height each picture's box was held at whenever its own width was read. */
const heldAt: string[] = [];
beforeEach(() => {
  heldAt.length = 0;
});
/** jsdom never decodes: stand in the natural size and the width the picture
 *  lays out at by itself (none, as an SVG with only a `viewBox`), then fire
 *  `load`. A width it is given, or an overlaid view's box, answers instead. */
function measure(node: HTMLElement, w: number, h: number, alone = w) {
  const box = node.parentElement as HTMLElement;
  Object.defineProperty(box, "offsetHeight", { configurable: true, value: 88 });
  Object.defineProperty(node, "offsetWidth", {
    configurable: true,
    get() {
      if (node.getClientRects().length === 0) return 0;
      const given =
        node.style.width !== "" || node.classList.contains("size-full");
      if (given) return 77;
      heldAt.push(box.style.minHeight);
      return alone;
    },
  });
  Object.defineProperty(node, "naturalWidth", { configurable: true, value: w });
  Object.defineProperty(node, "naturalHeight", {
    configurable: true,
    value: h,
  });
  fireEvent.load(node);
}
/** Width and height, then the width it lays out at alone when that differs. */
type Pair = [number, number, number?];
/** What a browser sends for a move with the primary button held. */
const HELD_MOVE = { pointerId: 1, isPrimary: true, button: -1, buttons: 1 };

/** Mounts a pair and measures both sides. */
async function onScreen(
  opts: Opts & { sizes?: { old?: Pair; new?: Pair } } = {},
) {
  const pane = mount(opts);
  await screen.findByAltText("Old");
  measure(img("Old"), ...(opts.sizes?.old ?? [100, 50]));
  measure(img("New"), ...(opts.sizes?.new ?? [100, 50]));
  return pane;
}

const switcher = () => screen.queryByRole("radiogroup", { name: "Image view" });
const radio = (name: string) => screen.getByRole("radio", { name });
const checkedView = () =>
  screen.getByRole("radio", { checked: true }).textContent;
const slider = () => screen.queryByRole<HTMLInputElement>("slider");
const openers = () =>
  screen.queryAllByRole("button", { name: /^View .* image fullscreen$/ });
/** The frame of an overlaid view: what holds both sides' layers. */
const frameOf = (alt: string) =>
  img(alt).closest("figure")?.parentElement as HTMLElement;
const position = () =>
  Number(frameOf("Old").style.getPropertyValue("--image-view-position"));
/** Whether a node sits in the unpainted stage: clipped away and inert, always
 *  both or neither. */
function hidden(node: Element | null) {
  const inert = node?.closest("[inert]") ?? null;
  const clipped = node?.closest('[class~="[clip-path:inset(50%)]"]') ?? null;
  expect(clipped).toBe(inert);
  return inert !== null;
}
const hiddenAt = (alt: string) => hidden(screen.queryByAltText(alt));
/** A side's full-frame layer in an overlaid view, and its image's box. */
const layerAt = (alt: string) => img(alt).closest("figure") as HTMLElement;
const boxAt = (alt: string) => img(alt).parentElement as HTMLElement;
/** The width of a frame's captions and slider, spelled as jsdom keeps it. */
function chromeAt(frame: ImageSize) {
  const { style } = document.createElement("p");
  style.width = chromeWidth(frame);
  expect(style.width).toContain("24rem");
  return style.width;
}
/** Lays an overlaid frame out, which jsdom doesn't. */
const layOut = (left: number, width: number) =>
  vi
    .spyOn(frameOf("New"), "getBoundingClientRect")
    .mockReturnValue({ left, width } as DOMRect);
const flush = () => act(async () => undefined);
const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));

describe("the image view switcher", () => {
  it("shows above the images once both have measured, over today's Side by side", async () => {
    const pane = mount();
    await screen.findByAltText("Old");
    measure(img("Old"), 1280, 720);
    expect(switcher()).toBeNull();
    measure(img("New"), 640, 480);
    expect(switcher()).not.toBeNull();
    expect(
      screen.getAllByRole("radio").map((node) => node.textContent),
    ).toEqual(["Side by side", "Swipe", "Onion skin", "Difference"]);
    // Forced colors drop the background and the ring: a bar, placed in the
    // option, marks the checked one, and an outline the focused one.
    for (const node of screen.getAllByRole("radio"))
      for (const name of [
        "relative",
        "forced-colors:data-[state=on]:after:absolute",
        "forced-colors:data-[state=on]:after:inset-x-1.5",
        "forced-colors:data-[state=on]:after:bottom-0.5",
        "forced-colors:data-[state=on]:after:border-b-2",
        "forced-colors:focus-visible:outline-2",
        "forced-colors:focus-visible:outline-solid",
      ])
        expect(node.classList).toContain(name);
    expect(checkedView()).toBe("Side by side");
    expect(screen.getByText("1280 × 720 · 2.0 KB").tagName).toBe("P");
    expect(openers().map((node) => node.tabIndex)).toEqual([0, 0]);
    expect(slider()).toBeNull();
    expect(switcher()?.compareDocumentPosition(img("Old")) ?? 0).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(pane.root()?.contains(switcher())).toBe(true);
  });

  it("holds the pair's first read in an empty, unpadded root", async () => {
    sides = { OLD: "pends", NEW: image("new") };
    const pane = mount({ view: "swipe", beside: <Listed /> });
    await flush();
    expect(pane.root()?.childElementCount).toBe(0);
    expect(pane.root()?.className).not.toContain("p-6");
    expect(pane.root()?.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByTestId("listed").textContent).toBe("no");
  });

  it.each<[string, () => void]>([
    ["is refused", () => Object.assign(sides, { OLD: refused })],
    ["doesn't exist", () => Object.assign(sides, { OLD: null })],
    ["fails to read", () => Object.assign(sides, { OLD: "fails" })],
  ])("keeps today's layout when a side %s", async (_, arrange) => {
    arrange();
    mount({ view: "onion-skin" });
    // A failed read retries once first, a second later.
    const side = await screen.findByAltText(/New|Added/, {}, { timeout: 5000 });
    measure(side, 100, 50);
    await settle();
    expect(switcher()).toBeNull();
    expect(slider()).toBeNull();
    expect(screen.getByText("100 × 50 · 2.0 KB").tagName).toBe("P");
    expect(openers()).toHaveLength(1);
  });

  it.each<[string, Pair]>([
    ["width", [0, 50]],
    ["height", [100, 0]],
  ])("keeps today's layout when a side reports no %s", async (_, old) => {
    await onScreen({ view: "swipe", sizes: { old } });
    expect(switcher()).toBeNull();
    expect(openers()).toHaveLength(2);
  });

  it("keeps today's layout when a side fails to decode", async () => {
    mount({ view: "swipe" });
    await screen.findByAltText("Old");
    fireEvent.error(img("Old"));
    measure(img("New"), 100, 50);
    expect(switcher()).toBeNull();
    expect(openers()).toHaveLength(2);
  });

  it("waits for the settings, which a pick would otherwise write nothing to", async () => {
    vi.mocked(loadSettings).mockReturnValue(new Promise(() => undefined));
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <ImagePanes
          repoPath="/repo"
          filePath="a.png"
          oldPath="a.png"
          revs={{ old: "OLD", new: "NEW" }}
        />
      </QueryClientProvider>,
    );
    await screen.findByAltText("Old");
    measure(img("Old"), 10, 10);
    measure(img("New"), 10, 10);
    expect(switcher()).toBeNull();
    act(() => {
      client.setQueryData(settingsKeys.settings, {
        ...DEFAULT_SETTINGS,
        imageDiffView: "difference",
      });
    });
    await waitFor(() => expect(switcher()).not.toBeNull());
    expect(checkedView()).toBe("Difference");
  });

  it("is one tab stop on the checked view, marked for the shared look", async () => {
    await onScreen({ view: "onion-skin" });
    const radios = screen.getAllByRole("radio");
    expect(radios.map((node) => node.getAttribute("aria-checked"))).toEqual([
      "false",
      "false",
      "true",
      "false",
    ]);
    expect(radios.map((node) => node.dataset.state)).toEqual([
      "off",
      "off",
      "on",
      "off",
    ]);
    expect(radios.map((node) => node.tabIndex)).toEqual([-1, -1, 0, -1]);
    const user = userEvent.setup();
    await user.tab();
    expect(document.activeElement).toBe(radio("Onion skin"));
    await user.tab();
    expect(document.activeElement).toBe(slider());
  });

  it("picks with the arrow keys at once, wrapping, focus following", async () => {
    await onScreen();
    const user = userEvent.setup();
    await user.tab();
    for (const [key, name] of [
      ["{ArrowRight}", "Swipe"],
      ["{ArrowDown}", "Onion skin"],
      ["{ArrowRight}", "Difference"],
      ["{ArrowRight}", "Side by side"],
      ["{ArrowLeft}", "Difference"],
      ["{ArrowUp}", "Onion skin"],
    ]) {
      await user.keyboard(key);
      expect(checkedView()).toBe(name);
      expect(document.activeElement).toBe(radio(name));
    }
    await waitFor(() => expect(stored.imageDiffView).toBe("onion-skin"));
  });

  it("counts two arrow presses that land before a render", async () => {
    await onScreen();
    const at = radio("Side by side");
    act(() => at.focus());
    act(() => {
      fireEvent.keyDown(at, { key: "ArrowRight" });
      fireEvent.keyDown(at, { key: "ArrowRight" });
    });
    await waitFor(() => expect(checkedView()).toBe("Onion skin"));
    expect(document.activeElement).toBe(radio("Onion skin"));
  });

  it("keeps focus on the checked option when an arrow's save fails at once", async () => {
    await onScreen();
    vi.mocked(saveSettingsPatch).mockRejectedValueOnce(new Error("disk full"));
    const at = radio("Side by side");
    act(() => at.focus());
    fireEvent.keyDown(at, { key: "ArrowRight" });
    // Never on an option that isn't checked, whatever has rendered by now.
    expect(document.activeElement?.getAttribute("aria-checked")).toBe("true");
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    await settle();
    expect(checkedView()).toBe("Side by side");
    expect(document.activeElement).toBe(at);
  });

  it("prevents a held arrow and moves nothing, and leaves a chorded one alone", async () => {
    await onScreen();
    const at = radio("Side by side");
    act(() => at.focus());
    // fireEvent answers false once a handler prevented the event.
    expect(fireEvent.keyDown(at, { key: "ArrowRight", repeat: true })).toBe(
      false,
    );
    expect(fireEvent.keyDown(at, { key: "ArrowRight", altKey: true })).toBe(
      true,
    );
    const user = userEvent.setup();
    for (const mod of ["Alt", "Control", "Meta"])
      await user.keyboard(`{${mod}>}{ArrowRight}{/${mod}}`);
    expect(fireEvent.keyDown(at, { key: "a" })).toBe(true);
    expect(checkedView()).toBe("Side by side");
    expect(saveSettingsPatch).not.toHaveBeenCalled();
  });

  it("leaves an input method's keys alone", async () => {
    await onScreen();
    const at = radio("Side by side");
    act(() => at.focus());
    for (const init of [{ isComposing: true }, { keyCode: 229 }])
      expect(fireEvent.keyDown(at, { key: "ArrowRight", ...init })).toBe(true);
    expect(checkedView()).toBe("Side by side");
    expect(document.activeElement).toBe(at);
  });

  it("puts focus on a clicked option itself, which WebKit doesn't", async () => {
    await onScreen();
    // A bare click event moves no focus of its own.
    fireEvent.click(radio("Swipe"));
    expect(document.activeElement).toBe(radio("Swipe"));
    await waitFor(() => expect(checkedView()).toBe("Swipe"));
  });

  it("picks on a click, and writes nothing for the view already on", async () => {
    await onScreen();
    fireEvent.click(radio("Side by side"));
    await flush();
    expect(saveSettingsPatch).not.toHaveBeenCalled();
    fireEvent.click(radio("Difference"));
    await waitFor(() => expect(checkedView()).toBe("Difference"));
    expect(vi.mocked(saveSettingsPatch).mock.calls).toEqual([
      [{ imageDiffView: "difference" }],
    ]);
  });

  it("leaves a bare arrow to an enabled action it is bound to, and only then", async () => {
    // The step action is enabled while the switcher shows; nothing registers
    // the other one.
    await onScreen({
      settings: {
        hotkeys: {
          "switch-image-view": "right",
          "toggle-hide-whitespace": "left",
        },
      },
    });
    const at = radio("Side by side");
    act(() => at.focus());
    expect(fireEvent.keyDown(at, { key: "ArrowRight" })).toBe(true);
    expect(checkedView()).toBe("Side by side");
    expect(fireEvent.keyDown(at, { key: "ArrowLeft" })).toBe(false);
    await waitFor(() => expect(checkedView()).toBe("Difference"));
  });

  it("leaves a shifted arrow to the action bound to it, and steps on the bare one", async () => {
    await onScreen({
      settings: { hotkeys: { "switch-image-view": "shift+right" } },
    });
    const at = radio("Side by side");
    act(() => at.focus());
    const shifted = { key: "ArrowRight", shiftKey: true };
    expect(fireEvent.keyDown(at, shifted)).toBe(true);
    expect(checkedView()).toBe("Side by side");
    expect(fireEvent.keyDown(at, { key: "ArrowRight" })).toBe(false);
    await waitFor(() => expect(checkedView()).toBe("Swipe"));
  });

  it("returns to the saved view with a toast when a pick can't be saved", async () => {
    await onScreen();
    vi.mocked(saveSettingsPatch).mockRejectedValueOnce(new Error("disk full"));
    fireEvent.click(radio("Swipe"));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(checkedView()).toBe("Side by side"));
    expect(slider()).toBeNull();
  });
});

describe("a pair's first paint", () => {
  it.each(["side-by-side", "swipe"] as const)(
    "waits for both images, then comes with the switcher in %s",
    async (view) => {
      // The keeper restores in the commit that re-lays the panes, so it sees
      // what that commit drew.
      const seen: string[] = [];
      const restore = () =>
        void seen.push(
          `${hiddenAt("New") ? "hidden" : "shown"}, ${switcher() ? "switcher" : "none"}`,
        );
      const lineKeeper = { current: { read: () => undefined, restore } };
      const pane = mount({ view, props: { lineKeeper } });
      await screen.findByAltText("Old");
      const nodes = [img("Old"), img("New")];
      expect(hiddenAt("Old")).toBe(true);
      measure(img("Old"), 100, 50);
      expect(hiddenAt("Old")).toBe(true);
      expect(hiddenAt("New")).toBe(true);
      expect(pane.reports.at(-1)).toBe(false);
      // On the root: the stage itself is inert.
      expect(pane.root()?.getAttribute("aria-busy")).toBe("true");
      expect(hidden(pane.root())).toBe(false);
      seen.length = 0;
      measure(img("New"), 100, 50);
      expect(seen).toEqual(["shown, switcher"]);
      expect(hiddenAt("New")).toBe(false);
      expect(img("New").closest("[inert]")).toBeNull();
      expect(pane.root()?.getAttribute("aria-busy")).toBeNull();
      expect(checkedView()).toBe(view === "swipe" ? "Swipe" : "Side by side");
      expect(img("Old")).toBe(nodes[0]);
      expect(img("New")).toBe(nodes[1]);
      expect(pane.reports.at(-1)).toBe(true);
    },
  );

  it("doesn't wait for a side that failed to decode", async () => {
    mount();
    await screen.findByAltText("Old");
    fireEvent.error(img("Old"));
    expect(hiddenAt("New")).toBe(true);
    measure(img("New"), 100, 50);
    expect(hiddenAt("New")).toBe(false);
    expect(hiddenAt("Old")).toBe(false);
  });

  it.each([
    ["Old", "New"],
    ["New", "Old"],
  ])(
    "comes without a switcher when %s and then %s fail to decode",
    async (first, then) => {
      const pane = mount();
      await screen.findByAltText("Old");
      fireEvent.error(img(first));
      expect(hiddenAt("Old")).toBe(true);
      expect(pane.reports.at(-1)).toBe(false);
      fireEvent.error(img(then));
      expect(hiddenAt("Old")).toBe(false);
      expect(pane.root()?.getAttribute("aria-busy")).toBeNull();
      expect(pane.reports.at(-1)).toBe(true);
      expect(switcher()).toBeNull();
    },
  );

  it.each<[string, Side]>([
    ["was refused", refused],
    ["failed to read", "fails"],
    ["doesn't exist", null],
  ])("waits only for the other side when one %s", async (_, side) => {
    sides = { OLD: side, NEW: image("new") };
    mount();
    const node = await screen.findByAltText(/New|Added/, {}, { timeout: 5000 });
    expect(hidden(node)).toBe(true);
    measure(node, 100, 50);
    expect(hidden(node)).toBe(false);
  });

  it("shows a pair with no image to wait for at once", async () => {
    sides = { OLD: refused, NEW: refused };
    mount();
    const [line] = await screen.findAllByText("Too large to preview");
    expect(hidden(line)).toBe(false);
  });

  it("happens once: a side that leaves and comes back never hides the pair", async () => {
    sides = { OLD: image("old"), "": image("new") };
    const revs = { old: "OLD", new: null };
    const pane = await onScreen({ props: { revs } });
    const { queryKey } = fileAtRevOptions("/repo", null, "a.png");
    // Gone and back, the image is a new one that has not measured.
    act(() => void pane.client.setQueryData(queryKey, null));
    expect(hidden(await screen.findByAltText("Deleted"))).toBe(false);
    act(() => void pane.client.setQueryData(queryKey, image("again")));
    await screen.findByAltText("New");
    expect(hiddenAt("New")).toBe(false);
  });

  it("happens once per file for a pull request, whose new pair stays on screen", async () => {
    sides = {
      [OLD_SHA]: image("old"),
      [NEW_SHA]: image("new"),
      [NEW2_SHA]: image("newer"),
    };
    const pane = await onScreen({ props: FORGE });
    pane.update({ ...FORGE, revs: { old: OLD_SHA, new: NEW2_SHA } });
    await waitFor(() => expect(img("New").src).toContain(btoa("newer")));
    // Unmeasured: the settle report waits again, the paint doesn't.
    expect(pane.reports.at(-1)).toBe(false);
    expect(hiddenAt("New")).toBe(false);
    pane.update({ ...FORGE, filePath: "b.png", oldPath: "b.png" });
    await waitFor(() => expect(hiddenAt("New")).toBe(true));
  });

  it("waits for new bytes that land during a pull request's first load as the other side leaves", async () => {
    sides = {
      [OLD_SHA]: image("old"),
      [NEW_SHA]: image("new"),
      [NEW2_SHA]: image("newer"),
    };
    const pane = mount({ props: FORGE });
    await screen.findByAltText("Old");
    measure(img("Old"), 100, 50);
    // The next pair replaces Old's bytes and has no New to wait for.
    pane.update({ ...FORGE, revs: { old: NEW2_SHA, new: "d".repeat(40) } });
    const node = await screen.findByAltText<HTMLImageElement>("Deleted");
    expect(node.src).toContain(btoa("newer"));
    expect(hidden(node)).toBe(true);
    expect(pane.root()?.getAttribute("aria-busy")).toBe("true");
    expect(pane.reports.at(-1)).toBe(false);
    measure(node, 100, 50);
    expect(hidden(node)).toBe(false);
    expect(pane.root()?.getAttribute("aria-busy")).toBeNull();
    expect(pane.reports.at(-1)).toBe(true);
  });

  it("comes before the switcher when new bytes land during a pull request's first load", async () => {
    sides = {
      [OLD_SHA]: image("old"),
      [NEW_SHA]: image("new"),
      [NEW2_SHA]: image("newer"),
    };
    const pane = mount({ view: "swipe", props: FORGE, beside: <Listed /> });
    await screen.findByAltText("Old");
    measure(img("Old"), 100, 50);
    pane.update({ ...FORGE, revs: { old: NEW2_SHA, new: NEW_SHA } });
    await waitFor(() => expect(img("Old").src).toContain(btoa("newer")));
    // Both sides have measured once, but Old's new bytes haven't.
    measure(img("New"), 100, 50);
    expect(hiddenAt("New")).toBe(true);
    expect(switcher()).toBeNull();
    expect(listed()).toBe("no");
    measure(img("Old"), 100, 50);
    expect(hiddenAt("New")).toBe(false);
    expect(checkedView()).toBe("Swipe");
    expect(listed()).toBe("yes");
  });

  it("isn't undone by a Retry of one side, though the settle report is", async () => {
    sides = { OLD: "fails", NEW: image("new") };
    const pane = mount();
    measure(await screen.findByAltText("New", {}, { timeout: 5000 }), 100, 50);
    expect(pane.reports.at(-1)).toBe(true);
    sides.OLD = "pends";
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull(),
    );
    expect(hiddenAt("New")).toBe(false);
    expect(pane.reports.at(-1)).toBe(false);
  });

  it("isn't undone by the image a Retry brings in", async () => {
    sides = { OLD: "fails", NEW: image("new") };
    mount();
    measure(await screen.findByAltText("New", {}, { timeout: 5000 }), 100, 50);
    sides.OLD = image("old");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByAltText("Old");
    expect(hiddenAt("Old")).toBe(false);
  });
});

/** The panes in the app's tab, over a cache that already holds both files'
 *  bytes: a hidden tab reads nothing. */
function inTab(active: boolean) {
  const client = new QueryClient();
  client.setQueryData(settingsKeys.settings, DEFAULT_SETTINGS);
  for (const path of ["a.png", "b.png"])
    for (const rev of ["OLD", "NEW"])
      client.setQueryData(
        fileAtRevOptions("/repo", rev, path).queryKey,
        image(rev.toLowerCase()),
      );
  const reports: boolean[] = [];
  const hold: DiffPaneHoldValue = {
    interactive: true,
    phase: "shown",
    reportSettled: (settled) => {
      reports.push(settled);
      return () => undefined;
    },
  };
  const ui = (shown: boolean, path: string) => (
    <QueryClientProvider client={client}>
      <TabPanel active={shown}>
        <DiffPaneHold.Provider value={hold}>
          <ImagePanes
            repoPath="/repo"
            filePath={path}
            oldPath={path}
            revs={{ old: "OLD", new: "NEW" }}
          />
        </DiffPaneHold.Provider>
      </TabPanel>
    </QueryClientProvider>
  );
  const pane = render(ui(active, "a.png"));
  return {
    reports,
    show: (shown: boolean, path = "a.png") =>
      act(async () => pane.rerender(ui(shown, path))),
  };
}

describe("a pair in a tab that is hidden", () => {
  /** An image that finished before React committed it: its event is gone, and
   *  only being sent its source again fires another. Records those. */
  function unheard(alt: string, answers: (node: HTMLImageElement) => void) {
    const node = img(alt);
    const src = node.getAttribute("src");
    const sent: string[] = [];
    Object.defineProperty(node, "complete", { value: true });
    Object.defineProperty(node, "src", {
      get: () => src,
      set(next: string) {
        sent.push(next);
        setTimeout(() => answers(node), 0);
      },
    });
    return { sent, src };
  }

  it.each([
    ["mounted", "a.png"],
    ["changed", "b.png"],
  ])(
    "shows once the tab does, after it was %s there and loaded unheard",
    async (_, path) => {
      const tab = inTab(path === "b.png");
      if (path === "b.png") {
        measure(img("Old"), 10, 10);
        measure(img("New"), 10, 10);
        await tab.show(false);
        await tab.show(false, path);
      }
      const pair = ["Old", "New"].map((alt) =>
        unheard(alt, (node) => measure(node, 100, 50)),
      );
      expect(hiddenAt("New")).toBe(true);
      await tab.show(true, path);
      await settle();
      expect(hiddenAt("New")).toBe(false);
      expect(switcher()).not.toBeNull();
      expect(screen.getAllByText("100 × 50 · 2.0 KB")).toHaveLength(2);
      for (const { sent, src } of pair) expect(sent).toEqual([src]);
      // Answered: never sent again.
      await tab.show(false, path);
      await tab.show(true, path);
      await settle();
      for (const { sent } of pair) expect(sent).toHaveLength(1);
    },
  );

  it("shows with a side that failed to decode unheard, which isn't sent twice", async () => {
    const tab = inTab(false);
    const old = unheard("Old", (node) => void fireEvent.error(node));
    unheard("New", (node) => measure(node, 100, 50));
    await tab.show(true);
    await settle();
    expect(hiddenAt("New")).toBe(false);
    expect(switcher()).toBeNull();
    await tab.show(false);
    await tab.show(true);
    await settle();
    expect(old.sent).toHaveLength(1);
  });

  it("is painted when it is shown after loads that arrived there", async () => {
    const tab = inTab(false);
    measure(img("Old"), 100, 50);
    measure(img("New"), 100, 50);
    await tab.show(true);
    expect(hiddenAt("New")).toBe(false);
    expect(switcher()).not.toBeNull();
  });

  it("gives a width once shown only to the picture that needs one", async () => {
    const tab = inTab(false);
    measure(img("Old"), 225, 150, 0);
    measure(img("New"), 300, 800, 272);
    await tab.show(true);
    expect(img("Old").style.width).toBe("min(225px, 90vh)");
    expect(img("New").style.width).toBe("");
  });
});

describe("a pair whose images don't report", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const pass = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));

  it("is painted after a second as it is, not settled", async () => {
    const { reports } = inTab(true);
    await pass(999);
    expect(hiddenAt("New")).toBe(true);
    await pass(1);
    expect(hiddenAt("New")).toBe(false);
    expect(switcher()).toBeNull();
    expect(reports).not.toContain(true);
    // The sizes still bring the rest.
    measure(img("Old"), 100, 50);
    measure(img("New"), 100, 50);
    expect(switcher()).not.toBeNull();
    expect(reports.at(-1)).toBe(true);
  });

  it("ends the wait with the reports, when they come in time", async () => {
    const set = vi.spyOn(window, "setTimeout");
    const clear = vi.spyOn(window, "clearTimeout");
    try {
      inTab(true);
      const at = set.mock.calls.findIndex(([, ms]) => ms === 1000);
      const limit = set.mock.results[at]?.value;
      expect(limit).toBeDefined();
      await pass(500);
      measure(img("Old"), 100, 50);
      expect(clear).not.toHaveBeenCalledWith(limit);
      measure(img("New"), 100, 50);
      expect(clear).toHaveBeenCalledWith(limit);
      expect(set.mock.calls.filter(([, ms]) => ms === 1000)).toHaveLength(1);
    } finally {
      set.mockRestore();
      clear.mockRestore();
    }
  });

  it.each([
    [
      "another file",
      (tab: ReturnType<typeof inTab>) => tab.show(true, "b.png"),
    ],
    [
      "a hide",
      async (tab: ReturnType<typeof inTab>) => {
        await tab.show(false);
        await pass(5000);
        await tab.show(true);
      },
    ],
  ])("starts the wait anew after %s", async (_, change) => {
    const tab = inTab(true);
    await pass(900);
    await change(tab);
    expect(hiddenAt("New")).toBe(true);
    await pass(999);
    expect(hiddenAt("New")).toBe(true);
    await pass(1);
    expect(hiddenAt("New")).toBe(false);
  });
});

describe("the overlaid views", () => {
  it.each(["swipe", "onion-skin", "difference"] as const)(
    "%s lays both images in one frame at one scale, with captions and no opener",
    async (view) => {
      await onScreen({ view, sizes: { old: [16, 16], new: [1024, 768] } });
      const frame = frameOf("Old");
      expect(frameOf("New")).toBe(frame);
      expect(frame.style.aspectRatio).toBe("1024 / 768");
      expect(frame.style.width).toBe("min(100% - 2px, 1024px, 80vh)");
      // The layers and the line are placed in it.
      expect(frame.classList).toContain("relative");
      // Its border sits outside the width above, which the images are fitted to.
      expect(frame.classList).toContain("box-content");
      for (const alt of ["Old", "New"]) {
        for (const name of ["absolute", "inset-0"])
          expect(layerAt(alt).classList).toContain(name);
        for (const name of ["absolute", "top-0", "left-0"])
          expect(boxAt(alt).classList).toContain(name);
      }
      // Each image fills its box, which holds the scale.
      for (const alt of ["Old", "New"])
        expect(img(alt).classList).toContain("size-full");
      const box = (alt: string) => {
        const { width, height } = boxAt(alt).style;
        expect([width, height].every((n) => n.endsWith("%"))).toBe(true);
        return [Number.parseFloat(width), Number.parseFloat(height)];
      };
      expect(box("Old")[0]).toBeCloseTo((100 * 16) / 1024);
      expect(box("Old")[1]).toBeCloseTo((100 * 16) / 768);
      expect(box("New")).toEqual([100, 100]);
      // Each label and its size share one caption, Old's first.
      const caption = (text: string) => screen.getByText(text).parentElement;
      const [old, next] = [
        caption("16 × 16 · 2.0 KB"),
        caption("1024 × 768 · 2.0 KB"),
      ];
      expect(old?.textContent).toMatch(/^Old16 × 16/);
      expect(next?.textContent).toMatch(/^New1024 × 768/);
      expect(old?.nextElementSibling).toBe(next);
      expect(old?.parentElement?.style.width).toBe(
        chromeAt({ w: 1024, h: 768 }),
      );
      expect(openers()).toHaveLength(0);
      fireEvent.click(img("New"));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(img("Old").getAttribute("draggable")).toBe("false");
    },
  );

  it.each<[string, Pair, Pair]>([
    ["wider", [1024, 768], [16, 900]],
    ["taller", [16, 900], [1024, 768]],
  ])("fits the frame to an Old that is %s", async (_, old, next) => {
    await onScreen({ view: "swipe", sizes: { old, new: next } });
    expect(frameOf("Old").style.aspectRatio).toBe("1024 / 900");
  });

  it.each<[ImageDiffView, string, string[]]>([
    ["swipe", "Swipe position", []],
    ["onion-skin", "New image opacity", ["Old", "New"]],
  ])(
    "%s has a named slider at the middle, and words only where its ends mean them",
    async (view, name, words) => {
      await onScreen({ view });
      const input = screen.getByRole<HTMLInputElement>("slider", { name });
      expect([input.min, input.max, input.step, input.value]).toEqual([
        "0",
        "100",
        "any",
        "50",
      ]);
      const row = input.parentElement as HTMLElement;
      expect(row.style.width).toBe(chromeAt({ w: 100, h: 50 }));
      expect(
        Array.from(row.children, (n) =>
          n === input ? "slider" : n.textContent,
        ),
      ).toEqual(words.length > 0 ? [words[0], "slider", words[1]] : ["slider"]);
      // The captions above the frame name the sides in both views.
      const captions = frameOf("Old").previousElementSibling;
      expect(
        Array.from(
          captions?.querySelectorAll("p > span:first-child") ?? [],
          (n) => n.textContent,
        ),
      ).toEqual(["Old", "New"]);
      expect(position()).toBe(0.5);
      fireEvent.change(input, { target: { value: "20" } });
      expect(position()).toBe(0.2);
      // A fraction stays one.
      fireEvent.change(input, { target: { value: "13.6" } });
      expect(position()).toBeCloseTo(0.136, 6);
      expect(input.value).toBe("13.6");
      expect(screen.queryByText(/^Black areas/)).toBeNull();
    },
  );

  it("Difference has no slider and says what black means", async () => {
    await onScreen({ view: "difference" });
    expect(slider()).toBeNull();
    expect(screen.getByText("Black areas look the same in both.")).toBeTruthy();
  });

  it("clips Swipe's Old to the left of the line and New to the right", async () => {
    await onScreen({ view: "swipe" });
    const old =
      "[clip-path:inset(0_calc(100%-var(--image-view-position)*100%)_0_0)]";
    const next =
      "[clip-path:inset(0_0_0_calc(var(--image-view-position)*100%))]";
    expect(layerAt("Old").classList).toContain(old);
    expect(layerAt("Old").classList).not.toContain(next);
    expect(layerAt("New").classList).toContain(next);
    expect(layerAt("New").classList).not.toContain(old);
    // A touch drags sideways and still scrolls the pane up and down.
    expect(frameOf("New").classList).toContain("touch-pan-y");
  });

  it("draws Swipe's line where the position says, in two tones", async () => {
    await onScreen({ view: "swipe" });
    fireEvent.change(slider() as HTMLElement, { target: { value: "20" } });
    const line = frameOf("New").lastElementChild;
    expect(line?.getAttribute("aria-hidden")).toBe("true");
    // Its height comes from these alone: it holds nothing.
    for (const name of ["absolute", "inset-y-0"])
      expect(line?.classList).toContain(name);
    expect(line?.classList).toContain(
      "left-[calc(var(--image-view-position)*100%)]",
    );
    // The line inherits the property from the frame around it.
    expect(line?.parentElement).toBe(frameOf("Old"));
    expect(position()).toBe(0.2);
    for (const tone of [
      "border-l",
      "border-r",
      "border-l-background",
      "border-r-foreground",
      "forced-colors:border-l-[Canvas]",
      "forced-colors:border-r-[CanvasText]",
    ])
      expect(line?.classList).toContain(tone);
  });

  it("fades Onion skin's New layer, on a background of its own", async () => {
    await onScreen({ view: "onion-skin" });
    const [old, next] = [layerAt("Old"), layerAt("New")];
    expect(next.classList).toContain("[opacity:var(--image-view-position)]");
    expect(old.className).not.toContain("opacity");
    expect(next.classList).toContain("bg-background");
    expect(next.style.getPropertyValue(GRADIENT)).toMatch(/^conic-gradient\(/);
    expect(next.style.backgroundSize).toBe("16px 16px");
    // The same checkerboard as the frame's, so full opacity looks like New alone.
    expect(next.style.getPropertyValue(GRADIENT)).toBe(
      frameOf("New").style.getPropertyValue(GRADIENT),
    );
    expect(old.style.getPropertyValue(GRADIENT)).toBe("");
  });

  it("blends Difference over one solid backing under both whole layers", async () => {
    await onScreen({ view: "difference", sizes: { old: [10, 10] } });
    expect(layerAt("New").classList).toContain("mix-blend-difference");
    expect(layerAt("Old").className).not.toContain("mix-blend");
    for (const name of ["isolate", "bg-black", "forced-color-adjust-none"])
      expect(frameOf("New").classList).toContain(name);
    expect(frameOf("New").style.getPropertyValue(GRADIENT)).toBe("");
    const backing = (alt: string) => {
      const { style, classList } = layerAt(alt);
      // The whole frame, past a smaller image's box, from the same corner.
      for (const name of ["absolute", "inset-0"])
        expect(classList).toContain(name);
      return [style.backgroundColor, style.getPropertyValue(GRADIENT)];
    };
    for (const alt of ["Old", "New"]) {
      expect(backing(alt)).toEqual(["rgb(255, 0, 255)", ""]);
      // The box lets the backing through, and pulls its image's colors off it;
      // the same filter on the layer would move the backing too.
      expect(boxAt(alt).style.backgroundColor).toBe("");
      expect(boxAt(alt).className).not.toContain("bg-");
      expect(boxAt(alt).classList).toContain("contrast-75");
      expect(layerAt(alt).className).not.toContain("contrast");
    }
  });

  it.each(["side-by-side", "swipe", "onion-skin"] as const)(
    "%s draws the images in their own colors",
    async (view) => {
      await onScreen({ view });
      for (const alt of ["Old", "New"])
        expect(boxAt(alt).className).not.toContain("contrast");
    },
  );

  it("measures a drag from inside the frame's border", async () => {
    await onScreen({ view: "swipe" });
    layOut(100, 120);
    vi.spyOn(frameOf("New"), "clientLeft", "get").mockReturnValue(10);
    const press = { pointerId: 1, isPrimary: true, button: 0, buttons: 1 };
    fireEvent.pointerDown(frameOf("New"), { ...press, clientX: 135 });
    expect(position()).toBe(0.25);
  });

  it("drags for the pressed pointer alone", async () => {
    await onScreen({ view: "swipe" });
    layOut(0, 100);
    const press = { isPrimary: true, button: 0, buttons: 1 };
    const frame = frameOf("New");
    fireEvent.pointerDown(frame, { ...press, pointerId: 1, clientX: 20 });
    // A second finger, which the frame captured too.
    captured.set(2, frame);
    const second = { ...HELD_MOVE, pointerId: 2, isPrimary: false };
    fireEvent.pointerMove(frame, { ...second, clientX: 90 });
    expect(position()).toBe(0.2);
    fireEvent.pointerMove(frame, { ...HELD_MOVE, clientX: 30 });
    expect(position()).toBe(0.3);
  });

  it("follows the accepted press to where it is let go, with no move before", async () => {
    await onScreen({ view: "swipe" });
    layOut(0, 100);
    const press = { pointerId: 1, isPrimary: true, button: 0, buttons: 1 };
    const frame = frameOf("New");
    fireEvent.pointerDown(frame, { ...press, clientX: 20 });
    // Another pointer's release, captured by the frame or not.
    fireEvent.pointerUp(frame, { pointerId: 2, clientX: 90 });
    captured.set(2, frame);
    fireEvent.pointerUp(frame, { pointerId: 2, clientX: 90 });
    expect(position()).toBe(0.2);
    fireEvent.pointerUp(frame, { pointerId: 1, clientX: 70 });
    expect(position()).toBe(0.7);
    fireEvent.pointerUp(frame, { pointerId: 1, clientX: 90 });
    expect(position()).toBe(0.7);
  });

  it.each([
    ["another button", 2, true],
    ["a press made elsewhere, once its own release went unseen", 0, false],
  ])("isn't moved by the release of %s", async (_, button, holds) => {
    await onScreen({ view: "swipe" });
    layOut(0, 100);
    const press = { pointerId: 1, isPrimary: true, button: 0, buttons: 1 };
    fireEvent.pointerDown(frameOf("New"), { ...press, clientX: 20 });
    if (!holds) captured.clear();
    fireEvent.pointerUp(frameOf("New"), { pointerId: 1, button, clientX: 70 });
    expect(position()).toBe(0.2);
  });

  it("leaves nothing of a finished press for a later one's cancel", async () => {
    await onScreen({ view: "swipe" });
    layOut(0, 100);
    const press = { pointerId: 1, isPrimary: true, button: 0, buttons: 1 };
    const frame = frameOf("New");
    const slideTo = (value: string) =>
      fireEvent.change(slider() as HTMLElement, { target: { value } });
    fireEvent.pointerDown(frame, { ...press, clientX: 20 });
    fireEvent.pointerUp(frame, { pointerId: 1 });
    slideTo("40");
    // Not accepted, then cancelled.
    fireEvent.pointerDown(frame, { ...press, button: 2, clientX: 90 });
    fireEvent.pointerCancel(frame, { pointerId: 1 });
    expect(position()).toBe(0.4);
    // The same after a press that was itself cancelled.
    fireEvent.pointerDown(frame, { ...press, clientX: 70 });
    fireEvent.pointerCancel(frame, { pointerId: 1 });
    expect(position()).toBe(0.4);
    slideTo("60");
    fireEvent.pointerCancel(frame, { pointerId: 1 });
    expect(position()).toBe(0.6);
    // Another finger's release ends nothing.
    fireEvent.pointerDown(frame, { ...press, clientX: 70 });
    fireEvent.pointerUp(frame, { pointerId: 2 });
    fireEvent.pointerMove(frame, { ...HELD_MOVE, clientX: 80 });
    expect(position()).toBe(0.8);
  });

  it("ends a drag with its view", async () => {
    const pane = await onScreen({ view: "swipe" });
    layOut(0, 100);
    const press = { pointerId: 1, isPrimary: true, button: 0, buttons: 1 };
    const frame = frameOf("New");
    fireEvent.pointerDown(frame, { ...press, clientX: 20 });
    await pane.storeView("difference");
    await pane.storeView("swipe");
    expect(frameOf("New")).toBe(frame);
    fireEvent.change(slider() as HTMLElement, { target: { value: "35" } });
    fireEvent.pointerMove(frame, { ...HELD_MOVE, clientX: 90 });
    expect(position()).toBe(0.35);
    fireEvent.pointerCancel(frame, { pointerId: 1 });
    expect(position()).toBe(0.35);
  });

  it("says the slider's position as a whole percentage", async () => {
    await onScreen({ view: "swipe" });
    expect(slider()?.getAttribute("aria-valuetext")).toBe("50%");
    layOut(0, 1000);
    const press = { pointerId: 1, isPrimary: true, button: 0, buttons: 1 };
    fireEvent.pointerDown(frameOf("New"), { ...press, clientX: 254 });
    expect(slider()?.getAttribute("aria-valuetext")).toBe("25%");
  });

  it("keeps the slider's own value short of an end the line hasn't reached", async () => {
    await onScreen({ view: "swipe" });
    layOut(0, 1000);
    const press = { pointerId: 1, isPrimary: true, button: 0, buttons: 1 };
    fireEvent.pointerDown(frameOf("New"), { ...press, clientX: 996 });
    // End then moves it, and has a new value to say.
    expect(slider()?.valueAsNumber).toBeCloseTo(99.6);
    expect(position()).toBeCloseTo(0.996);
    const spoken = () => slider()?.getAttribute("aria-valuetext");
    expect(spoken()).toBe("99%");
    for (const [clientX, text] of [
      [1000, "100%"],
      [4, "1%"],
      [0, "0%"],
    ] as const) {
      fireEvent.pointerMove(frameOf("New"), { ...HELD_MOVE, clientX });
      expect(slider()?.valueAsNumber).toBeCloseTo(clientX / 10);
      expect(spoken()).toBe(text);
    }
  });

  it("outlines a focused opener in forced colors, which drop its ring", async () => {
    await onScreen();
    for (const node of openers())
      for (const name of ["outline-2", "outline-solid"])
        expect(node.classList).toContain(`forced-colors:focus-visible:${name}`);
  });

  it("keeps the drag and the slider on one position, clamped to the frame", async () => {
    await onScreen({ view: "swipe" });
    const frame = frameOf("New");
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue({
      left: 100,
      width: 1000,
    } as DOMRect);
    const press = { pointerId: 1, isPrimary: true, button: 0, buttons: 1 };
    fireEvent.pointerMove(frame, { ...HELD_MOVE, clientX: 900 });
    expect(position()).toBe(0.5);
    fireEvent.pointerDown(frame, { ...press, button: 2, clientX: 900 });
    fireEvent.pointerDown(frame, { ...press, isPrimary: false, clientX: 900 });
    expect(position()).toBe(0.5);
    fireEvent.pointerDown(img("New"), { ...press, clientX: 354 });
    expect(position()).toBeCloseTo(0.254);
    expect(slider()?.valueAsNumber).toBeCloseTo(25.4);
    fireEvent.pointerMove(frame, { ...HELD_MOVE, clientX: 5000 });
    expect(position()).toBe(1);
    fireEvent.pointerMove(frame, { ...HELD_MOVE, clientX: -40 });
    expect(slider()?.value).toBe("0");
    // A release the page never saw: still captured, no button down.
    fireEvent.pointerMove(frame, { ...HELD_MOVE, buttons: 0, clientX: 600 });
    expect(position()).toBe(0);
    captured.clear();
    fireEvent.pointerMove(frame, { ...HELD_MOVE, clientX: 600 });
    expect(position()).toBe(0);
  });

  it("puts the line back when the browser takes a touch over to scroll", async () => {
    await onScreen({ view: "swipe" });
    fireEvent.change(slider() as HTMLElement, { target: { value: "20" } });
    const frame = frameOf("New");
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue({
      left: 0,
      width: 100,
    } as DOMRect);
    const touch = { pointerId: 4, pointerType: "touch", isPrimary: true };
    fireEvent.pointerDown(frame, {
      ...touch,
      button: 0,
      buttons: 1,
      clientX: 70,
    });
    fireEvent.pointerMove(frame, { ...HELD_MOVE, ...touch, clientX: 75 });
    expect(position()).toBe(0.75);
    // Another finger's cancel is not this press's.
    fireEvent.pointerCancel(frame, { ...touch, pointerId: 5 });
    expect(position()).toBe(0.75);
    fireEvent.pointerCancel(frame, touch);
    expect(position()).toBe(0.2);
    expect(slider()?.value).toBe("20");
  });

  it("leaves focus on the slider after a press on the Swipe image", async () => {
    await onScreen({ view: "swipe" });
    const user = userEvent.setup();
    await user.pointer({ keys: "[MouseLeft]", target: img("New") });
    expect(document.activeElement).toBe(slider());
    // Only the primary button's own default is held back.
    expect(fireEvent.mouseDown(img("New"), { button: 0 })).toBe(false);
    expect(fireEvent.mouseDown(img("New"), { button: 2 })).toBe(true);
  });

  it.each([
    ["mouse", true],
    ["touch", false],
  ])(
    "a press by %s moves the line, and takes focus to the slider: %s",
    async (pointerType, focused) => {
      await onScreen({ view: "swipe" });
      layOut(0, 100);
      fireEvent.pointerDown(frameOf("New"), {
        pointerId: 1,
        pointerType,
        isPrimary: true,
        button: 0,
        buttons: 1,
        clientX: 20,
      });
      expect(position()).toBe(0.2);
      expect(document.activeElement === slider()).toBe(focused);
    },
  );

  it.each([
    [true, 0.5],
    [false, 0],
  ])(
    "a press with Control held, on macOS %s, leaves the line at %d",
    async (mac, at) => {
      platform.mac = mac;
      await onScreen({ view: "swipe" });
      vi.spyOn(frameOf("New"), "getBoundingClientRect").mockReturnValue({
        left: 0,
        width: 100,
      } as DOMRect);
      const user = userEvent.setup();
      await user.keyboard("{Control>}");
      await user.pointer({ keys: "[MouseLeft>]", target: img("New") });
      expect(position()).toBe(at);
    },
  );

  it.each<[string, ImageDiffView, () => HTMLElement, () => void]>([
    [
      "a clicked option",
      "side-by-side",
      () => radio("Swipe"),
      () => fireEvent.click(radio("Swipe")),
    ],
    [
      "the slider, from a press on the image",
      "swipe",
      () => slider() as HTMLElement,
      () =>
        fireEvent.pointerDown(frameOf("New"), {
          pointerId: 1,
          isPrimary: true,
          button: 0,
          buttons: 1,
        }),
    ],
    [
      "the opener, from a click on the image",
      "side-by-side",
      () => openers()[1],
      () => fireEvent.click(img("New")),
    ],
  ])("focuses %s without a scroll", async (_, view, target, press) => {
    await onScreen({ view });
    const focus = vi.spyOn(target(), "focus");
    press();
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
  });

  it("opens the viewer from the image, and closing it returns to the opener", async () => {
    await onScreen();
    const user = userEvent.setup();
    await user.click(img("New"));
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(openers()[1]));
    // The image, not the button over it, is what the pointer meets.
    expect(openers()[1].className).toContain("pointer-events-none");
    expect(img("New").getAttribute("draggable")).toBeNull();
  });

  it.each([
    ["Old", "its picture", () => img("Old")],
    ["Old", "its button", () => openers()[0]],
    ["New", "its picture", () => img("New")],
    ["New", "its button", () => openers()[1]],
  ])("opens the viewer on %s from %s", async (alt, _, from) => {
    await onScreen();
    fireEvent.click(from());
    const dialog = await screen.findByRole("dialog");
    const shown = dialog.querySelector("img");
    expect(shown?.alt).toBe(alt);
    expect(shown?.src).toContain(btoa(alt.toLowerCase()));
  });

  const svg = (text: string): FileBytes => ({
    ...image(text),
    mime: "image/svg+xml",
  });

  it("gives a width in Side by side only to a picture that laid out at none", async () => {
    sides = { OLD: svg("old"), NEW: svg("new") };
    const pane = await onScreen({
      sizes: { old: [225, 150, 0], new: [300, 800, 272] },
    });
    expect(img("Old").style.width).toBe("min(225px, 90vh)");
    expect(img("New").style.width).toBe("");
    await pane.storeView("swipe");
    expect(img("Old").style.width).toBe("");
    await pane.storeView("side-by-side");
    expect(img("Old").style.width).toBe("min(225px, 90vh)");
    expect(img("New").style.width).toBe("");
  });

  it("gives none to a picture whose own width rounds to nothing", async () => {
    sides = { OLD: svg("old"), NEW: svg("new") };
    await onScreen({ sizes: { old: [0, 100] } });
    expect(img("Old").style.width).toBe("");
  });

  it("holds a picture's box at its height while asking for its own width", async () => {
    sides = {
      [OLD_SHA]: svg("old"),
      [NEW_SHA]: svg("new"),
      [NEW2_SHA]: svg("newer"),
    };
    const pane = await onScreen({
      props: FORGE,
      sizes: { new: [225, 150, 0] },
    });
    pane.update({ ...FORGE, revs: { old: OLD_SHA, new: NEW2_SHA } });
    await waitFor(() => expect(img("New").src).toContain(btoa("newer")));
    heldAt.length = 0;
    // On its load, and once back from a view it couldn't be asked in.
    measure(img("New"), 225, 150, 0);
    await pane.storeView("swipe");
    measure(img("New"), 225, 150, 0);
    await pane.storeView("side-by-side");
    expect(heldAt).toEqual(["88px", "88px"]);
    expect(boxAt("New").style.minHeight).toBe("");
  });

  it("brings that width in the commit that first shows the pair", async () => {
    sides = { OLD: svg("old"), NEW: svg("new") };
    const seen: string[] = [];
    const restore = () =>
      void seen.push(
        hiddenAt("New")
          ? "hidden"
          : (screen.queryByAltText("New")?.style.width ?? "none"),
      );
    const lineKeeper = { current: { read: () => undefined, restore } };
    mount({ props: { lineKeeper } });
    await screen.findByAltText("Old");
    measure(img("Old"), 225, 150, 0);
    seen.length = 0;
    measure(img("New"), 225, 150, 0);
    expect(seen).toEqual(["min(225px, 90vh)"]);
  });

  it.each([
    ["needs one", 0, "min(225px, 90vh)"],
    ["needs none", 225, ""],
  ])(
    "asks a picture replaced inside an overlaid view once it is back: it %s",
    async (_, alone, width) => {
      sides = {
        [OLD_SHA]: svg("old"),
        [NEW_SHA]: svg("new"),
        [NEW2_SHA]: svg("newer"),
      };
      const seen: (string | undefined)[] = [];
      const restore = () =>
        void seen.push(screen.queryByAltText("New")?.style.width);
      const lineKeeper = { current: { read: () => undefined, restore } };
      const props = { ...FORGE, lineKeeper };
      const pane = await onScreen({ view: "swipe", props });
      pane.update({ ...props, revs: { old: OLD_SHA, new: NEW2_SHA } });
      await waitFor(() => expect(img("New").src).toContain(btoa("newer")));
      measure(img("New"), 225, 150, alone);
      expect(img("New").style.width).toBe("");
      seen.length = 0;
      await pane.storeView("side-by-side");
      // Given at once, so a picture that needs it never changes size.
      expect(seen).toEqual(["min(225px, 90vh)"]);
      expect(img("New").style.width).toBe(width);
      expect(img("Old").style.width).toBe("");
    },
  );

  it("takes the width back from a replacement that needs none", async () => {
    sides = {
      [OLD_SHA]: svg("old"),
      [NEW_SHA]: svg("new"),
      [NEW2_SHA]: svg("newer"),
    };
    const pane = await onScreen({
      props: FORGE,
      sizes: { new: [225, 150, 0] },
    });
    pane.update({ ...FORGE, revs: { old: OLD_SHA, new: NEW2_SHA } });
    await waitFor(() => expect(img("New").src).toContain(btoa("newer")));
    expect(img("New").style.width).toBe("min(225px, 90vh)");
    measure(img("New"), 300, 900);
    expect(img("New").style.width).toBe("");
  });

  it("holds that width in Side by side while a pull request's new bytes load", async () => {
    sides = {
      [OLD_SHA]: svg("old"),
      [NEW_SHA]: svg("new"),
      [NEW2_SHA]: svg("newer"),
    };
    const pane = await onScreen({
      props: FORGE,
      sizes: { old: [100, 50], new: [225, 150, 0] },
    });
    pane.update({ ...FORGE, revs: { old: OLD_SHA, new: NEW2_SHA } });
    await waitFor(() => expect(img("New").src).toContain(btoa("newer")));
    expect(img("New").style.width).toBe("min(225px, 90vh)");
    // The caption never names the previous picture's size.
    expect(screen.queryByText(/^225 × 150/)).toBeNull();
    // It loads at the width it was given, and still needs one.
    measure(img("New"), 300, 150, 0);
    expect(img("New").style.width).toBe("min(300px, 120vh)");
  });

  it("starts each view and each file at the middle", async () => {
    const pane = await onScreen({ view: "swipe" });
    const move = () =>
      fireEvent.change(slider() as HTMLElement, { target: { value: "80" } });
    move();
    await pane.storeView("onion-skin");
    expect(slider()?.value).toBe("50");
    expect(position()).toBe(0.5);
    move();
    pane.update({ filePath: "b.png", oldPath: "b.png" });
    await screen.findByAltText("Old");
    measure(img("Old"), 10, 10);
    measure(img("New"), 10, 10);
    expect(slider()?.value).toBe("50");
  });

  it("never closes or reopens the full-size viewer on a view change", async () => {
    const pane = await onScreen();
    fireEvent.click(openers()[0]);
    const dialog = await screen.findByRole("dialog");
    await pane.storeView("swipe");
    expect(screen.getByRole("dialog")).toBe(dialog);
  });
});

describe("what a view change leaves alone", () => {
  it("each side's image element, across every view and the switcher leaving", async () => {
    const pane = await onScreen();
    const [oldImg, newImg] = [img("Old"), img("New")];
    for (const from of IMAGE_DIFF_VIEWS)
      for (const to of IMAGE_DIFF_VIEWS) {
        await pane.storeView(from);
        await pane.storeView(to);
        expect(img("Old")).toBe(oldImg);
        expect(img("New")).toBe(newImg);
        expect(switcher()).not.toBeNull();
      }
    fireEvent.error(oldImg);
    expect(switcher()).toBeNull();
    expect(openers()).toHaveLength(2);
    expect(img("New")).toBe(newImg);
    expect(img("Old")).toBe(oldImg);
  });

  it("the settle report", async () => {
    const pane = await onScreen();
    const { reports } = pane;
    expect(reports.at(-1)).toBe(true);
    const before = reports.length;
    for (const view of IMAGE_DIFF_VIEWS) await pane.storeView(view);
    await pane.storeView("swipe");
    fireEvent.change(slider() as HTMLElement, { target: { value: "9" } });
    expect(reports).toHaveLength(before);
  });

  it("the reader's line: one read before and one restore after, never for a slider move", async () => {
    const calls: string[] = [];
    const seen = () => (slider() ? "slider" : "no slider");
    const lineKeeper = {
      current: {
        read: () => calls.push(`read ${seen()}`),
        restore: () => calls.push(`restore ${seen()}`),
      },
    };
    const pane = await onScreen({ props: { lineKeeper } });
    calls.length = 0;
    await pane.storeView("swipe");
    expect(calls).toEqual(["read no slider", "restore slider"]);
    calls.length = 0;
    await pane.storeView("onion-skin");
    expect(calls).toEqual(["read slider", "restore slider"]);
    calls.length = 0;
    fireEvent.change(slider() as HTMLElement, { target: { value: "9" } });
    expect(calls).toEqual([]);
    // Another size re-lays the frame.
    measure(img("New"), 300, 300);
    expect(calls).toEqual(["read slider", "restore slider"]);
    calls.length = 0;
    fireEvent.error(img("New"));
    expect(calls).toEqual(["read slider", "restore no slider"]);
  });
});

describe("the reader's line in the diff below", () => {
  const ROW = 20;
  const BUILD = {};
  let top = 0;
  let writes = 0;
  /** How far something other than the panes moved the rows. */
  let shift = 0;
  /** Where the pictures end, and the rows begin, in Side by side. */
  let pictures = 0;

  /** The diff under the panes, which fills the keeper as DiffContent does. */
  function Rows({
    scrollerRef,
    keeper,
  }: {
    scrollerRef: RefObject<HTMLDivElement | null>;
    keeper: RefObject<LineKeeper | null>;
  }) {
    useModeLineAnchor(scrollerRef, "split", "a.svg", BUILD, keeper);
    return (
      <table>
        <tbody>
          {Array.from({ length: 40 }, (_, i) => i + 1).map((n) => (
            <tr key={n} data-line="" data-row={n}>
              <td data-side="old">
                <span data-line-num={n} />
              </td>
              <td data-side="new">
                <span data-line-num={n} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }
  function Host() {
    const scrollerRef = useRef<HTMLDivElement>(null);
    const keeper = useRef<LineKeeper | null>(null);
    // DiffContent's own hand-back as its SVG panes come and go, which runs on
    // every show of its tab too.
    useLayoutEffect(() => {
      keeper.current?.restore();
    }, []);
    // In a scrolling column, as a pull request's diff is.
    return (
      <div data-column="" style={{ overflowY: "auto" }}>
        <div
          ref={scrollerRef}
          data-testid="scroller"
          style={{ overflowY: "auto" }}
        >
          <ImagePanes
            repoPath="/repo"
            filePath="a.png"
            oldPath="a.png"
            revs={{ old: "OLD", new: "NEW" }}
            lineKeeper={keeper}
          />
          <Rows scrollerRef={scrollerRef} keeper={keeper} />
        </div>
      </div>
    );
  }

  const boxes: { mockRestore(): void }[] = [];
  afterEach(() => {
    for (const box of boxes.splice(0)) box.mockRestore();
  });

  /** The pane scrolled to `y`, in Side by side, under panes that a view with a
   *  slider makes 100px taller. */
  async function onPane(
    y: number,
    { above = 0, view = "side-by-side" as ImageDiffView, loaded = true } = {},
  ) {
    [top, writes, shift, pictures] = [0, 0, 0, above];
    const isHidden = (node: Element) =>
      node.closest('[style*="display: none"]') !== null;
    boxes.push(
      vi
        .spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockImplementation(function (this: HTMLElement) {
          const { row, column } = this.dataset;
          // Scrolled itself: it starts far above the diff.
          if (column !== undefined)
            return { top: -5000, bottom: 5000 } as DOMRect;
          const picture = this.tagName === "IMG";
          // A hidden subtree lays out nothing.
          if ((row === undefined && !picture) || isHidden(this))
            return { top: 0, bottom: 0 } as DOMRect;
          const taller = document.querySelector('input[type="range"]') !== null;
          const panes = pictures + shift + (taller ? 100 : 0) - top;
          if (picture) return { top: -top, bottom: panes } as DOMRect;
          const at = panes + (Number(row) - 1) * ROW;
          return { top: at, bottom: at + ROW } as DOMRect;
        }),
    );
    const client = new QueryClient();
    const at = (view: ImageDiffView) =>
      client.setQueryData(settingsKeys.settings, {
        ...DEFAULT_SETTINGS,
        imageDiffView: view,
      });
    at(view);
    // Each render's own hold, so the panes re-render under a hidden tab too.
    const ui = (active: boolean) => (
      <QueryClientProvider client={client}>
        <TabPanel active={active}>
          <DiffPaneHold.Provider
            value={{
              interactive: active,
              phase: "shown",
              reportSettled: () => () => undefined,
            }}
          >
            <Host />
          </DiffPaneHold.Provider>
        </TabPanel>
      </QueryClientProvider>
    );
    const pane = render(ui(true));
    const scroller = pane.getByTestId("scroller");
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (y: number) => {
        writes++;
        top = y;
      },
    });
    await screen.findByAltText("Old");
    if (loaded) {
      measure(img("Old"), 100, 50);
      measure(img("New"), 100, 50);
    }
    /** A reader's scroll, and the frame that samples it. */
    const scrollTo = async (next: number) => {
      // Ends the hold the panes' own restore put on the line.
      fireEvent.wheel(scroller);
      top = next;
      fireEvent.scroll(scroller);
      await act(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve()),
          ),
      );
      writes = 0;
    };
    await scrollTo(y);
    return {
      at,
      scrollTo,
      pick: (next: ImageDiffView) =>
        act(async () => {
          at(next);
          // react-query tells its observers in a later task.
          await new Promise((resolve) => setTimeout(resolve, 0));
        }),
      show: (active: boolean) => pane.rerender(ui(active)),
    };
  }
  /** New bytes grow a picture as they decode, ahead of the commit their load
   *  causes. */
  const grow = (h: number) => {
    shift += 60;
    measure(img("New"), 100, h);
  };
  // Row 16 at the pane's top, under 400px of pictures.
  const TEXT = 400 + 15 * ROW;

  it("isn't handed back when the view changes with a picture on screen", async () => {
    const { pick } = await onPane(20, { above: 400 });
    const picks = [
      "swipe",
      "difference",
      "onion-skin",
      "side-by-side",
    ] as const;
    for (const view of picks) {
      await pick(view);
      expect(checkedView()).toBe(IMAGE_DIFF_VIEW_LABELS[view]);
      expect(top).toBe(20);
    }
    expect(writes).toBe(0);
  });

  it("isn't handed back when a failure takes the switcher from a picture on screen", async () => {
    await onPane(20, { above: 400, view: "swipe" });
    fireEvent.error(img("New"));
    expect(switcher()).toBeNull();
    expect(top).toBe(20);
  });

  it("is handed back when the view changes with every picture above the pane", async () => {
    const { pick } = await onPane(TEXT, { above: 400 });
    await pick("swipe");
    expect(top).toBe(TEXT + 100);
    await pick("difference");
    expect(top).toBe(TEXT);
  });

  it("is handed back when only the new view would reach into the pane", async () => {
    // Below the pictures' end in Side by side, above it in Swipe.
    const { pick } = await onPane(450, { above: 400 });
    await pick("swipe");
    expect(top).toBe(550);
  });

  it("is handed back when the new view would leave no picture on screen", async () => {
    const { pick, scrollTo } = await onPane(450, { above: 400, view: "swipe" });
    await pick("side-by-side");
    expect(top).toBe(350);
    // The same after a view change that left the scroll alone.
    await pick("swipe");
    await scrollTo(450);
    await pick("onion-skin");
    expect(top).toBe(450);
    await pick("side-by-side");
    expect(top).toBe(350);
  });

  it("is handed back when smaller pictures leave none on screen after such a change", async () => {
    const { pick } = await onPane(350, { above: 400, view: "swipe" });
    await pick("onion-skin");
    expect(top).toBe(350);
    pictures = 200;
    measure(img("New"), 100, 20);
    expect(top).toBe(150);
  });

  it("waits for a scroll after a view change that left it", async () => {
    const { pick, scrollTo } = await onPane(20, { above: 400 });
    await pick("swipe");
    grow(80);
    expect(top).toBe(20);
    grow(90);
    expect(top).toBe(20);
    await scrollTo(50);
    grow(100);
    expect(top).toBe(110);
  });

  it("is handed back when the switcher first arrives", async () => {
    await onPane(20, { above: 400, view: "swipe", loaded: false });
    measure(img("Old"), 100, 50);
    expect(slider()).toBeNull();
    measure(img("New"), 100, 50);
    expect(slider()).not.toBeNull();
    expect(top).toBe(120);
  });

  it.each([
    ["from the text", TEXT],
    ["with a picture on screen", 20],
  ])(
    "is handed back on the show, %s, when the view changed while hidden",
    async (_, y) => {
      const { at, show } = await onPane(y, { above: 400 });
      show(false);
      at("swipe");
      show(false);
      await act(async () => show(true));
      expect(slider()).not.toBeNull();
      expect(top).toBe(y + 100);
    },
  );

  it("isn't moved by a show that changed nothing", async () => {
    const { show } = await onPane(TEXT, { above: 400 });
    show(false);
    await act(async () => show(true));
    expect(writes).toBe(0);
    expect(top).toBe(TEXT);
  });
});

describe("focus on a view change", () => {
  it("lands on the checked view when the slider or an opener leaves", async () => {
    const pane = await onScreen({ view: "onion-skin" });
    act(() => slider()?.focus());
    await pane.storeView("difference");
    expect(document.activeElement).toBe(radio("Difference"));
    await pane.storeView("side-by-side");
    act(() => openers()[1].focus());
    await pane.storeView("swipe");
    expect(document.activeElement).toBe(radio("Swipe"));
  });

  it("stays on the slider between Swipe and Onion skin", async () => {
    const pane = await onScreen({ view: "swipe" });
    const input = slider();
    act(() => input?.focus());
    await pane.storeView("onion-skin");
    expect(slider()).toBe(input);
    expect(document.activeElement).toBe(input);
  });

  it.each([
    ["the slider", () => slider()],
    ["the switcher", () => radio("Swipe")],
  ])("lands on the panes when %s leaves with the switcher", async (_, from) => {
    const pane = await onScreen({ view: "swipe" });
    act(() => from()?.focus());
    fireEvent.error(img("New"));
    expect(document.activeElement).toBe(pane.root());
  });

  /** The palette as the app wires it: a pick returns focus to its opener, then
   *  runs the action. */
  function Palette() {
    const [open, setOpen] = useState(false);
    const openerRef = useRef<PaletteOpener | null>(null);
    useHotkeyAction("command-palette", () => {
      openerRef.current = readPaletteOpener();
      setOpen(true);
    });
    return (
      <CommandPalette
        open={open}
        onOpenChange={setOpen}
        openerRef={openerRef}
      />
    );
  }
  const openPalette = async () => {
    act(() => void dispatchAction("command-palette"));
    const search = await screen.findByRole("textbox", {
      name: "Search commands",
    });
    await waitFor(() => expect(document.activeElement).toBe(search));
    return search;
  };

  it("stays on the slider when the palette steps from Swipe to Onion skin", async () => {
    await onScreen({ view: "swipe", beside: <Palette /> });
    const user = userEvent.setup();
    const input = slider();
    act(() => input?.focus());
    const search = await openPalette();
    await user.type(search, "switch image view{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(checkedView()).toBe("Onion skin"));
    expect(slider()).toBe(input);
    expect(document.activeElement).toBe(input);
  });

  it("follows the checked option when the palette steps from another one", async () => {
    await onScreen({ beside: <Palette /> });
    const user = userEvent.setup();
    await user.click(radio("Swipe"));
    await waitFor(() => expect(checkedView()).toBe("Swipe"));
    const search = await openPalette();
    const next = screen.getByText("Onion skin");
    const focus = vi.spyOn(next, "focus");
    await user.type(search, "switch image view{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(checkedView()).toBe("Onion skin"));
    expect(document.activeElement).toBe(next);
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
    await user.tab();
    expect(document.activeElement).toBe(slider());
  });

  it("moves once for a pick made in the switcher itself", async () => {
    await onScreen();
    const moves: (string | null)[] = [];
    switcher()?.addEventListener("focusin", (e) =>
      moves.push((e.target as HTMLElement).textContent),
    );
    fireEvent.click(radio("Swipe"));
    await waitFor(() => expect(checkedView()).toBe("Swipe"));
    fireEvent.keyDown(radio("Swipe"), { key: "ArrowRight" });
    await waitFor(() => expect(checkedView()).toBe("Onion skin"));
    expect(moves).toEqual(["Swipe", "Onion skin"]);
  });

  it("never comes to a switcher that appears, or from outside the panes", async () => {
    const pane = await onScreen({
      beside: <button type="button">Away</button>,
    });
    expect(switcher()).not.toBeNull();
    expect(document.activeElement).toBe(document.body);
    await pane.storeView("swipe");
    await pane.storeView("difference");
    expect(document.activeElement).toBe(document.body);
    const away = screen.getByRole("button", { name: "Away" });
    act(() => away.focus());
    await pane.storeView("side-by-side");
    fireEvent.error(img("New"));
    expect(document.activeElement).toBe(away);
  });
});

describe("the images changing under a view", () => {
  it.each<[string, Props, Props]>([
    ["pair", LOCAL, { revs: { old: "SLOW", new: "NEW" } }],
    [
      "file of a pull request",
      FORGE,
      {
        revs: { old: NEW2_SHA, new: NEW_SHA },
        filePath: "b.png",
        oldPath: "b.png",
      },
    ],
  ])("starts an earlier %s fresh on a return to it", async (_, first, slow) => {
    sides = {
      OLD: image("old"),
      NEW: image("new"),
      SLOW: "pends",
      [OLD_SHA]: image("old"),
      [NEW_SHA]: image("new"),
      [NEW2_SHA]: "pends",
    };
    const pane = await onScreen({ props: first });
    expect(switcher()).not.toBeNull();
    pane.update({ ...first, ...slow });
    await flush();
    expect(screen.queryByAltText("New")).toBeNull();
    pane.update(first);
    await screen.findByAltText("Old");
    expect(switcher()).toBeNull();
    expect(hiddenAt("New")).toBe(true);
    expect(pane.reports.at(-1)).toBe(false);
    measure(img("Old"), 10, 10);
    expect(pane.reports.at(-1)).toBe(false);
    measure(img("New"), 10, 10);
    expect(switcher()).not.toBeNull();
    expect(pane.reports.at(-1)).toBe(true);
  });

  it("drops the previous picture's dimensions when its replacement fails to decode", async () => {
    sides = { OLD: image("old"), "": image("new") };
    const revs = { old: "OLD", new: null };
    const pane = await onScreen({ props: { revs }, sizes: { new: [30, 20] } });
    expect(screen.getByText(/^30 × 20/)).toBeTruthy();
    const { queryKey } = fileAtRevOptions("/repo", null, "a.png");
    act(() => void pane.client.setQueryData(queryKey, image("broken")));
    await waitFor(() => expect(img("New").src).toContain(btoa("broken")));
    fireEvent.error(img("New"));
    expect(screen.queryByText(/^30 × 20/)).toBeNull();
    expect(screen.getByText(/^100 × 50/)).toBeTruthy();
    expect(pane.reports.at(-1)).toBe(true);
  });

  it("brings the switcher back once an image that failed to decode is repaired", async () => {
    sides = { OLD: image("old"), "": image("broken") };
    const revs = { old: "OLD", new: null };
    const pane = mount({ view: "swipe", props: { revs } });
    await screen.findByAltText("Old");
    measure(img("Old"), 10, 10);
    fireEvent.error(img("New"));
    expect(switcher()).toBeNull();
    const { queryKey } = fileAtRevOptions("/repo", null, "a.png");
    act(() => void pane.client.setQueryData(queryKey, image("whole")));
    await waitFor(() => expect(img("New").src).toContain(btoa("whole")));
    expect(switcher()).toBeNull();
    measure(img("New"), 10, 10);
    expect(checkedView()).toBe("Swipe");
  });

  it("measures a restored image before the overlaid views return", async () => {
    sides = { OLD: image("old"), "": image("new") };
    const revs = { old: "OLD", new: null };
    const pane = await onScreen({ view: "swipe", props: { revs } });
    expect(switcher()).not.toBeNull();
    const { queryKey } = fileAtRevOptions("/repo", null, "a.png");
    act(() => void pane.client.setQueryData(queryKey, null));
    await screen.findByAltText("Deleted");
    act(() => void pane.client.setQueryData(queryKey, image("again")));
    await screen.findByAltText("New");
    expect(switcher()).toBeNull();
    measure(img("New"), 10, 10);
    expect(switcher()).not.toBeNull();
  });

  it.each<[string, (node: HTMLElement) => void]>([
    ["measured", (node) => measure(node, 30, 20)],
    ["failed to decode", (node) => void fireEvent.error(node)],
  ])("starts a restored image fresh after one that %s", async (_, end) => {
    sides = { OLD: image("old"), "": image("new") };
    const revs = { old: "OLD", new: null };
    const pane = mount({ props: { revs } });
    await screen.findByAltText("Old");
    measure(img("Old"), 100, 50);
    end(img("New"));
    expect(pane.reports.at(-1)).toBe(true);
    const { queryKey } = fileAtRevOptions("/repo", null, "a.png");
    act(() => void pane.client.setQueryData(queryKey, null));
    await screen.findByAltText("Deleted");
    expect(pane.reports.at(-1)).toBe(true);
    act(() => void pane.client.setQueryData(queryKey, image("again")));
    await screen.findByAltText("New");
    expect(screen.queryByText(/^30 × 20/)).toBeNull();
    expect(screen.getByText(/^100 × 50/)).toBeTruthy();
    expect(pane.reports.at(-1)).toBe(false);
    measure(img("New"), 60, 40);
    expect(screen.getByText(/^60 × 40/)).toBeTruthy();
    expect(pane.reports.at(-1)).toBe(true);
  });

  it("holds the frame over a pull request's new pair until its image measures", async () => {
    sides = { [OLD_SHA]: image("old"), [NEW_SHA]: image("new") };
    let land: (bytes: FileBytes) => void = () => undefined;
    const pane = await onScreen({ view: "swipe", props: FORGE });
    const [oldImg, newImg, frame] = [img("Old"), img("New"), frameOf("New")];
    fireEvent.change(slider() as HTMLElement, { target: { value: "30" } });
    vi.mocked(forgeFileAtSha).mockImplementation(
      () =>
        new Promise((resolve) => {
          land = resolve;
        }),
    );
    pane.update({ ...FORGE, revs: { old: OLD_SHA, new: NEW2_SHA } });
    await flush();
    expect(checkedView()).toBe("Swipe");
    expect(img("New")).toBe(newImg);
    await act(async () => land(image("newer")));
    await waitFor(() => expect(newImg.src).toContain(btoa("newer")));
    // New bytes, not measured: the old frame, and no size that isn't theirs.
    expect(frameOf("New")).toBe(frame);
    expect(frame.style.aspectRatio).toBe("100 / 50");
    expect(screen.getAllByText("100 × 50 · 2.0 KB")).toHaveLength(1);
    measure(newImg, 200, 200);
    expect(frame.style.aspectRatio).toBe("200 / 200");
    expect(slider()?.value).toBe("30");
    expect(img("Old")).toBe(oldImg);
  });

  it("waits for the size of the bytes that replace ones that failed to decode", async () => {
    const NEW3_SHA = "d".repeat(40);
    sides = {
      [OLD_SHA]: image("old"),
      [NEW_SHA]: image("new"),
      [NEW2_SHA]: image("broken"),
      [NEW3_SHA]: image("whole"),
    };
    const pane = await onScreen({ view: "swipe", props: FORGE });
    pane.update({ ...FORGE, revs: { old: OLD_SHA, new: NEW2_SHA } });
    await waitFor(() => expect(img("New").src).toContain(btoa("broken")));
    fireEvent.error(img("New"));
    expect(switcher()).toBeNull();
    pane.update({ ...FORGE, revs: { old: OLD_SHA, new: NEW3_SHA } });
    await waitFor(() => expect(img("New").src).toContain(btoa("whole")));
    expect(switcher()).toBeNull();
    measure(img("New"), 100, 50);
    expect(checkedView()).toBe("Swipe");
  });

  it("falls back to today's layout when a new pair's side fails, keeping the choice", async () => {
    sides = {
      [OLD_SHA]: image("old"),
      [NEW_SHA]: image("new"),
      [NEW2_SHA]: "fails",
    };
    const pane = await onScreen({ view: "difference", props: FORGE });
    const oldImg = img("Old");
    pane.update({ ...FORGE, revs: { old: OLD_SHA, new: NEW2_SHA } });
    // A failed read retries once first, a second later.
    await screen.findByRole("button", { name: "Retry" }, { timeout: 5000 });
    expect(switcher()).toBeNull();
    expect(img("Old")).toBe(oldImg);
    expect(stored.imageDiffView).toBe("difference");
    expect(saveSettingsPatch).not.toHaveBeenCalled();
    // A retry pends that side alone; its focus lands on the panes.
    sides[NEW2_SHA] = "pends";
    const retry = screen.getByRole("button", { name: "Retry" });
    act(() => retry.focus());
    fireEvent.click(retry);
    await waitFor(() =>
      expect(pane.root()?.querySelector('[aria-busy="true"]')).not.toBeNull(),
    );
    expect(document.activeElement).toBe(pane.root());
    expect(switcher()).toBeNull();
    expect(img("Old")).toBe(oldImg);
    pane.update(FORGE);
    await screen.findByAltText("New");
    measure(img("New"), 10, 10);
    expect(checkedView()).toBe("Difference");
  });
});

/** Whether the palette would list the action. */
function Listed() {
  const listed = useAvailableActions().has("switch-image-view");
  return <span data-testid="listed">{listed ? "yes" : "no"}</span>;
}
const listed = () => screen.getByTestId("listed").textContent;

describe("Switch image view", () => {
  it("is listed only while a switcher shows, and steps once per run, wrapping", async () => {
    mount({ beside: <Listed /> });
    await screen.findByAltText("Old");
    expect(listed()).toBe("no");
    measure(img("Old"), 10, 10);
    measure(img("New"), 10, 10);
    expect(listed()).toBe("yes");
    // Two runs before a render step twice.
    act(() => {
      dispatchAction("switch-image-view");
      dispatchAction("switch-image-view");
    });
    await waitFor(() => expect(checkedView()).toBe("Onion skin"));
    act(() => slider()?.focus());
    act(() => void dispatchAction("switch-image-view"));
    await waitFor(() => expect(checkedView()).toBe("Difference"));
    expect(document.activeElement).toBe(radio("Difference"));
    act(() => void dispatchAction("switch-image-view"));
    await waitFor(() => expect(checkedView()).toBe("Side by side"));
    fireEvent.error(img("New"));
    expect(listed()).toBe("no");
  });

  it("isn't listed from a pane that is held or still preparing", async () => {
    await onScreen({ hold: { interactive: false }, beside: <Listed /> });
    expect(switcher()).not.toBeNull();
    expect(listed()).toBe("no");
  });
});

describe("the app's shortcuts over the views' controls", () => {
  function GoBack({ run }: { run: () => void }) {
    useHotkeysListener();
    useHotkeyAction("go-back", run);
    return null;
  }

  it("Go back fires from the slider and from the switcher", async () => {
    const run = vi.fn();
    await onScreen({
      view: "swipe",
      settings: { hotkeys: { "go-back": "alt+left" } },
      beside: <GoBack run={run} />,
    });
    for (const node of [slider(), radio("Swipe")]) {
      act(() => node?.focus());
      // Consumed by the listener, so the key's native move never runs.
      expect(
        fireEvent.keyDown(node as HTMLElement, {
          key: "ArrowLeft",
          altKey: true,
        }),
      ).toBe(false);
    }
    expect(run).toHaveBeenCalledTimes(2);
    expect(checkedView()).toBe("Swipe");
    expect(slider()?.value).toBe("50");
    // A bare arrow is the slider's own: nothing prevents its native move.
    expect(
      fireEvent.keyDown(slider() as HTMLElement, { key: "ArrowLeft" }),
    ).toBe(true);
  });

  it.each(["number", "search", "checkbox"])(
    "a plain key in a %s input stays the field's",
    async (type) => {
      const run = vi.fn();
      await onScreen({
        settings: { hotkeys: { "go-back": "f5" } },
        beside: (
          <>
            <GoBack run={run} />
            <input type={type} aria-label="Field" />
          </>
        ),
      });
      const field = screen.getByLabelText("Field");
      act(() => field.focus());
      fireEvent.keyDown(field, { key: "F5" });
      expect(run).not.toHaveBeenCalled();
    },
  );

  it("a plain key runs from the slider, and an arrow with nothing bound stays its own", async () => {
    const run = vi.fn();
    await onScreen({
      view: "swipe",
      settings: { hotkeys: { "go-back": "f5" } },
      beside: <GoBack run={run} />,
    });
    const input = slider() as HTMLElement;
    act(() => input.focus());
    // Consumed: the webview would reload on it.
    expect(fireEvent.keyDown(input, { key: "F5" })).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    for (const key of ["ArrowLeft", "ArrowRight", "Home", "End"])
      expect(fireEvent.keyDown(input, { key })).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
