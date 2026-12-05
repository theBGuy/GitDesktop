import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** Whether RepositoryView's "a task is running" dot reads the OPEN folder's run
 *  and no app-wide read survives beside it. No suite renders RepositoryView,
 *  so the read is pinned by shape; `runForFolder` itself is tested by
 *  behaviour in task-run-store.test.ts. */
function readsOpenFolderRun(source: string): boolean {
  const text = source.replace(/\s+/g, " ");
  return (
    /const taskRunning = useTaskRunStore\( \(s\) => runForFolder\(s, repoPath\)\?\.status === "running", \);/.test(
      text,
    ) &&
    /const repoPath = useUiStore\(\(s\) => s\.repoPath\);/.test(text) &&
    !text.includes("activeRun")
  );
}

describe("RepositoryView's running-task read", () => {
  const source = readFileSync(
    "src/features/repository/RepositoryView.tsx",
    "utf8",
  );

  it("reads the open folder's run", () => {
    expect(readsOpenFolderRun(source)).toBe(true);
  });

  it("rejects the app-wide read (in-memory mutation)", () => {
    const reverted = source.replace(
      /useTaskRunStore\(\s*\(s\) => runForFolder\(s, repoPath\)\?\.status === "running",\s*\)/,
      'useTaskRunStore((s) => s.activeRun?.status === "running")',
    );
    expect(reverted).not.toBe(source);
    expect(readsOpenFolderRun(reverted)).toBe(false);
  });
});
