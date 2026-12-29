// The page and Rust each keep the list of the stores whose file is replaced whole. A store on
// one side alone would be saved by the plugin and replaced by a rename at once, or not at all:
// the two lists are the same, and none of them is autosaved, which is the plugin's save.
// The save command's arguments go by name, and Tauri refuses a call that lacks one, so a name
// that differs would refuse every save. All of it is read from source, and what this can't read
// fails.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { maskNonCode } from "./lib/ts-mask.mjs";

const PAGE = "src/lib/plugin-store.ts";
const RUST = "src-tauri/src/app_data_stores.rs";
const source = (file) =>
  readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

/** The names in a literal-only list: `"a.json", "b.json",`. */
function names(list, what) {
  assert.match(
    list,
    /^\s*(?:"[\w.-]+\.json"\s*,?\s*)+$/,
    `${what}: names only`,
  );
  const found = [...list.matchAll(/"([^"]+)"/g)].map(([, name]) => name);
  assert.equal(new Set(found).size, found.length, `${what}: each name once`);
  return found.sort();
}

function pageList(text, name) {
  const lists = [
    ...text.matchAll(
      new RegExp(
        String.raw`^const ${name}: ReadonlySet<string> = new Set\(\[([^\]]*)\]\);$`,
        "gm",
      ),
    ),
  ].filter(({ index }) =>
    maskNonCode(text, false).startsWith(`const ${name}`, index),
  );
  assert.equal(lists.length, 1, `one ${name} in ${PAGE}`);
  return names(lists[0][1], name);
}

function rustList(text) {
  const lists = [
    ...text.matchAll(/^const SAVED_WHOLE: \[&str; (\d+)\] = \[([^\]]*)\];$/gm),
  ];
  assert.equal(lists.length, 1, `one SAVED_WHOLE in ${RUST}`);
  const found = names(lists[0][2], "Rust's SAVED_WHOLE");
  assert.equal(found.length, Number(lists[0][1]));
  return found;
}

function assertOneList(page, rust) {
  const whole = pageList(page, "SAVED_WHOLE");
  assert.deepEqual(whole, rustList(rust), "the page's list is Rust's");
  const autosaved = pageList(page, "AUTOSAVE_STORES");
  assert.deepEqual(
    whole.filter((name) => autosaved.includes(name)),
    [],
    "none is autosaved",
  );
}

test("the page and Rust save the same stores whole, and none is autosaved", () => {
  assertOneList(source(PAGE), source(RUST));
});

const page = (whole, autosaved = '"analytics.json"') =>
  `const AUTOSAVE_STORES: ReadonlySet<string> = new Set([${autosaved}]);\n` +
  `const SAVED_WHOLE: ReadonlySet<string> = new Set([\n  ${whole},\n]);\n`;
const rust = (count, whole) =>
  `const SAVED_WHOLE: [&str; ${count}] = [${whole}];\n`;
const BOTH = '"local-prs.json", "local-issues.json"';

test("mutation control: a list that differs on either side fails", () => {
  assertOneList(page(BOTH), rust(2, BOTH));
  const one = '"local-prs.json"';
  const three = `${BOTH}, "scripts.json"`;
  for (const [text, other] of [
    [page(one), rust(2, BOTH)],
    [page(three), rust(2, BOTH)],
    [page(BOTH), rust(1, one)],
    [page(BOTH), rust(3, three)],
  ])
    assert.throws(
      () => assertOneList(text, other),
      /the page's list is Rust's/,
    );
});

test("mutation control: the real sources fail with one name changed on either side", () => {
  const change = (text) => {
    const at = text.indexOf("const SAVED_WHOLE");
    const mutant =
      text.slice(0, at) +
      text.slice(at).replace('"local-issues.json"', '"scripts.json"');
    assert.notEqual(mutant, text);
    return mutant;
  };
  const real = [source(PAGE), source(RUST)];
  for (const [text, other] of [
    [change(real[0]), real[1]],
    [real[0], change(real[1])],
  ])
    assert.throws(
      () => assertOneList(text, other),
      /the page's list is Rust's/,
    );
});

