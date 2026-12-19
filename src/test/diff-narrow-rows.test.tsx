import type { DiffFile } from "@git-diff-view/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DiffViewer } from "@/features/diff/DiffViewer";
import { DiffRowsRoot } from "@/features/diff/diff-rows-root";
import {
  DIFF_ROWS_ROOT_CLASS,
  GUTTER_DIGITS_VAR,
  gutterDigits,
} from "@/features/diff/narrow-rows";
import { gitBlobSizes, gitDiffFile, gitStatus } from "@/lib/git/api";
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
}));

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

beforeAll(stubCanvas);

const sizes = (unifiedLineLength: number, fileLineLength: number) =>
  ({ unifiedLineLength, fileLineLength }) as DiffFile;

describe("gutterDigits", () => {
  it("counts the digits of the larger of the two fields", () => {
    for (const [unified, file, digits] of [
      [9, 0, 1],
      [12, 99, 2],
      [150, 99, 3],
      [40, 999, 3],
      [40, 9999, 4],
      [40, 99999, 5],
      [0, 0, 1],
    ])
      expect(gutterDigits(sizes(unified, file)), `${unified}/${file}`).toBe(
        digits,
      );
  });
});

/** A rows root over a hand-built `@@` row and an ordinary row. */
function renderRows() {
  const { container } = render(
    <DiffRowsRoot diffFile={sizes(40, 999)}>
      <table>
        <tbody>
          <tr className="diff-line-hunk">
            <td className="diff-line-hunk-content">
              <div data-testid="hunk"> @@ -1,3 +1,3 @@ fn one </div>
            </td>
          </tr>
          <tr>
            <td>
              <span data-testid="code">let a = 1;</span>
            </td>
          </tr>
        </tbody>
      </table>
    </DiffRowsRoot>,
  );
  const root = container.firstElementChild as HTMLElement;
  return { root, hunk: screen.getByTestId("hunk") };
}

function clip(el: HTMLElement, scrollWidth: number, clientWidth: number) {
  Object.defineProperty(el, "scrollWidth", {
    configurable: true,
    value: scrollWidth,
  });
  Object.defineProperty(el, "clientWidth", {
    configurable: true,
    value: clientWidth,
  });
}

describe("DiffRowsRoot", () => {
  it("is the diff-rows container carrying the file's digit count", () => {
    const { root } = renderRows();
    expect(root.hasAttribute("data-diff-rows")).toBe(true);
    expect(root.classList.contains(DIFF_ROWS_ROOT_CLASS)).toBe(true);
    expect(root.style.getPropertyValue(GUTTER_DIGITS_VAR)).toBe("3");
  });

  it("titles a clipped hunk row with its trimmed text", () => {
    const { hunk } = renderRows();
    clip(hunk, 400, 200);
    fireEvent.mouseOver(hunk);
    expect(hunk.getAttribute("title")).toBe("@@ -1,3 +1,3 @@ fn one");
  });

  it("removes the title from an unclipped hunk row, never blanking it", () => {
    const { hunk } = renderRows();
    hunk.title = "stale";
    clip(hunk, 200, 200);
    fireEvent.mouseOver(hunk);
    expect(hunk.hasAttribute("title")).toBe(false);
  });

  it("leaves every other target alone", () => {
    const { hunk } = renderRows();
    const code = screen.getByTestId("code");
    clip(hunk, 400, 200);
    clip(code, 400, 200);
    fireEvent.mouseOver(code);
    expect(code.hasAttribute("title")).toBe(false);
    expect(hunk.hasAttribute("title")).toBe(false);
  });
});

/** A symlink at x replaced by a binary file: the staging view falls back to
 *  the read-only surface, whose rows render through RenderedDiff. */
const TYPECHANGE =
  "diff --git a/x b/x\ndeleted file mode 120000\nindex 3333ccc..0000000\n" +
  "--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-target\n" +
  "diff --git a/x b/x\nnew file mode 100644\nindex 0000000..4444ddd\n" +
  "Binary files /dev/null and b/x differ\n";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(gitBlobSizes).mockResolvedValue({ oldSize: null, newSize: 7 });
  vi.mocked(gitStatus).mockResolvedValue({
    branch: { name: "main", detached: false, oid: null, upstream: null },
    entries: [{ path: "x", staged: null, unstaged: "modified" }],
  } as unknown as RepoStatus);
  useUiStore.setState({
    selectedFile: { path: "x", staged: false, untracked: false },
  });
});

describe("the read-only surface", () => {
  it("renders its library view inside the rows root", async () => {
    vi.mocked(gitDiffFile).mockResolvedValue({
      filePath: "x",
      text: TYPECHANGE,
      isBinary: true,
      isTruncated: false,
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(settingsKeys.settings, DEFAULT_SETTINGS);
    const { container } = render(
      <QueryClientProvider client={client}>
        <DiffViewer repoPath="/repo" />
      </QueryClientProvider>,
    );
    await screen.findByText("target");
    expect(container.querySelector("[data-staging-diff]")).toBeNull();
    const views = container.querySelectorAll(".diff-tailwindcss-wrapper");
    expect(views.length).toBeGreaterThan(0);
    for (const view of views) {
      const root = view.closest<HTMLElement>("[data-diff-rows]");
      expect(root?.classList.contains(DIFF_ROWS_ROOT_CLASS)).toBe(true);
      expect(root?.style.getPropertyValue(GUTTER_DIGITS_VAR)).toBe("1");
    }
  });
});
