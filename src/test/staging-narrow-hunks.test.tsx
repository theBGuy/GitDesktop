import { readFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DiffViewer } from "@/features/diff/DiffViewer";
import {
  GUTTER_DIGITS_VAR,
  HUNK_RESERVE_VAR,
} from "@/features/diff/narrow-rows";
import {
  type FileBytes,
  gitBlobSizes,
  gitDiffFile,
  gitFileBase64,
  gitStatus,
} from "@/lib/git/api";
import type { RepoStatus } from "@/lib/git/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { stubCanvas } from "./canvas-stub";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitStatus: vi.fn(),
  gitDiffFile: vi.fn(),
  gitBlobSizes: vi.fn(),
  gitFileBase64: vi.fn(),
}));

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

const HEAD =
  "diff --git a/x b/x\nindex 1111aaa..2222bbb 100644\n--- a/x\n+++ b/x\n";
/** Two hunks past line one: each `@@` row hosts its buttons in an overlay. */
const TWO_HUNKS =
  `${HEAD}@@ -5,3 +5,3 @@ fn one\n l5\n-l6\n+L6\n l7\n` +
  "@@ -20,3 +20,3 @@ fn two\n l20\n-l21\n+L21\n l22\n";
/** One hunk on line one: the pane-top bar holds its buttons, no overlay. */
const FIRST_LINE = `${HEAD}@@ -1 +1 @@\n-target\n+other\n`;
/** One hunk past line one: an overlay until the gap above it is expanded,
 *  which moves its buttons into the inline extend row. */
const ONE_HUNK = `${HEAD}@@ -5,3 +5,3 @@ fn one\n l5\n-l6\n+L6\n l7\n`;

const fileOf = (n: number, at: (i: number) => string) =>
  `${Array.from({ length: n }, (_, i) => at(i + 1)).join("\n")}\n`;
/** The whole-file sides content mode reads, per diff. */
const SIDES = {
  [TWO_HUNKS]: {
    old: fileOf(25, (i) => `l${i}`),
    new: fileOf(25, (i) => (i === 6 || i === 21 ? `L${i}` : `l${i}`)),
  },
  [FIRST_LINE]: { old: "target\n", new: "other\n" },
  [ONE_HUNK]: {
    old: fileOf(10, (i) => `l${i}`),
    new: fileOf(10, (i) => (i === 6 ? `L${i}` : `l${i}`)),
  },
};

/** The classes @git-diff-view's unlayered stylesheet gives a display under
 *  `.diff-tailwindcss-wrapper`: inside the library's rows they beat any layered
 *  utility, so a label shown by a variant must carry none of them. */
const LIBRARY_DISPLAY = (() => {
  const css = readFileSync(
    join(
      process.cwd(),
      "node_modules/@git-diff-view/react/styles/diff-view.css",
    ),
    "utf8",
  );
  const names = new Set<string>();
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    if (!/(^|;)\s*display\s*:/.test(body)) continue;
    for (const one of selectors.split(",")) {
      const m = /^\.diff-tailwindcss-wrapper\s+\.([\w-]+)$/.exec(one.trim());
      if (m) names.add(m[1]);
    }
  }
  return names;
})();

/** The short label's class names that the library also gives a display. */
const libraryDisplayClasses = (span: Element) =>
  Array.from(span.classList).filter((c) => LIBRARY_DISPLAY.has(c));

const expands = () =>
  document.querySelectorAll<HTMLElement>('[title^="Expand"]');

/** Reports the staging container 300px wide and the overlay `overlayLeft`
 *  px in (130.4 by default). */
function measureOverlay(overlayLeft: () => number = () => 130.4) {
  const real = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      const rect = real.call(this);
      const { x, y, top, bottom, left, right, width, height } = rect;
      const box = { x, y, top, bottom, left, right, width, height };
      const toJSON = () => box;
      if (this.hasAttribute("data-staging-diff"))
        return { ...box, right: 300, toJSON } as DOMRect;
      if (this.hasAttribute("data-hunk-overlay"))
        return { ...box, left: overlayLeft(), toJSON } as DOMRect;
      return rect;
    },
  );
}

