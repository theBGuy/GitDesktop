// Pins the automation decisions that are pure data: the two store helpers that
// bound and shape-guard `automation-results.json`.
//
// The import below reaches straight into `src/` and relies on Node's default type
// stripping (>= 23.6) — that pairing is itself under test: stripping ERASES types
// rather than compiling them and resolves no bundler aliases, so `pure.ts` must
// stay type-only in its imports. A runtime import added there fails this file.
//
// Node's stdlib test runner and node: imports only, no dev dependency, so the
// CI `guards` job runs `node --test "scripts/*.test.mjs"` with no install step.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  isStoredResult,
  pruneByCreatedAt,
} from "../src/lib/automations/pure.ts";

// --------------------------------------------------------- pruneByCreatedAt

const rec = (id, createdAt) => ({ id, createdAt });

test("records come back newest first", () => {
  const out = pruneByCreatedAt(
    [
      rec("old", "2026-09-01T00:00:00Z"),
      rec("new", "2026-09-03T00:00:00Z"),
      rec("mid", "2026-09-02T00:00:00Z"),
    ],
    20,
  );
  assert.deepEqual(
    out.map((r) => r.id),
    ["new", "mid", "old"],
  );
});

test("the cap keeps the newest and drops the rest", () => {
  const out = pruneByCreatedAt(
    [
      rec("a", "2026-09-01T00:00:00Z"),
      rec("b", "2026-09-02T00:00:00Z"),
      rec("c", "2026-09-03T00:00:00Z"),
    ],
    2,
  );
  assert.deepEqual(
    out.map((r) => r.id),
    ["c", "b"],
  );
});

test("an unparseable stamp sorts after every dated record, either way round", () => {
  const junk = rec("junk", "not a date");
  const dated = rec("dated", "2026-09-01T00:00:00Z");
  for (const input of [
    [junk, dated],
    [dated, junk],
  ]) {
    assert.deepEqual(
      pruneByCreatedAt(input, 20).map((r) => r.id),
      ["dated", "junk"],
    );
  }
});

test("unparseable stamps keep their insertion order among themselves", () => {
  const out = pruneByCreatedAt(
    [rec("first", "nope"), rec("second", ""), rec("third", "also nope")],
    20,
  );
  assert.deepEqual(
    out.map((r) => r.id),
    ["first", "second", "third"],
  );
});

test("a junk stamp costs its own position, never a dated record's", () => {
  const out = pruneByCreatedAt(
    [
      rec("junk", "nope"),
      rec("old", "2026-09-01T00:00:00Z"),
      rec("new", "2026-09-02T00:00:00Z"),
    ],
    2,
  );
  assert.deepEqual(
    out.map((r) => r.id),
    ["new", "old"],
  );
});

test("an empty list prunes to an empty list", () => {
  assert.deepEqual(pruneByCreatedAt([], 20), []);
});

test("fewer records than the cap are all kept", () => {
  const out = pruneByCreatedAt([rec("only", "2026-09-01T00:00:00Z")], 20);
  assert.deepEqual(
    out.map((r) => r.id),
    ["only"],
  );
});

// ---------------------------------------------------------- isStoredResult

const stored = (over = {}) => ({
  schemaVersion: 1,
  id: "run-1",
  repoPath: "C:/repo",
  subject: "fix: a thing",
  mode: "general",
  text: "review body",
  createdAt: "2026-09-01T00:00:00Z",
  hash: "c".repeat(40),
  ...over,
});

test("a complete record passes", () => {
  assert.equal(isStoredResult(stored()), true);
});

test("the unchecked fields are optional to the guard", () => {
  const partial = stored();
  delete partial.mode;
  delete partial.repoPath;
  delete partial.schemaVersion;
  assert.equal(isStoredResult(partial), true);
});

test("each guarded field must be a string", () => {
  for (const field of ["id", "text", "subject", "createdAt", "hash"]) {
    assert.equal(isStoredResult(stored({ [field]: 7 })), false, field);
    const missing = stored();
    delete missing[field];
    assert.equal(isStoredResult(missing), false, field);
  }
});

test("non-objects and null are rejected", () => {
  for (const x of [null, undefined, "run-1", 7, true]) {
    assert.equal(isStoredResult(x), false, String(x));
  }
});

test("an array has no guarded fields, so it is rejected", () => {
  assert.equal(isStoredResult([stored()]), false);
});
