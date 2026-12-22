// Pins that every (element, attribute) pair the markdown sanitize hook strips
// relative URLs from (RELATIVE_URL_ATTRS in src/components/markdown/
// markdown-images.ts) survives the bodies' sanitizer config: DOMPurify's HTML
// profile, read from the installed build's frozen tag and attribute lists, less
// what SANITIZE_CONFIG in markdown.tsx forbids. A pair outside them would mean
// the table names something the sanitizer already removes, or that a DOMPurify
// bump renamed a list this pin reads.
//
// Static imports are stdlib plus the import-free markdown-images.ts, so the
// installless `guards` job can load this file: dompurify is resolved at load and
// the suite skips only when that PACKAGE is unresolved; GD_EXPECT_DEPS turns
// that skip into a failure on frontend.yml's installed, enforced run.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { RELATIVE_URL_ATTRS } from "../src/components/markdown/markdown-images.ts";

const DEP_PACKAGES = /Cannot find package '(dompurify)'/;

let purifySource;
let skip = false;
try {
  purifySource = readFileSync(
    new URL(import.meta.resolve("dompurify")),
    "utf8",
  );
} catch (reason) {
  if (
    process.env.GD_EXPECT_DEPS ||
    reason?.code !== "ERR_MODULE_NOT_FOUND" ||
    !DEP_PACKAGES.test(String(reason?.message))
  )
    throw reason;
  skip =
    "dompurify is not installed — the guards job runs with no install " +
    "step; frontend.yml's installed run enforces this";
}

/** The names a FORBID list of SANITIZE_CONFIG holds. */
function forbidden(list) {
  const src = readFileSync(
    new URL("../src/components/markdown/markdown.tsx", import.meta.url),
    "utf8",
  );
  const m = new RegExp(`\\b${list}: \\[([^\\]]*)\\]`).exec(src);
  assert.ok(m, list);
  assert.match(src, /USE_PROFILES: \{ html: true \}/);
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

/** What the config's HTML profile allows, read from DOMPurify's build, less its
 *  FORBID lists. */
function allowedInBodies(src) {
  const lists = new Map();
  for (const m of src.matchAll(/const (\w+\$?\d*) = freeze\(\[([^\]]*)\]\);/g))
    lists.set(
      m[1],
      [...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1].toLowerCase()),
    );
  const union = (names) =>
    new Set(
      names.flatMap((n) => {
        assert.ok(lists.has(n), `DOMPurify list ${n}`);
        return lists.get(n);
      }),
    );
  const less = (set, names) => {
    for (const n of names) set.delete(n);
    return set;
  };
  return {
    tags: less(union(["html$1"]), forbidden("FORBID_TAGS")),
    attrs: less(union(["html"]), forbidden("FORBID_ATTR")),
  };
}

test("every neutralized pair survives the bodies' sanitizer config", {
  skip,
}, () => {
  const { tags, attrs } = allowedInBodies(purifySource);
  for (const [tag, names] of RELATIVE_URL_ATTRS) {
    if (tag !== "*") assert.ok(tags.has(tag), tag);
    for (const attr of names) assert.ok(attrs.has(attr), `${tag} ${attr}`);
  }
  // Negative controls: another profile's element, and forbidden HTML.
  assert.equal(tags.has("image"), false);
  assert.equal(tags.has("textarea"), false);
  assert.equal(attrs.has("autoplay"), false);
});
