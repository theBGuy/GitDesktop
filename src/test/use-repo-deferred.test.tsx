import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useRepoDeferred } from "@/features/repository/use-repo-deferred";

type Entry = readonly [repo: string | null, shown: string | null];

/** Every render's (repoPath, returned value), logged during render so the
 *  urgent render React shows before a deferred value catches up is kept. */
let log: Entry[] = [];

function Probe({ repo, value }: { repo: string | null; value: string | null }) {
  "use no memo";
  log.push([repo, useRepoDeferred(value, repo)]);
  return null;
}

function mount(repo: string, value: string | null) {
  const view = render(<Probe repo={repo} value={value} />);
  return (nextRepo: string, nextValue: string | null) => {
    log = [];
    act(() => view.rerender(<Probe repo={nextRepo} value={nextValue} />));
    return log;
  };
}

afterEach(() => {
  cleanup();
  log = [];
});

describe("useRepoDeferred", () => {
  it("never pairs the arriving repository with the departing one's item", () => {
    const move = mount("A", "a");
    const renders = move("B", "b");
    expect(renders).not.toContainEqual(["B", "a"]);
    expect(renders.at(-1)).toEqual(["B", "b"]);
  });

  it("keeps the lag for a change of item inside one repository", () => {
    const move = mount("A", "a");
    const renders = move("A", "a2");
    expect(renders[0]).toEqual(["A", "a"]);
    expect(renders.at(-1)).toEqual(["A", "a2"]);
  });

  it("falls back to the live item while the deferred one is null", () => {
    const move = mount("A", null);
    const renders = move("A", "x");
    expect(renders).not.toContainEqual(["A", null]);
    expect(renders.at(-1)).toEqual(["A", "x"]);
  });
});
