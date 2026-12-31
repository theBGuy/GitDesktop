import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DiffSurface } from "@/features/diff/DiffSurface";
import { handle } from "@/features/diff/highlight-worker";
import {
  djb2,
  type HighlightWorkRequest,
  type HighlightWorkResponse,
} from "@/features/diff/highlight-worker-shared";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { stubCanvas } from "./canvas-stub";

// Wide enough for split, which a narrow pane draws as unified.
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, 1000],
}));

/** The real worker's work, on this thread. */
class InlineWorker {
  onmessage: ((e: { data: HighlightWorkResponse }) => void) | null = null;
  postMessage(req: HighlightWorkRequest) {
    void handle(req).then((result) =>
      this.onmessage?.({ data: { id: req.id, result } }),
    );
  }
}

beforeAll(() => {
  stubCanvas();
  vi.stubGlobal("Worker", InlineWorker);
});
afterAll(() => vi.unstubAllGlobals());

// Past the main thread's color budget, so the worker is asked.
const PADDING = Array.from({ length: 150 }, () => `//${"x".repeat(1000)}`);

const added = (name: string) =>
  [
    "--- /dev/null",
    "+++ b/row.tsx",
    "@@ -0,0 +1,151 @@",
    `+export const ${name} = 1;`,
    ...PADDING.map((line) => `+${line}`),
    "",
  ].join("\n");

const changed = (old: string, now: string) =>
  [
    "--- a/row.tsx",
    "+++ b/row.tsx",
    "@@ -1,151 +1,151 @@",
    `-export const ${old} = 1;`,
    `+export const ${now} = 1;`,
    ...PADDING.map((line) => ` ${line}`),
    "",
  ].join("\n");

function open(text: string, mode: "unified" | "split") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, {
    ...DEFAULT_SETTINGS,
    diffViewMode: mode,
  });
  const ui = (shown: string) => (
    <QueryClientProvider client={client}>
      <DiffSurface
        filePath="row.tsx"
        diff={
          {
            data: {
              filePath: "row.tsx",
              isBinary: false,
              isTruncated: false,
              text: shown,
            },
            isPending: false,
            isError: false,
          } as ComponentProps<typeof DiffSurface>["diff"]
        }
      />
    </QueryClientProvider>
  );
  const { rerender } = render(ui(text));
  return (next: string) => rerender(ui(next));
}

/** The side of each cell of the `export` rows, row by row, in each layout. */
const LAYOUT = {
  unified: {
    changed: [
      [undefined, undefined],
      [undefined, undefined],
    ],
    added: [[undefined, undefined]],
  },
  split: {
    changed: [["old", "old", "new", "new"]],
    added: [["old", "new", "new"]],
  },
};

/** Waits until the `export` rows are laid out as `layout` and show `names` with
 *  the worker's colors on. */
const showsColored = (names: string[], layout: (string | undefined)[][]) =>
  waitFor(
    () => {
      const cells = [
        ...document.querySelectorAll<HTMLElement>("[data-operator]"),
      ].flatMap((mark) => {
        const cell = mark.closest("td");
        return cell?.textContent?.includes("export const") ? [cell] : [];
      });
      const rows = new Set(cells.map((cell) => cell.closest("tr")));
      expect(
        [...rows].map((row) =>
          [...(row?.cells ?? [])].map((cell) => cell.dataset.side),
        ),
      ).toEqual(layout);
      expect(
        cells.map(
          (cell) => /const (\w+) = 1;/.exec(cell.textContent ?? "")?.[1],
        ),
      ).toEqual(names);
      for (const cell of cells) {
        expect(cell.innerHTML).toContain("--gd-syn-keyword");
      }
    },
    { timeout: 10_000 },
  );

describe.each(["unified", "split"] as const)(
  "a large diff in %s view, over texts that share a hash",
  { timeout: 30_000 },
  (mode) => {
    it("shows each side's own text", async () => {
      expect(djb2("export const aB")).toBe(djb2("export const ba"));
      open(changed("aB", "ba"), mode);
      await showsColored(["aB", "ba"], LAYOUT[mode].changed);
    });

    it("shows the new text when the open diff changes", async () => {
      expect(djb2(added("aB"))).toBe(djb2(added("ba")));
      const change = open(added("aB"), mode);
      await showsColored(["aB"], LAYOUT[mode].added);
      change(added("ba"));
      await showsColored(["ba"], LAYOUT[mode].added);
    });
  },
);
