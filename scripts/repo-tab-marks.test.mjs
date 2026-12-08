// Pins a hidden tab's pure mark model: the count's text and the dot's two
// counts (which inbox rows and finished runs belong to the tab), plus the mark
// labels. Imports straight from `src/` under Node's type stripping, so both
// files stay import-free; stdlib test runner only (the `guards` job has no
// install).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  changedFilesLabel,
  tabDotText,
  tabMarksText,
  tasksFinishedLabel,
  unreadNotificationsLabel,
} from "../src/features/repo-tabs/strings.ts";
import {
  countMarkText,
  tabDotCounts,
} from "../src/features/repo-tabs/tab-model.ts";

const ID = "C:\\Repos\\Demo\\.git";
const MAIN = "C:\\Repos\\Demo";
const WT = "C:\\Repos\\demo-wt";

/** An unread row of the tab's repository, newer than the boundary. */
const row = (over = {}) => ({
  read: false,
  ts: 200,
  kind: "pr-review-requested",
  repoPath: MAIN,
  ...over,
});

const counts = (over = {}) =>
  tabDotCounts({
    identity: ID,
    folders: [MAIN, WT],
    since: 100,
    ackedRuns: new Set(),
    rows: [],
    hiddenKinds: null,
    runs: [],
    ...over,
  });

test("countMarkText: the number up to 99, 99+ past it", () => {
  assert.equal(countMarkText(1), "1");
  assert.equal(countMarkText(42), "42");
  assert.equal(countMarkText(99), "99");
  assert.equal(countMarkText(100), "99+");
  assert.equal(countMarkText(1234), "99+");
});

test("labels: singular and plural, exact number past 99", () => {
  assert.equal(changedFilesLabel(1), "1 changed file");
  assert.equal(changedFilesLabel(100), "100 changed files");
  assert.equal(unreadNotificationsLabel(1), "1 unread notification");
  assert.equal(unreadNotificationsLabel(3), "3 unread notifications");
  assert.equal(tasksFinishedLabel(1), "Task finished");
  assert.equal(tasksFinishedLabel(2), "2 tasks finished");
});

test("tabDotText and tabMarksText join their parts with a comma", () => {
  assert.equal(tabDotText(0, 0), null);
  assert.equal(tabDotText(1, 0), "1 unread notification");
  assert.equal(tabDotText(0, 2), "2 tasks finished");
  assert.equal(tabDotText(2, 1), "2 unread notifications, Task finished");
  assert.equal(tabMarksText(null), null);
  assert.equal(
    tabMarksText({ count: null, unread: 0, tasksFinished: 0 }),
    null,
  );
  assert.equal(tabMarksText({ count: 0, unread: 0, tasksFinished: 0 }), null);
  assert.equal(
    tabMarksText({ count: 3, unread: 1, tasksFinished: 0 }),
    "3 changed files, 1 unread notification",
  );
  assert.equal(
    tabMarksText({ count: 120, unread: 0, tasksFinished: 0 }),
    "120 changed files",
  );
  assert.equal(
    tabMarksText({ count: null, unread: 0, tasksFinished: 2 }),
    "2 tasks finished",
  );
});

test("an unread row of the tab's repository counts", () => {
  assert.deepEqual(counts({ rows: [row()] }), { unread: 1, tasksFinished: 0 });
});

test("a row lights only its own repository", () => {
  const B = "C:\\Other\\Bravo\\.git";
  const rows = [row({ repoId: ID }), row({ repoId: B, repoPath: MAIN })];
  // repoId decides alone: B's row minted in A's folder spelling is B's.
  assert.equal(counts({ rows }).unread, 1);
  const bravo = tabDotCounts({
    identity: B,
    folders: ["C:\\Other\\Bravo"],
    since: 100,
    ackedRuns: new Set(),
    rows: [row({ repoId: ID })],
    hiddenKinds: null,
    runs: [],
  });
  assert.equal(bravo.unread, 0);
});

test("a row minted under a sibling worktree with the tab's repoId counts", () => {
  const rows = [row({ repoPath: "D:\\elsewhere\\wt2", repoId: ID })];
  assert.equal(counts({ rows }).unread, 1);
});

test("identity and folders compare folded (case and slashes)", () => {
  const rows = [
    row({ repoId: "c:/repos/demo/.git" }),
    row({ repoPath: "c:/repos/DEMO-WT" }),
  ];
  assert.equal(counts({ rows }).unread, 2);
});

test("two tabs named alike under two parents do not cross-light", () => {
  const one = "C:\\a\\app";
  const two = "C:\\b\\app";
  const rows = [row({ repoPath: one }), row({ repoPath: two })];
  const of = (folder) =>
    tabDotCounts({
      identity: `${folder}\\.git`,
      folders: [folder],
      since: 100,
      ackedRuns: new Set(),
      rows,
      hiddenKinds: null,
      runs: [],
    }).unread;
  assert.equal(of(one), 1);
  assert.equal(of(two), 1);
});

test("a row without repoId matches only by one of the folders", () => {
  assert.equal(counts({ rows: [row({ repoPath: WT })] }).unread, 1);
  assert.equal(
    counts({ rows: [row({ repoPath: "C:\\Repos\\Demo2" })] }).unread,
    0,
  );
});

test("a row older than the boundary does not count", () => {
  assert.equal(counts({ rows: [row({ ts: 50 })] }).unread, 0);
  assert.equal(counts({ rows: [row({ ts: 100 })] }).unread, 0);
  assert.equal(counts({ rows: [row({ ts: 101 })] }).unread, 1);
});

test("a read row does not count", () => {
  assert.equal(counts({ rows: [row({ read: true })] }).unread, 0);
});

test("a kind the bell hides does not count; shown when nothing is hidden", () => {
  const rows = [row({ kind: "ai-review" }), row()];
  assert.equal(counts({ rows, hiddenKinds: new Set(["ai-review"]) }).unread, 1);
  assert.equal(counts({ rows, hiddenKinds: null }).unread, 2);
});

test("finished runs: own identity, unacknowledged, folded; unknown never counts", () => {
  const runs = [
    { token: 1, identity: ID },
    { token: 2, identity: "c:/repos/demo/.git" },
    { token: 3, identity: ID },
    { token: 4, identity: undefined },
    { token: 5, identity: "C:\\Other\\.git" },
  ];
  assert.deepEqual(counts({ runs, ackedRuns: new Set([3]) }), {
    unread: 0,
    tasksFinished: 2,
  });
});

test("nothing to count gives zeros", () => {
  assert.deepEqual(counts(), { unread: 0, tasksFinished: 0 });
});
