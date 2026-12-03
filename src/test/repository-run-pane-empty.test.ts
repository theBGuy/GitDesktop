import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ciRunNoun, RUN_PANE_EMPTY } from "@/features/actions/status";

describe("the Actions tab's empty detail pane", () => {
  it("names a pipeline on GitLab and Bitbucket", () => {
    expect(RUN_PANE_EMPTY[ciRunNoun("gitlab")]).toBe("Select a pipeline");
    expect(RUN_PANE_EMPTY[ciRunNoun("bitbucket")]).toBe("Select a pipeline");
  });

  it("names a workflow run on GitHub and an unknown host", () => {
    expect(RUN_PANE_EMPTY[ciRunNoun("github")]).toBe("Select a workflow run");
    expect(RUN_PANE_EMPTY[ciRunNoun(undefined)]).toBe("Select a workflow run");
  });
});

/** Whether RepositoryView's run placeholder takes its message from the shown
 *  provider's noun and no copy of the GitHub wording survives beside it. No
 *  suite renders RepositoryView, so its call site is pinned by shape. */
function paneReadsShownNoun(source: string): boolean {
  const text = source.replace(/\s+/g, " ");
  return (
    /<DiffPlaceholder icon=\{PlayIcon\} message=\{RUN_PANE_EMPTY\[ciRunNoun\(shown\)\]\} \/>/.test(
      text,
    ) && !text.includes("Select a workflow run")
  );
}

describe("RepositoryView's run placeholder", () => {
  const source = readFileSync(
    "src/features/repository/RepositoryView.tsx",
    "utf8",
  );

  it("renders RUN_PANE_EMPTY under the shown provider's noun", () => {
    expect(paneReadsShownNoun(source)).toBe(true);
  });

  it("rejects the literal GitHub wording (in-memory mutation)", () => {
    const reverted = source.replace(
      "message={RUN_PANE_EMPTY[ciRunNoun(shown)]}",
      'message="Select a workflow run"',
    );
    expect(reverted).not.toBe(source);
    expect(paneReadsShownNoun(reverted)).toBe(false);
    const rawProbe = source.replace(
      "RUN_PANE_EMPTY[ciRunNoun(shown)]",
      "RUN_PANE_EMPTY[ciRunNoun(provider)]",
    );
    expect(rawProbe).not.toBe(source);
    expect(paneReadsShownNoun(rawProbe)).toBe(false);
  });
});
