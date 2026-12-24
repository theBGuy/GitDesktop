import { describe, expect, it } from "vitest";
import { mergeSamePathEntries } from "@/features/agent/panel/worktree-entries";
import type { ChangeKind, FileEntry } from "@/lib/git/types";

describe("mergeSamePathEntries", () => {
  const e = (
    path: string,
    staged: ChangeKind | null,
    unstaged: ChangeKind | null,
    extra: Partial<FileEntry> = {},
  ): FileEntry => ({ path, staged, unstaged, ...extra });

  it("folds two records of one path into one, at the first record's place", () => {
    expect(
      mergeSamePathEntries([
        e("b.ts", null, "modified"),
        e("src/a.ts", "deleted", null),
        e("z.ts", "modified", null),
        e("src/a.ts", null, "untracked"),
      ]),
    ).toEqual([
      e("b.ts", null, "modified"),
      e("src/a.ts", "deleted", "untracked"),
      e("z.ts", "modified", null),
    ]);
  });

  it("leaves unrelated paths as they came, the same objects", () => {
    const list = [e("a.ts", null, "modified"), e("b.ts", "added", null)];
    const merged = mergeSamePathEntries(list);
    expect(merged).toEqual(list);
    expect(merged[0]).toBe(list[0]);
    expect(merged[1]).toBe(list[1]);
  });

  it("keeps an origPath or submodule from whichever record carries it", () => {
    const submodule = { commitChanged: true } as FileEntry["submodule"];
    expect(
      mergeSamePathEntries([
        e("n.ts", "renamed", null),
        e("n.ts", null, "untracked", { origPath: "o.ts", submodule }),
      ]),
    ).toEqual([
      e("n.ts", "renamed", "untracked", { origPath: "o.ts", submodule }),
    ]);
    expect(
      mergeSamePathEntries([
        e("n.ts", "renamed", null, { origPath: "o.ts", submodule }),
        e("n.ts", null, "untracked"),
      ]),
    ).toEqual([
      e("n.ts", "renamed", "untracked", { origPath: "o.ts", submodule }),
    ]);
    expect(
      mergeSamePathEntries([
        e("p.ts", "deleted", null),
        e("p.ts", null, "untracked"),
      ])[0],
    ).not.toHaveProperty("origPath");
  });
});
