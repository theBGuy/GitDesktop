import type { DiffFile } from "@git-diff-view/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { capDiffText } from "@/features/diff/cap-diff";
import { createDiffFile } from "@/features/diff/DiffSurface";
import { DiffViewer } from "@/features/diff/DiffViewer";
import { DiffRowsRoot } from "@/features/diff/diff-rows-root";
import { GUTTER_DIGITS_VAR, gutterDigits } from "@/features/diff/narrow-rows";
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

/** A build whose rows aren't built yet: only the library's lengths answer. */
const unbuilt = (fileLineLength: number) =>
  ({
    unifiedLineLength: 0,
    fileLineLength,
    getUnifiedLine: () => undefined,
  }) as unknown as DiffFile;

const lines = (
  from: number,
  to: number,
  at: (i: number) => string = (i) => `l${i}`,
) => Array.from({ length: to - from + 1 }, (_, i) => at(from + i));

const HEADER = "diff --git a/x b/x\n--- a/x\n+++ b/x";

/** The hosts' build: `createDiffFile`, then both layouts' rows. */
function hostBuild(
  text: string,
  content?: { old: string | null; new: string | null },
) {
  const file = createDiffFile("x", text, undefined, content);
  if (!file) throw new Error("no build");
  file.buildSplitDiffLines();
  file.buildUnifiedDiffLines();
  return file;
}

/** An n-line file with line 2 changed, in content mode. */
function lineTwoChanged(n: number, end: string) {
  const old = `${lines(1, n).join("\n")}${end}`;
  const next = `${lines(1, n, (i) => (i === 2 ? "L2" : `l${i}`)).join("\n")}${end}`;
  return hostBuild(`${HEADER}\n@@ -1,3 +1,3 @@\n l1\n-l2\n+L2\n l3\n`, {
    old,
    new: next,
  });
}

/** An 80-line file whose lines 21-60 are replaced, its hunk carrying
 *  `context` lines on each side: 120 rows either way. */
function fortyReplaced(context: number) {
  const old = `${lines(1, 80).join("\n")}\n`;
  const next = `${lines(1, 80, (i) => (i > 20 && i <= 60 ? `n${i}` : `l${i}`)).join("\n")}\n`;
  const start = 21 - context;
  const count = 40 + 2 * context;
  const body = [
    ...lines(start, 20, (i) => ` l${i}`),
    ...lines(21, 60, (i) => `-l${i}`),
    ...lines(21, 60, (i) => `+n${i}`),
    ...lines(61, 60 + context, (i) => ` l${i}`),
  ];
  const hunk = `@@ -${start},${count} +${start},${count} @@`;
  return hostBuild(`${HEADER}\n${hunk}\n${body.join("\n")}\n`, {
    old,
    new: next,
  });
}

/** A new 100-line file: every row is numbered on the new side only. */
function hundredAdded() {
  const added = lines(1, 100, (i) => `+l${i}`);
  return hostBuild(
    `diff --git a/x b/x\nnew file mode 100644\n--- /dev/null\n+++ b/x\n@@ -0,0 +1,100 @@\n${added.join("\n")}\n`,
    { old: null, new: `${lines(1, 100).join("\n")}\n` },
  );
}

/** A hunk-only diff the cap cuts after a first hunk ending on a blank context
 *  line 1000; the cut text keeps no final newline. */
function cappedAtBlank1000() {
  const first = [
    "@@ -994,7 +994,7 @@",
    ...lines(994, 996, (i) => ` l${i}`),
    "-l997",
    "+L997",
    ...lines(998, 999, (i) => ` l${i}`),
    " ",
  ];
  const second = [
    "@@ -1100,300 +1100,300 @@",
    ...lines(1100, 1399, (i) => ` l${i}`),
  ];
  const capped = capDiffText(
    `${[HEADER, ...first, ...second].join("\n")}\n`,
    200,
  );
  expect(capped.wholeHunks).toBe(1);
  expect(capped.text.endsWith("\n")).toBe(false);
  return hostBuild(capped.text);
}

/** The largest number on one side of a build's unified rows. */
function sideMax(file: DiffFile, side: "oldLineNumber" | "newLineNumber") {
  let max = 0;
  for (let i = 0; i < file.unifiedLineLength; i++)
    max = Math.max(max, file.getUnifiedLine(i)?.[side] ?? 0);
  return max;
}

describe("gutterDigits", () => {
  it("builds each shape at the edge it names", () => {
    // The library counts a final newline's empty segment as a line.
    expect(lineTwoChanged(99, "\n").fileLineLength).toBe(100);
    // With no context the old side is numbered past the file's 80 lines.
    const bare = fortyReplaced(0);
    expect(bare.unifiedLineLength).toBe(120);
    expect(sideMax(bare, "oldLineNumber")).toBe(120);
    expect(sideMax(bare, "newLineNumber")).toBe(80);
    const framed = fortyReplaced(3);
    expect(framed.unifiedLineLength).toBe(120);
    expect(sideMax(framed, "oldLineNumber")).toBe(80);
    const added = hundredAdded();
    expect(sideMax(added, "oldLineNumber")).toBe(0);
    expect(sideMax(added, "newLineNumber")).toBe(100);
    expect(cappedAtBlank1000().diffLineLength).toBe(1000);
  });

  it("covers every line number any expansion can render", () => {
    const cases = [
      ["99 lines, final newline", () => lineTwoChanged(99, "\n"), 2],
      ["99 lines, no final newline", () => lineTwoChanged(99, ""), 2],
      ["100 lines, final newline", () => lineTwoChanged(100, "\n"), 3],
      ["9 lines, final newline", () => lineTwoChanged(9, "\n"), 1],
      ["40 of 80 lines replaced, no context", () => fortyReplaced(0), 3],
      ["40 of 80 lines replaced, three context", () => fortyReplaced(3), 2],
      ["a new 100-line file", hundredAdded, 3],
      ["capped at a blank context line 1000", cappedAtBlank1000, 4],
    ] as const;
    // Compared whole, so a miss names every shape it reaches.
    expect(cases.map(([name, build]) => [name, gutterDigits(build())])).toEqual(
      cases.map(([name, , digits]) => [name, digits]),
    );
  });

  it("takes the library's own bound before the rows are built", () => {
    for (const [file, digits] of [
      [99, 2],
      [100, 3],
      [99999, 5],
      [0, 1],
    ])
      expect(gutterDigits(unbuilt(file)), `${file}`).toBe(digits);
  });
});

/** A rows root over a hand-built `@@` row and an ordinary row. */
function renderRows() {
  const { container } = render(
    <DiffRowsRoot diffFile={unbuilt(999)}>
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
    expect(root.classList.contains("@container/diff-rows")).toBe(true);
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
      expect(root?.classList.contains("@container/diff-rows")).toBe(true);
      expect(root?.style.getPropertyValue(GUTTER_DIGITS_VAR)).toBe("1");
    }
  });
});