function renderViewer(text: string, staged = false) {
  const sides = SIDES[text];
  // Staged diffs read HEAD against the index (`:0`); unstaged ones read the
  // index against the worktree (`null`).
  const oldRev = staged ? "HEAD" : ":0";
  vi.mocked(gitFileBase64).mockImplementation(
    async (_repo, rev) =>
      ({
        base64: btoa(rev === oldRev ? sides.old : sides.new),
        mime: null,
        tooLarge: false,
      }) as FileBytes,
  );
  vi.mocked(gitDiffFile).mockResolvedValue({
    filePath: "x",
    text,
    isBinary: false,
    isTruncated: false,
  });
  vi.mocked(gitStatus).mockResolvedValue({
    branch: { name: "main", detached: false, oid: null, upstream: null },
    entries: [
      staged
        ? { path: "x", staged: "modified", unstaged: null }
        : { path: "x", staged: null, unstaged: "modified" },
    ],
  } as unknown as RepoStatus);
  useUiStore.setState({
    selectedFile: { path: "x", staged, untracked: false },
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, DEFAULT_SETTINGS);
  return render(
    <QueryClientProvider client={client}>
      <DiffViewer repoPath="/repo" />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  stubCanvas();
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(gitBlobSizes).mockResolvedValue({ oldSize: 7, newSize: 7 });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Records the observers made while it is installed, and what each watches. */
class RecordingResizeObserver {
  static made: RecordingResizeObserver[] = [];
  callback: ResizeObserverCallback;
  watched = new Set<Element>();
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    RecordingResizeObserver.made.push(this);
  }
  observe = (el: Element) => {
    this.watched.add(el);
  };
  unobserve = (el: Element) => {
    this.watched.delete(el);
  };
  disconnect = () => {
    this.watched.clear();
  };
}

const stagingContainer = () =>
  document.querySelector<HTMLElement>("[data-staging-diff]");

describe("staging view in a narrow pane", () => {
  it("renders the library view inside the rows root with the digit count", async () => {
    const { container } = renderViewer(TWO_HUNKS);
    await screen.findAllByRole("button", { name: "Stage hunk" });
    const staging = stagingContainer();
    expect(staging).not.toBeNull();
    const view = container.querySelector(".diff-tailwindcss-wrapper");
    const root = view?.closest<HTMLElement>("[data-diff-rows]");
    expect(root).toBeTruthy();
    expect(root?.parentElement).toBe(staging);
    expect(root?.classList.contains("@container/diff-rows")).toBe(true);
    expect(root?.style.getPropertyValue(GUTTER_DIGITS_VAR)).toBe("2");
  });

  it("keeps the library's gutter variable and hunk text div (upgrade tripwire)", async () => {
    const { container } = renderViewer(TWO_HUNKS);
    await screen.findAllByRole("button", { name: "Stage hunk" });
    const table = container.querySelector<HTMLElement>(
      ".unified-diff-table-wrapper",
    );
    expect(table).not.toBeNull();
    expect(
      table?.style.getPropertyValue("--diff-aside-width--").trim(),
    ).not.toBe("");
    expect(
      container.querySelector(
        "tr.diff-line-hunk td.diff-line-hunk-content > div",
      ),
    ).not.toBeNull();
  });

  it("names the unstaged hunk buttons in full, with a hidden short copy", async () => {
    renderViewer(TWO_HUNKS);
    // Both hunks keep their actions.
    await waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: "Stage hunk" }),
      ).toHaveLength(2),
    );
    const stage = screen.getAllByRole("button", { name: "Stage hunk" });
    expect(screen.getAllByRole("button", { name: "Discard…" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /Unstage/ })).toBeNull();
    for (const button of stage) {
      // The width queries below name a container the pane really declares.
      expect(
        button.closest('[class~="@container/staging-pane"]'),
      ).not.toBeNull();
      const [full, short] = Array.from(button.querySelectorAll("span"));
      expect(full.textContent).toBe("Stage hunk");
      expect(full.classList.contains("@max-[28rem]/staging-pane:sr-only")).toBe(
        true,
      );
      expect(short.textContent).toBe("Stage");
      expect(short.getAttribute("aria-hidden")).toBe("true");
      expect(short.classList.contains("@min-[28rem]/staging-pane:hidden")).toBe(
        true,
      );
    }
  });

  it("names a staged diff's only hunk button Unstage hunk", async () => {
    renderViewer(TWO_HUNKS, true);
    // Both hunks keep their action.
    await waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: "Unstage hunk" }),
      ).toHaveLength(2),
    );
    expect(screen.queryByRole("button", { name: "Stage hunk" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Discard…" })).toBeNull();
  });

  for (const staged of [false, true]) {
    const label = staged ? "Unstage hunk" : "Stage hunk";
    it(`shows the short label of an inline ${label} button inside the library's rows`, async () => {
      expect(LIBRARY_DISPLAY.has("hidden")).toBe(true);
      renderViewer(ONE_HUNK, staged);
      await waitFor(() => expect(expands().length).toBeGreaterThan(0), {
        timeout: 10_000,
      });
      const user = userEvent.setup();
      for (let i = 0; i < 20 && expands().length > 0; i++)
        await user.click(expands()[0]);
      const inline = await waitFor(() => {
        const found = screen
          .getAllByRole("button", { name: label })
          .find((b) => b.closest(".diff-tailwindcss-wrapper") !== null);
        expect(found).toBeTruthy();
        return found as HTMLElement;
      });
      const short = inline.querySelector("span[aria-hidden]");
      expect(short?.textContent).toBe(staged ? "Unstage" : "Stage");
      expect(libraryDisplayClasses(short as Element)).toEqual([]);
    });
  }

  it("reserves the measured room of the row-hosted overlay", async () => {
    measureOverlay();
    renderViewer(TWO_HUNKS);
    await screen.findAllByRole("button", { name: "Stage hunk" });
    expect(document.querySelector("[data-hunk-overlay]")).not.toBeNull();
    await waitFor(() =>
      expect(stagingContainer()?.style.getPropertyValue(HUNK_RESERVE_VAR)).toBe(
        "178px",
      ),
    );
  });

  it("re-measures the reserve when the overlay grows inside an unchanged container", async () => {
    RecordingResizeObserver.made = [];
    vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
    let overlayLeft = 130.4;
    measureOverlay(() => overlayLeft);
    renderViewer(TWO_HUNKS);
    await waitFor(() =>
      expect(stagingContainer()?.style.getPropertyValue(HUNK_RESERVE_VAR)).toBe(
        "178px",
      ),
    );
    const overlay = document.querySelector("[data-hunk-overlay]");
    const observers = RecordingResizeObserver.made.filter(
      (o) => overlay !== null && o.watched.has(overlay),
    );
    expect(observers).toHaveLength(1);
    // Longer labels: the overlay starts 36px further left, the container's
    // box as it was.
    overlayLeft = 94.4;
    // Read inside the notification's own task: no animation frame has run, so
    // a reserve written only by the frame's measure would still read 178px.
    let atNotification = "";
    act(() => {
      observers[0].callback([], observers[0] as unknown as ResizeObserver);
      atNotification =
        stagingContainer()?.style.getPropertyValue(HUNK_RESERVE_VAR) ?? "";
    });
    expect(atNotification).toBe("214px");
    await waitFor(() =>
      expect(stagingContainer()?.style.getPropertyValue(HUNK_RESERVE_VAR)).toBe(
        "214px",
      ),
    );
  });

  it("reserves nothing when no overlay is mounted", async () => {
    renderViewer(FIRST_LINE);
    await screen.findAllByRole("button", { name: "Stage hunk" });
    expect(document.querySelector("[data-hunk-overlay]")).toBeNull();
    expect(stagingContainer()?.style.getPropertyValue(HUNK_RESERVE_VAR)).toBe(
      "",
    );
  });

  it("drops the reserve once the overlay's buttons move inline", async () => {
    measureOverlay();
    renderViewer(ONE_HUNK);
    await waitFor(() =>
      expect(stagingContainer()?.style.getPropertyValue(HUNK_RESERVE_VAR)).toBe(
        "178px",
      ),
    );
    const staging = stagingContainer();
    const user = userEvent.setup();
    for (let i = 0; i < 20 && expands().length > 0; i++)
      await user.click(expands()[0]);
    await waitFor(() =>
      expect(document.querySelector("[data-hunk-overlay]")).toBeNull(),
    );
    expect(stagingContainer()).toBe(staging);
    await waitFor(() =>
      expect(staging?.style.getPropertyValue(HUNK_RESERVE_VAR)).toBe(""),
    );
  });
});
