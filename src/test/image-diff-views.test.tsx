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
import { type ComponentProps, type ReactNode, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DiffPaneHold,
  type DiffPaneHoldValue,
} from "@/features/diff/diff-pane-hold";
import { ImagePanes } from "@/features/diff/ImageDiff";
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

// jsdom has no pointer capture: a stand-in that holds one until released.
const captured = new Set<number>();
beforeEach(() => {
  captured.clear();
  Object.assign(HTMLElement.prototype, {
    setPointerCapture: (id: number) => captured.add(id),
    hasPointerCapture: (id: number) => captured.has(id),
  });
});
afterEach(() => {
  for (const name of ["setPointerCapture", "hasPointerCapture"])
    Reflect.deleteProperty(HTMLElement.prototype, name);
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
    /** The stored view changes behind the panes (another window, a re-read). */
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
/** jsdom never decodes: stand in the natural size, then fire `load`. */
function measure(node: HTMLElement, w: number, h: number) {
  Object.defineProperty(node, "naturalWidth", { configurable: true, value: w });
  Object.defineProperty(node, "naturalHeight", {
    configurable: true,
    value: h,
  });
  fireEvent.load(node);
}
type Pair = [number, number];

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
/** Whether the box around the images, found from either one, is unpainted. */
const hiddenAt = (alt: string) =>
  screen.queryByAltText(alt)?.closest(".invisible") != null;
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
    expect(checkedView()).toBe("Side by side");
    expect(screen.getByText("1280 × 720 · 2.0 KB").tagName).toBe("P");
    expect(openers()).toHaveLength(2);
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
      seen.length = 0;
      measure(img("New"), 100, 50);
      expect(seen).toEqual(["shown, switcher"]);
      expect(hiddenAt("New")).toBe(false);
      expect(checkedView()).toBe(view === "swipe" ? "Swipe" : "Side by side");
      expect([img("Old"), img("New")]).toEqual(nodes);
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

  it.each<[string, Side]>([
    ["was refused", refused],
    ["failed to read", "fails"],
    ["doesn't exist", null],
  ])("waits only for the other side when one %s", async (_, side) => {
    sides = { OLD: side, NEW: image("new") };
    mount();
    const node = await screen.findByAltText(/New|Added/, {}, { timeout: 5000 });
    expect(node.closest(".invisible")).not.toBeNull();
    measure(node, 100, 50);
    expect(node.closest(".invisible")).toBeNull();
  });

  it("shows a pair with no image to wait for at once", async () => {
    sides = { OLD: refused, NEW: refused };
    mount();
    const [line] = await screen.findAllByText("Too large to preview");
    expect(line.closest(".invisible")).toBeNull();
  });

  it("happens once: a side that leaves and comes back never hides the pair", async () => {
    sides = { OLD: image("old"), "": image("new") };
    const revs = { old: "OLD", new: null };
    const pane = await onScreen({ props: { revs } });
    const { queryKey } = fileAtRevOptions("/repo", null, "a.png");
    // Gone and back, the image is a new one that has not measured.
    act(() => void pane.client.setQueryData(queryKey, null));
    expect((await screen.findByAltText("Deleted")).closest(".invisible")).toBe(
      null,
    );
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

  it("isn't undone by a Retry of one side", async () => {
    sides = { OLD: "fails", NEW: image("new") };
    mount();
    measure(await screen.findByAltText("New", {}, { timeout: 5000 }), 100, 50);
    sides.OLD = "pends";
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull(),
    );
    expect(hiddenAt("New")).toBe(false);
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

describe("the overlaid views", () => {
  it.each(["swipe", "onion-skin", "difference"] as const)(
    "%s lays both images in one frame at one scale, with captions and no opener",
    async (view) => {
      await onScreen({ view, sizes: { old: [16, 16], new: [1024, 768] } });
      const frame = frameOf("Old");
      expect(frameOf("New")).toBe(frame);
      expect(frame.style.aspectRatio).toBe("1024 / 768");
      expect(frame.style.width).toContain("1024px");
      expect(img("Old").parentElement?.style.width).toBe("1.5625%");
      expect(img("New").parentElement?.style.width).toBe("100%");
      // Each label and its size share one line, Old's first.
      const caption = (text: string) => screen.getByText(text).parentElement;
      const [old, next] = [
        caption("16 × 16 · 2.0 KB"),
        caption("1024 × 768 · 2.0 KB"),
      ];
      expect(old?.textContent).toMatch(/^Old16 × 16/);
      expect(next?.textContent).toMatch(/^New1024 × 768/);
      expect(old?.nextElementSibling).toBe(next);
      expect(openers()).toHaveLength(0);
      fireEvent.click(img("New"));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(img("Old").getAttribute("draggable")).toBe("false");
    },
  );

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
        "1",
        "50",
      ]);
      const row = input.parentElement as HTMLElement;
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
      expect(screen.queryByText(/^Black areas/)).toBeNull();
    },
  );

  it("Difference has no slider and says what black means", async () => {
    await onScreen({ view: "difference" });
    expect(slider()).toBeNull();
    expect(screen.getByText("Black areas are the same in both.")).toBeTruthy();
  });

  it("gives Onion skin's New layer a background of its own", async () => {
    await onScreen({ view: "onion-skin" });
    const layer = img("New").closest("figure");
    expect(layer?.className).toContain("bg-background");
    // jsdom drops the gradient itself; its tile size stands for it.
    expect(layer?.style.backgroundSize).toBe("16px 16px");
    expect(img("Old").closest("figure")?.style.backgroundSize).toBe("");
  });

  it("keeps the drag and the slider on one position, clamped to the frame", async () => {
    await onScreen({ view: "swipe" });
    const frame = frameOf("New");
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue({
      left: 100,
      width: 1000,
    } as DOMRect);
    const press = { pointerId: 1, isPrimary: true, button: 0, buttons: 1 };
    fireEvent.pointerMove(frame, { ...press, clientX: 900 });
    expect(position()).toBe(0.5);
    fireEvent.pointerDown(frame, { ...press, button: 2, clientX: 900 });
    fireEvent.pointerDown(frame, { ...press, isPrimary: false, clientX: 900 });
    expect(position()).toBe(0.5);
    fireEvent.pointerDown(img("New"), { ...press, clientX: 354 });
    expect(position()).toBeCloseTo(0.254);
    expect(slider()?.value).toBe("25");
    fireEvent.pointerMove(frame, { ...press, clientX: 5000 });
    expect(position()).toBe(1);
    fireEvent.pointerMove(frame, { ...press, clientX: -40 });
    expect(slider()?.value).toBe("0");
    // A release the page never saw: still captured, no button down.
    fireEvent.pointerMove(frame, { ...press, buttons: 0, clientX: 600 });
    expect(position()).toBe(0);
    captured.clear();
    fireEvent.pointerMove(frame, { ...press, clientX: 600 });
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
    const press = { pointerId: 4, isPrimary: true, button: 0, buttons: 1 };
    fireEvent.pointerDown(frame, { ...press, clientX: 70 });
    fireEvent.pointerMove(frame, { ...press, clientX: 75 });
    expect(position()).toBe(0.75);
    // Another finger's cancel is not this press's.
    fireEvent.pointerCancel(frame, { pointerId: 5 });
    expect(position()).toBe(0.75);
    fireEvent.pointerCancel(frame, { pointerId: 4 });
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

  it("gives an SVG in Side by side a width, which it may not carry itself", async () => {
    const svg: FileBytes = { ...image("<svg/>"), mime: "image/svg+xml" };
    sides = { OLD: svg, NEW: image("new") };
    const pane = await onScreen({
      sizes: { old: [225, 150], new: [225, 150] },
    });
    expect(img("Old").style.width).toBe("min(225px, 90vh)");
    expect(img("New").style.width).toBe("");
    await pane.storeView("swipe");
    expect(img("Old").style.width).toBe("");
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