test("mutation control: an autosaved store of the list, or an unreadable list, fails", () => {
  assert.throws(
    () => assertOneList(page(BOTH, '"local-prs.json"'), rust(2, BOTH)),
    /none is autosaved/,
  );
  for (const [text, other] of [
    [page("...OTHERS"), rust(2, BOTH)],
    [`// ${page(BOTH).replaceAll("\n", "\n// ")}`, rust(2, BOTH)],
    [page(BOTH), rust(2, "PRS, ISSUES")],
    [page(BOTH), ""],
    [page(`${BOTH}, "local-prs.json"`), rust(2, BOTH)],
  ])
    assert.throws(() => assertOneList(text, other), { name: "AssertionError" });
});

/** The names in the page's one call, each a plain `name: value`. */
function pageArguments(text) {
  const masked = maskNonCode(text, false);
  const calls = [
    ...text.matchAll(/\binvoke<void>\("app_store_save", \{([^{}]*)\}\)/g),
  ].filter(({ index }) => masked.startsWith("invoke<void>(", index));
  assert.equal(calls.length, 1, `one readable save call in ${PAGE}`);
  return listed(calls[0][1]).map((arg) => {
    const [, name] = /^(\w+): [\w.()]+$/.exec(arg) ?? [];
    assert.ok(name, `a readable argument: ${arg}`);
    return name;
  });
}

/** The parameters of Rust's command, without the app, as the page has to name them. */
function rustParameters(text) {
  const commands = [
    ...text.matchAll(
      /^#\[tauri::command\]\npub async fn app_store_save\(([^)]*)\) -> /gm,
    ),
  ];
  assert.equal(commands.length, 1, `one readable save command in ${RUST}`);
  const parameters = listed(commands[0][1]).map((parameter) => {
    const [, name, type] = /^(\w+): ([\w:]+)$/.exec(parameter) ?? [];
    assert.ok(name, `a readable parameter: ${parameter}`);
    return { name, type };
  });
  return parameters
    .filter(({ type }) => type !== "AppHandle")
    .map(({ name }) => name.replace(/_(\w)/g, (_, c) => c.toUpperCase()));
}

/** The parts between the commas, one behind the last part aside. */
function listed(text) {
  const parts = text.split(",").map((part) => part.trim());
  return parts.at(-1) === "" ? parts.slice(0, -1) : parts;
}

const assertOneCall = (page, rust) =>
  assert.deepEqual(
    pageArguments(page).sort(),
    rustParameters(rust).sort(),
    "the page's arguments are the command's parameters",
  );

test("the page hands the save command the arguments it takes", () => {
  assertOneCall(source(PAGE), source(RUST));
});

test("mutation control: another argument on either side, or one this can't read, fails", () => {
  const change = (text, from, to) => {
    const mutant = text.replace(from, to);
    assert.notEqual(mutant, text);
    return mutant;
  };
  const pageWith = (to, from = "rid: store.rid,") =>
    change(source(PAGE), from, to);
  const rustWith = (to) =>
    change(source(RUST), "fn app_store_save(app: AppHandle, store: ", to);
  for (const [text, other, message] of [
    [pageWith("id: store.rid,"), source(RUST), /are the command's parameters/],
    [pageWith(""), source(RUST), /are the command's parameters/],
    [
      source(PAGE),
      rustWith("fn app_store_save(app: AppHandle, store_name: "),
      /are the command's parameters/,
    ],
    [
      source(PAGE),
      rustWith("fn app_store_save(app: AppHandle, more: u8, store: "),
      /are the command's parameters/,
    ],
    [pageWith("...rest,"), source(RUST), /a readable argument/],
    [
      pageWith("SAVE", '"app_store_save"'),
      source(RUST),
      /one readable save call/,
    ],
    [
      source(PAGE),
      rustWith("fn app_store_saves(app: AppHandle, store: "),
      /one readable save command/,
    ],
  ])
    assert.throws(() => assertOneCall(text, other), message);
});
