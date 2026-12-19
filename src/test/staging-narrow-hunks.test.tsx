import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { DiffViewer } from "@/features/diff/DiffViewer";
import {
  DIFF_ROWS_ROOT_CLASS,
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

beforeAll(stubCanvas);

const HEAD =
  "diff --git a/x b/x\nindex 1111aaa..2222bbb 100644\n--- a/x\n+++ b/x\n";
/** Two hunks past line one: each `@@` row hosts its buttons in an overlay. */
const TWO_HUNKS =
  `${HEAD}@@ -5,3 +5,3 @@ fn one\n l5\n-l6\n+L6\n l7\n` +
  "@@ -20,3 +20,3 @@ fn two\n l20\n-l21\n+L21\n l22\n";
/** One hunk on line one: the pane-top bar holds its buttons, no overlay. */
const FIRST_LINE = `${HEAD}@@ -1 +1 @@\n-target\n+other\n`;

const fileOf = (n: number, at: (i: number) => string) =>
  `${Array.from({ length: n }, (_, i) => at(i + 1)).join("\n")}\n`;
/** The whole-file sides content mode reads, per diff. */
const SIDES = {
  [TWO_HUNKS]: {
    old: fileOf(25, (i) => `l${i}`),
    new: fileOf(25, (i) => (i === 6 || i === 21 ? `L${i}` : `l${i}`)),
  },
  [FIRST_LINE]: { old: "target\n", new: "other\n" },
};

function renderViewer(text: string, staged = false) {
  const sides = SIDES[text];
  vi.mocked(gitFileBase64).mockImplementation(
    async (_repo, rev) =>
      ({
        base64: btoa(rev === "HEAD" ? sides.old : sides.new),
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
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(gitBlobSizes).mockResolvedValue({ oldSize: 7, newSize: 7 });
});

afterEach(() => {
  vi.restoreAllMocks();
});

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
    expect(root?.classList.contains(DIFF_ROWS_ROOT_CLASS)).toBe(true);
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
    const stage = await screen.findAllByRole("button", { name: "Stage hunk" });
    const discard = screen.getAllByRole("button", { name: "Discard…" });
    expect(stage.length).toBe(discard.length);
    expect(screen.queryByRole("button", { name: /Unstage/ })).toBeNull();
    for (const button of stage) {
      const [full, short] = Array.from(button.querySelectorAll("span"));
      expect(full.textContent).toBe("Stage hunk");
      expect(full.classList.contains("@max-[28rem]/staging-pane:sr-only")).toBe(
        true,
      );
      expect(short.textContent).toBe("Stage");
      expect(short.getAttribute("aria-hidden")).toBe("true");
      expect(short.classList.contains("hidden")).toBe(true);
      expect(short.classList.contains("@max-[28rem]/staging-pane:inline")).toBe(
        true,
      );
    }
  });

  it("names a staged diff's only hunk button Unstage hunk", async () => {
    renderViewer(TWO_HUNKS, true);
    const unstage = await screen.findAllByRole("button", {
      name: "Unstage hunk",
    });
    expect(unstage.length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Stage hunk" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Discard…" })).toBeNull();
  });

  it("reserves the measured room of the row-hosted overlay", async () => {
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
          return { ...box, left: 130.4, toJSON } as DOMRect;
        return rect;
      },
    );
    renderViewer(TWO_HUNKS);
    await screen.findAllByRole("button", { name: "Stage hunk" });
    expect(document.querySelector("[data-hunk-overlay]")).not.toBeNull();
    await waitFor(() =>
      expect(stagingContainer()?.style.getPropertyValue(HUNK_RESERVE_VAR)).toBe(
        "178px",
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
});
