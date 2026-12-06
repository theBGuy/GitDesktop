import { describe, expect, it } from "vitest";
import { taskRowLabels } from "@/features/activity/task-row-labels";

const row = (folder: string, repoName: string) => ({ folder, repoName });

describe("taskRowLabels", () => {
  it("is the repository name when no other row shares it", () => {
    expect(
      taskRowLabels([row("C:/x/alpha", "alpha"), row("C:/x/beta", "beta")]),
    ).toEqual(["alpha", "beta"]);
  });

  it("tells two collisions apart, each by its own shortest tail", () => {
    expect(
      taskRowLabels([
        row("C:/client-a/app", "app"),
        row("C:/client-b/app", "app"),
        row("C:/work/api", "api"),
        row("D:/old/api", "api"),
        row("C:/x/web", "web"),
      ]),
    ).toEqual(["client-a/app", "client-b/app", "work/api", "old/api", "web"]);
  });

  it("goes three deep when the two levels above match", () => {
    expect(
      taskRowLabels([
        row("/home/u/a/src/app", "app"),
        row("/home/u/b/src/app", "app"),
      ]),
    ).toEqual(["a/src/app", "b/src/app"]);
  });

  it("treats names differing only in case as the same name, keeping each spelling", () => {
    expect(
      taskRowLabels([
        row("C:/Client-A/App", "App"),
        row("C:/client-b/app", "app"),
      ]),
    ).toEqual(["Client-A/App", "client-b/app"]);
  });

  it("labels a worktree and its main checkout by their own folders", () => {
    expect(
      taskRowLabels([
        row("C:/repos/app", "app"),
        row("C:/repos/app/.gitdesktop/worktrees/feat-x", "app"),
      ]),
    ).toEqual(["app", "feat-x"]);
  });

  it("splits on a backslash only on Windows", () => {
    const rows = [row("C:\\a\\app", "app"), row("C:\\b\\app", "app")];
    expect(taskRowLabels(rows, true)).toEqual(["a/app", "b/app"]);
    expect(
      taskRowLabels(
        [row("/srv/a\\app", "app"), row("/srv/b\\app", "app")],
        false,
      ),
    ).toEqual(["a\\app", "b\\app"]);
  });

  it("uses the whole path for a folder that is the tail of another", () => {
    expect(
      taskRowLabels([row("/app", "app"), row("/x/app", "app")], false),
    ).toEqual(["app", "x/app"]);
  });
});
