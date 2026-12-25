// The suites draw diffs with the code a release ships. As published, the diff
// library's store has a development build whose effect cleanups differ, so a
// test over that build can't see a release whose patch is missing.
import { DiffModeEnum, DiffView } from "@git-diff-view/react";
import { render } from "@testing-library/react";
import { beforeAll, expect, it } from "vitest";
import { stubCanvas } from "./canvas-stub";

beforeAll(stubCanvas);

const HUNK = `--- a/a.txt
+++ b/a.txt
@@ -1,1 +1,1 @@
-old
+new
`;

interface Hook {
  memoizedState: unknown;
  next: Hook | null;
}
interface Fiber {
  memoizedState: unknown;
  return: Fiber | null;
}
/** One component's subscription to the store. */
interface Controller {
  setActive: (active: boolean) => void;
  _devVersion?: string;
}

/** The store subscriptions held by the components above `el`. */
function controllersAbove(el: Element) {
  const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
  const found: Controller[] = [];
  let fiber = (el as unknown as Record<string, Fiber | null>)[key ?? ""];
  for (; fiber; fiber = fiber.return) {
    let hook = fiber.memoizedState as Hook | null;
    // A class or host component's state is no hook list.
    while (hook && typeof hook === "object" && "next" in hook) {
      const memo: unknown = Array.isArray(hook.memoizedState)
        ? hook.memoizedState[0]
        : null;
      if (memo && typeof memo === "object" && "setActive" in memo)
        found.push(memo as Controller);
      hook = hook.next;
    }
  }
  return found;
}

it("draws a diff on the store's release code", () => {
  render(
    <DiffView
      data={{ hunks: [HUNK] }}
      diffViewMode={DiffModeEnum.Unified}
      diffViewAddWidget
    />,
  );
  const cell = document.querySelector("[data-line-new-num]");
  if (!cell) throw new Error("no row drawn");
  const controllers = controllersAbove(cell);
  expect(controllers.length).toBeGreaterThan(0);
  // Only the store's development code stamps its subscriptions with a version.
  expect(controllers.map((c) => c._devVersion)).toEqual(
    controllers.map(() => undefined),
  );
});
