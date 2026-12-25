// Pins the click-time open claim of the six sites that await before calling a
// ui-store navigator: My work's `openItem`, its review clone's `cloneForReview`
// and that clone's toast action `openClonedPr` (MyWorkScreen.tsx), the
// Activity dock's and the OS notification click's `openNotification` and the
// dock's task row's `openTaskRun` (open-notification.ts, the second below the
// first, so the first's mutants still hit `openNotification`'s text) and the
// Projects board's `openInClone`
// (use-card-open.ts), whose file holds no other claim. Each declares
// `const claimed = claimRepoOpen();` once, as a top-level statement of its body
// (`openNotification` and `openTaskRun` claim the place they reserved at the
// click instead, `const claimed = place.claim() ?? (() => false);`, declare that
// `const place` once above it at the top level, and pass it to every navigator
// call the way `stillValid` is passed, so a landing claims the click's own place
// rather than a fresh one that outranks every open requested since),
// ahead of its first `await`, `throw` and navigator call, and after its early
// returns (the arms that never open a repo, which must not retire an open made
// elsewhere); its `superseded` holds `!claimed()` as a whole operand of its
// top-level `||`, and nothing else reads the claim (never the navigator's
// `stillValid`, which runs after the navigator's own claim and would retire it);
// and before EVERY navigator call, an `if (superseded()) return;` runs after the
// last await preceding that call, as a statement of its own, in a block still
// open at that call; and EVERY navigator call, a store-qualified or optional
// (`openIssue?.(`) one included, passes, as the shorthand property named once
// with no spread after it, the one `stillValid`, which is exactly the click's
// generation and the navigator's own epoch, plus the refusals `openNotification`
// alone re-asks as its landing applies (its `refusals` below), and declared once
// (a nested `const stillValid` fails). Two of those refusals go through the
// wrappers that also report an OS click's end, so each of them and their `ended`
// (its `wrappers`) is declared once at the top level with its exact text and never
// shadowed. Each also declares
// `const departure = captureDeparture(useUiStore.getState().repoPath);` once,
// as a top-level statement ahead of its first `await`, and every navigator call
// passes that `departure` the way it passes `stillValid`, each shorthand a
// direct property of the call's options object (one nested inside another
// value fails), so the tab a plain open re-points is the one on screen at the
// click, not at the landing.
// An older jump still held on its repo-shell warm-up checks the open claims, so
// a click that claimed late, or never read its claim, lets an older target land
// over a newer one, or lets a newer open be retired by an older click. A narrow
// pin on these six functions, not a src-wide scanner; each check must go red on
// the in-memory mutants below, so a scan that can't fail on those edits fails
// here instead.
//
// CONTRACT. It reads masked source text and runs nothing, so it cannot see that
// a navigator call inside a callback created after the check runs later than
// that check (it reads the call as checked); a navigator reached through an
// alias or a computed key (`const { openPr: go } = getState(); go(`,
// `getState()["openPr"](`), which it never reads as a navigator call; a shadow
// of `superseded` in any declaration form, or of `stillValid` by `let`, `function`,
// a parameter or a destructured binding (a nested `const stillValid` is a second
// declaration, which the predicate's count sees, and a shadow of `claimed` names
// it once more, which the count of its reads sees); a spread ahead of the
// shorthand (it cannot override it); a top-level ternary that swallows the `||`
// chain, so `!claimed()` is never read on the current generation; or a
// computed-key override after the shorthand (`["stillValid"]: undefined`). Of
// the departure it cannot see an initializer that wraps the capture (a ternary
// that picks another cell passes, on purpose), an alias of `captureDeparture`,
// a shadow of `departure` by `let`, a parameter or a destructured binding, or a
// computed-key override after the shorthand. An equivalent rewrite (a
// parenthesised `superseded`, a block body, `stillValid: stillValid`, a check
// wrapped in a bare block, a harmless spread after) turns it red by design:
// re-point the pin.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { CLOSE, maskNonCode, matchBrace, OPEN } from "./lib/ts-mask.mjs";

const read = (rel) =>
  readFileSync(new URL(`../${rel}`, import.meta.url), "utf8").replace(
    /\r\n/g,
    "\n",
  );

// A qualified call (`useUiStore.getState().openPr(`) and an optional call
// (`openPr?.(`) are navigator calls too.
const NAVIGATOR =
  /(?<![\w$])(openPr|openIssue|openRun|openAgentTab|openRepoView)(?:\?\.)?\(/g;

/** The claim of a site that names no `claim` of its own. */
const FRESH_CLAIM = "claimRepoOpen()";
const PLACE_CLAIM = "place.claim() ?? (() => false)";

const SITES = {
  openItem: {
    file: "src/features/mywork/MyWorkScreen.tsx",
    // The parameter list is matched as a group, then the body must follow it.
    head: /\basync function openItem\s*\(/g,
    params: true,
    generation: "openGen",
  },
  openNotification: {
    file: "src/features/activity/open-notification.ts",
    head: /\bexport function openNotification\s*\(/g,
    params: true,
    generation: "clickGen",
    claim: PLACE_CLAIM,
    place: "outside?.place ?? reserveRepoOpenOrder()",
    refusals: [
      "!endedByHiddenAi()",
      "!refusedByDialog(n, true)",
      "!(needsUpstream && endedByLens(target))",
    ],
    wrappers: {
      ended:
        "(saidWhy: boolean) => { if (saidWhy) outside?.openedNothing(); return saidWhy; }",
      endedByHiddenAi: "() => ended(refusedByHiddenAi(queryClient, n))",
      endedByLens:
        "(target: LiveTarget) => ended(refusedByLens(queryClient, target))",
    },
  },
  openTaskRun: {
    file: "src/features/activity/open-notification.ts",
    head: /\bexport function openTaskRun\s*\(/g,
    params: true,
    generation: "clickGen",
    claim: PLACE_CLAIM,
    place: "reserveRepoOpenOrder()",
  },
  openInClone: {
    file: "src/features/projects/use-card-open.ts",
    head: /\basync function openInClone\s*\(/g,
    params: true,
    generation: "boardOpenGen",
    // The board's plain browser arms, its menu's web row and its fork hop take
    // no claim, and a cannot-land card's re-check runs through this function,
    // so its claim is the file's only one.
    soleClaim: true,
  },
  // My work's review clone, whose settle lands on the pull request, and its
  // toast's action, which lands later from wherever the user is.
  cloneForReview: {
    file: "src/features/mywork/MyWorkScreen.tsx",
    head: /\basync function cloneForReview\s*\(/g,
    params: true,
    generation: "openGen",
  },
  openClonedPr: {
    file: "src/features/mywork/MyWorkScreen.tsx",
    head: /\basync function openClonedPr\s*\(/g,
    params: true,
    generation: "openGen",
  },
};

/** `[open, close]` of the site's function body in `masked`, or a problem. */
function siteBody(masked, name, site) {
  const heads = [...masked.matchAll(site.head)];
  if (heads.length !== 1)
    return `expected one ${name} definition, found ${heads.length}`;
  let open = heads[0].index + heads[0][0].length - 1;
  if (site.params) {
    const paramsClose = matchBrace(masked, open);
    if (paramsClose === -1) return `${name}'s parameter list was not found`;
    const brace = /^\s*\{/.exec(masked.slice(paramsClose + 1));
    if (!brace) return `${name} has no block body`;
    open = paramsClose + brace[0].length;
  }
  const close = matchBrace(masked, open);
  return close === -1 ? `${name}'s body was not closed` : [open, close];
}

/** Bracket depth at `at` inside `body`, whose index 0 is the body's `{`. */
function depthAt(body, at) {
  let depth = 0;
  for (let i = 1; i < at; i++) {
    if (OPEN.has(body[i])) depth++;
    else if (CLOSE.has(body[i])) depth--;
  }
  return depth;
}

const escaped = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const wordAt = (word) => new RegExp(`(?<![\\w$.])${word}(?![\\w$])`, "g");

/** Whether no bracket opened before `from` closes before `to`: the block holding
 *  `from` is still open at `to`. */
function stillOpen(body, from, to) {
  for (let i = from, depth = 0; i < to; i++) {
    if (OPEN.has(body[i])) depth++;
    else if (CLOSE.has(body[i]) && --depth < 0) return false;
  }
  return true;
}

/** `expr` split at its depth-0 `||`. */
function topLevelOr(expr) {
  const operands = [];
  let start = 0;
  for (let i = 0, depth = 0; i < expr.length; i++) {
    if (OPEN.has(expr[i])) depth++;
    else if (CLOSE.has(expr[i])) depth--;
    else if (depth === 0 && expr.startsWith("||", i)) {
      operands.push(expr.slice(start, i));
      start = i + 2;
      i++;
    }
  }
  return [...operands, expr.slice(start)];
}

/** `body`'s text from `from` to its first depth-0 `;`, whitespace dropped. */
function statementAt(body, from) {
  for (let i = from, depth = 0; i < body.length; i++) {
    if (OPEN.has(body[i])) depth++;
    else if (CLOSE.has(body[i])) depth--;
    else if (depth === 0 && body[i] === ";")
      return body.slice(from, i + 1).replace(/\s+/g, "");
  }
  return "";
}

/** Problems with the site's refusal wrappers: one that is missing, nested or
 *  reworded, or a name bound a second time (any use but a call counts as one). */
function wrapperProblems(name, body, wrappers) {
  const problems = [];
  for (const [wrapper, text] of Object.entries(wrappers)) {
    const bound = [...body.matchAll(wordAt(wrapper))].filter(
      (m) =>
        !/^\s*\(/.test(body.slice(m.index + wrapper.length)) ||
        /(?<![\w$])function\s*\*?\s*$/.test(body.slice(0, m.index)),
    );
    if (bound.length !== 1)
      problems.push(
        `${name}'s wrapper ${wrapper} is bound ${bound.length} times, want once`,
      );
    const at = body.indexOf(`const ${wrapper} =`);
    if (
      at === -1 ||
      depthAt(body, at) !== 0 ||
      !/[;{}]$/.test(body.slice(0, at).trimEnd()) ||
      statementAt(body, at) !==
        `const ${wrapper} = ${text};`.replace(/\s+/g, "")
    )
      problems.push(
        `${name}'s wrapper ${wrapper} isn't its exact text at the top level of its body`,
      );
  }
  return problems;
}

/** Problems with `name`'s claim in `text`, `[]` when pinned. Fails closed when
 *  the function, its body, its claim, its `superseded`, an await or a
 *  navigator call can't be found, so a rename or reshape never passes
 *  vacuously. Nested callbacks count: an await, throw or navigator call
 *  anywhere ahead of the claim fails, as does a return between the claim and
 *  the first await. */
function claimProblems(name, text) {
  const site = SITES[name];
  const masked = maskNonCode(text, true);
  const span = siteBody(masked, name, site);
  if (typeof span === "string") return [span];
  const body = masked.slice(span[0], span[1] + 1);
  const problems = [];
  if (site.soleClaim) {
    const inFile = [...masked.matchAll(/(?<![\w$.])claimRepoOpen\s*\(/g)];
    if (inFile.length !== 1)
      problems.push(
        `${site.file} holds ${inFile.length} claimRepoOpen calls, not only ${name}'s`,
      );
    // The other claim routes, and an alias the count above can't see.
    for (const m of masked.matchAll(
      /(?<![\w$.])(reserveRepoOpen|reserveRepoOpenOrder|claimRepoOpenOrder|claimWarmRepoShell)\s*\(/g,
    ))
      problems.push(`${site.file} takes another claim through ${m[1]}`);
    if (/(?<![\w$.])claimRepoOpen\s+as(?![\w$])/.test(masked))
      problems.push(`${site.file} imports claimRepoOpen under an alias`);
  }
  const claim = site.claim ?? FRESH_CLAIM;
  const calls = [
    ...body.matchAll(
      /(?<![\w$.])(?:claimRepoOpen|(?:outside\??\.)?place\.claim)\s*\(/g,
    ),
  ];
  const decl = new RegExp(
    `(?<![\\w$.])const claimed = ${escaped(claim)};`,
  ).exec(body);
  if (calls.length !== 1 || !decl) {
    problems.push(
      `expected one \`const claimed = ${claim};\` in ${name}, found ${calls.length} claim call(s)`,
    );
    return problems;
  }
  const before = body.slice(0, decl.index).trimEnd();
  if (depthAt(body, decl.index) !== 0 || !/[;{}]$/.test(before))
    problems.push(`${name}'s claim isn't a top-level statement of its body`);
  if (site.place) {
    const places = [...body.matchAll(/(?<![\w$.])const place(?![\w$])/g)];
    const at = places[0]?.index ?? -1;
    if (
      places.length !== 1 ||
      !body.startsWith(`const place = ${site.place};`, at) ||
      at > decl.index ||
      depthAt(body, at) !== 0 ||
      !/[;{}]$/.test(body.slice(0, at).trimEnd())
    )
      problems.push(
        `${name} doesn't reserve its place once, at the top level above its claim`,
      );
  }
  const navs = [...body.matchAll(NAVIGATOR)];
  const firstAwait = wordAt("await").exec(body)?.index ?? -1;
  const firstThrow = wordAt("throw").exec(body)?.index ?? -1;
  if (firstAwait === -1)
    problems.push(`${name} has no await to order the claim against`);
  if (navs.length === 0) {
    problems.push(`${name} calls no ui-store navigator`);
    return problems;
  }
  if (firstAwait !== -1 && firstAwait < decl.index)
    problems.push(`${name} can await before it claims the open`);
  if (firstThrow !== -1 && firstThrow < decl.index)
    problems.push(`${name} can throw before it claims the open`);
  if (navs[0].index < decl.index)
    problems.push(`${name} can navigate before it claims the open`);
  // A return between the claim and the first await is an arm that claimed
  // without a chance to open anything, retiring a pending open for nothing.
  if (
    firstAwait > decl.index &&
    [...body.slice(decl.index, firstAwait).matchAll(wordAt("return"))].length >
      0
  )
    problems.push(`${name} can return after it claims, before its first await`);
  const reads = [...body.matchAll(/(?<![\w$.])claimed(?![\w$])/g)];
  const sup = /(?<![\w$.])const superseded = \(\) =>/.exec(body);
  let supEnd = -1;
  if (sup) {
    for (let i = sup.index, depth = 0; i < body.length; i++) {
      if (OPEN.has(body[i])) depth++;
      else if (CLOSE.has(body[i])) depth--;
      else if (depth === 0 && body[i] === ";") {
        supEnd = i;
        break;
      }
    }
  }
  if (supEnd === -1) problems.push(`${name}'s superseded was not found`);
  else {
    if (reads.length !== 2)
      problems.push(
        `${name}'s claim isn't read by its superseded, and only there`,
      );
    if (
      !topLevelOr(body.slice(sup.index + sup[0].length, supEnd)).some(
        (operand) => operand.trim() === "!claimed()",
      )
    )
      problems.push(
        `${name}'s superseded doesn't hold !claimed() as a whole operand of its top-level ||`,
      );
  }
  for (const nav of navs) {
    const call = nav[1];
    const awaits = [...body.slice(0, nav.index).matchAll(wordAt("await"))];
    const lastAwait = awaits.at(-1)?.index ?? 0;
    // A check counts only in a block still open at the call, so it runs on every
    // path that reaches the call.
    const checks = [
      ...body
        .slice(lastAwait, nav.index)
        .matchAll(/(?<![\w$.])if \(superseded\(\)\) return;/g),
    ]
      .map((m) => lastAwait + m.index)
      .filter((at) => stillOpen(body, at, nav.index));
    if (checks.length === 0)
      problems.push(
        `${name}'s ${call} call isn't preceded by a superseded() check after its last await, in a block still open at the call`,
      );
    else if (!checks.some((at) => /[;{}]$/.test(body.slice(0, at).trimEnd())))
      problems.push(
        `${name}'s ${call} call's superseded() check isn't a statement of its own`,
      );
    const argsOpen = nav.index + nav[0].length - 1;
    const argsClose = matchBrace(body, argsOpen);
    const args = argsClose === -1 ? "" : body.slice(argsOpen, argsClose);
    // A shorthand counts only as a direct property of the options object, the
    // `{` that opens the call's arguments: one nested in another value isn't it.
    const optsAt = /^\(\s*\{/.test(args) ? args.indexOf("{") : -1;
    const opts = optsAt === -1 ? "" : args.slice(optsAt);
    const topLevel = (re) => {
      const hit = [...opts.matchAll(re)].find(
        (m) => depthAt(opts, m.index) === 0,
      );
      return hit === undefined ? null : optsAt + hit.index;
    };
    const shorthand = topLevel(/(?<=[{,]\s*)stillValid\s*,/g);
    if (shorthand === null)
      problems.push(
        `${name}'s ${call} call doesn't pass its stillValid as the shorthand property`,
      );
    const named = [...args.matchAll(wordAt("stillValid"))].length;
    if (named !== 1)
      problems.push(
        `${name}'s ${call} call names stillValid ${named} times, want once`,
      );
    if (shorthand !== null && args.includes("...", shorthand))
      problems.push(
        `${name}'s ${call} call spreads after its stillValid, which can override it`,
      );
    const handed = topLevel(/(?<=[{,]\s*)departure\s*,/g);
    if (handed === null)
      problems.push(
        `${name}'s ${call} call doesn't pass its departure as the shorthand property`,
      );
    const depNamed = [...args.matchAll(wordAt("departure"))].length;
    if (depNamed !== 1)
      problems.push(
        `${name}'s ${call} call names departure ${depNamed} times, want once`,
      );
    if (handed !== null && args.includes("...", handed))
      problems.push(
        `${name}'s ${call} call spreads after its departure, which can override it`,
      );
    if (!site.place) continue;
    const placed = topLevel(/(?<=[{,]\s*)place\s*,/g);
    if (placed === null)
      problems.push(
        `${name}'s ${call} call doesn't pass its place as the shorthand property`,
      );
    const placeNamed = [...args.matchAll(wordAt("place"))].length;
    if (placeNamed !== 1)
      problems.push(
        `${name}'s ${call} call names place ${placeNamed} times, want once`,
      );
    if (placed !== null && args.includes("...", placed))
      problems.push(
        `${name}'s ${call} call spreads after its place, which can override it`,
      );
  }
  const captures = [...body.matchAll(/(?<![\w$.])captureDeparture\s*\(/g)];
  const depDecls = [...body.matchAll(/(?<![\w$.])const departure(?![\w$])/g)];
  if (captures.length !== 1 || depDecls.length !== 1)
    problems.push(`${name} doesn't capture its departure exactly once`);
  else {
    const dep = depDecls[0].index;
    // The declaration's depth-0 `;`, found as superseded's end is.
    let depEnd = -1;
    for (let i = dep, depth = 0; i < body.length; i++) {
      if (OPEN.has(body[i])) depth++;
      else if (CLOSE.has(body[i])) depth--;
      else if (depth === 0 && body[i] === ";") {
        depEnd = i;
        break;
      }
    }
    if (
      depthAt(body, dep) !== 0 ||
      !/[;{}]$/.test(body.slice(0, dep).trimEnd())
    )
      problems.push(
        `${name}'s departure capture isn't a top-level statement of its body`,
      );
    if (depEnd === -1 || captures[0].index < dep || captures[0].index > depEnd)
      problems.push(`${name}'s departure isn't declared from its capture`);
    else if (
      !/^captureDeparture\(useUiStore\.getState\(\)\.repoPath\)/.test(
        body.slice(captures[0].index),
      )
    )
      problems.push(
        `${name}'s departure isn't captured from the folder on screen`,
      );
    if (firstAwait !== -1 && firstAwait < (depEnd === -1 ? dep : depEnd))
      problems.push(`${name} can await before it captures its departure`);
  }
  if (site.wrappers)
    problems.push(...wrapperProblems(name, body, site.wrappers));
  const clauses = [
    `gen === ${site.generation}`,
    "useUiStore.getState().interactionEpoch === epochAtRequest",
    ...(site.refusals ?? []),
  ].map(escaped);
  const predicate = new RegExp(
    `(?<![\\w$.])const stillValid = \\(epochAtRequest: number\\) =>\\s*${clauses.join(" &&\\s*")};`,
  );
  if (
    !predicate.test(body) ||
    [...body.matchAll(/(?<![\w$.])const stillValid(?![\w$])/g)].length !== 1
  )
    problems.push(
      `${name}'s stillValid isn't exactly its generation, the navigator's epoch and its own refusals`,
    );
  return problems;
}

/** `s` with `from` replaced exactly once (the mutation fails closed if absent). */
const once = (from, to) => (s) => s.replace(from, () => to);

const CLAIM = "    const claimed = claimRepoOpen();\n";
/** The claim in open-notification.ts's two routes. */
const DOCK_CLAIM = "  const claimed = place.claim() ?? (() => false);\n";
/** openNotification's stillValid below its generation; openTaskRun has no refusals. */
const NOTIFICATION_VALID =
  "      useUiStore.getState().interactionEpoch === epochAtRequest &&\n      !endedByHiddenAi() &&\n      !refusedByDialog(n, true) &&\n      !(needsUpstream && endedByLens(target));\n";
/** Its wrappers, as declared. */
const ENDED_BY_HIDDEN_AI =
  "  const endedByHiddenAi = () => ended(refusedByHiddenAi(queryClient, n));\n";
const ENDED_BY_LENS =
  "  const endedByLens = (target: LiveTarget) =>\n    ended(refusedByLens(queryClient, target));\n";

/** `anchor`'s `stillValid,` line passed through a ternary that can drop it. */
const ternary = (anchor, cond) =>
  once(
    anchor,
    anchor.replace(
      "stillValid,",
      () => `stillValid: ${cond} ? undefined : stillValid,`,
    ),
  );

/** `anchor` with `line` added after it. */
const below = (anchor, line) => once(anchor, `${anchor}${line}`);

const CAPTURE = "captureDeparture(useUiStore.getState().repoPath);\n";
/** The capture directly above `sup`, the first lines of the site's
 *  superseded, read from no folder. */
const elsewhere = (sup) =>
  once(`${CAPTURE}${sup}`, `captureDeparture(null);\n${sup}`);
/** The `departure,` line directly under `anchor` (a call's lines through its
 *  stillValid) dropped. */
const dropDeparture = (anchor, indent) =>
  once(`${anchor}${indent}departure,\n`, anchor);
/** The `place,` line directly under `anchor` (a call's lines through its departure)
 *  dropped. */
const dropPlace = (anchor, indent) =>
  once(`${anchor}${indent}place,\n`, anchor);
/** The `departure,` line under `anchor` rewritten as `line`. */
const reDeparture = (anchor, indent, line) =>
  once(`${anchor}${indent}departure,\n`, `${anchor}${indent}${line}\n`);
const AWAIT_CAPTURE = "an await between the claim and the capture";
const CAPTURE_ELSEWHERE = "the capture read from another folder";

/** A store-qualified openRepoView call without stillValid, added just before
 *  `anchor` (a navigator call in a branch below every await and check). */
const qualified = (anchor, indent) =>
  once(
    anchor,
    `${indent}useUiStore.getState().openRepoView({ repoPath: "", repoName: "" });\n${anchor}`,
  );
const RAW_REFUSAL = "stillValid calls the raw hidden-AI refusal";
const NO_HIDDEN_AI = "the hidden-AI wrapper drops its refusal";
const NO_LENS = "the lens wrapper drops its refusal";
const ENDED_FALSE = "ended answers false";
const WRAPPER_SHADOW = "a nested const shadow of the hidden-AI wrapper";
const WRAPPER_FUNCTION = "a nested function shadow of the lens wrapper";
const QUALIFIED = "a store-qualified openRepoView call without stillValid";
const OPTIONAL = "an optional openIssue?.( call without stillValid";

/** The check after the resolve, then the two landing arms (openItem, openInClone). */
const RESOLVED =
  '    if (superseded()) return;\n    if (landing.kind === "superseded") return;\n    if (landing.kind === "browser") {\n';

const ITEM_PR =
  "        beforeSelect: applyLens,\n        stillValid,\n        departure,\n      });\n    } else {";
const ITEM_ISSUE =
  "        number: item.number,\n        beforeSelect: applyLens,\n        stillValid,\n";
const CLONE_PR =
  "ref: String(target.number),\n        section: null,\n        carryHistory: true,\n        beforeSelect,\n        stillValid,\n";
const CLONE_ISSUE =
  "number: target.number,\n        carryHistory: true,\n        beforeSelect,\n        stillValid,\n";
/** The navigator calls inside a branch (openItem's and openInClone's else, the
 *  dock's repo arm), each below the site's last await and its check. */
const ITEM_ISSUE_CALL = "      openIssue({\n        repoPath: targetPath,\n";
const NAV_REPO_CALL = "      openRepoView({\n        ...target,\n";

/** cloneForReview's claim and the lines around it. */
const REVIEW_CLAIM =
  "    const gen = bumpOpenGen();\n    setCloneError(null);\n    const claimed = claimRepoOpen();\n";
const REVIEW_LAND =
  "      ...clonedPrTarget(item, info, queryClient),\n      stillValid,\n";
/** openClonedPr's claim and its superseded. */
const TOAST_CLAIM = "  const claimed = claimRepoOpen();\n";
const TOAST_SUPERSEDED =
  "  const superseded = () => gen !== openGen || !claimed();\n";
const TOAST_LAND =
  "    ...clonedPrTarget(item, info, queryClient),\n    stillValid,\n    departure,\n  });";
/** Each site's navigator call, below its last await and check. */
const REVIEW_CALL = "    openPr({\n      ...clonedPrTarget(";
const TOAST_CALL = "  useUiStore.getState().openPr({\n";
/** openTaskRun's claim with the close above it, the end of its superseded, the
 *  end of the validate's catch and the check after it, its stillValid through
 *  the call, and the call. Each holds a line `openNotification` lacks, so a
 *  mutant never lands in `openNotification`, which sits above it. */
const TASK_HEAD =
  "  onClose();\n  const place = reserveRepoOpenOrder();\n  const claimed = place.claim() ?? (() => false);\n";
const TASK_SUPERSEDED =
  "    useUiStore.getState().interactionEpoch !== startEpoch ||\n    !claimed();\n  const missing = () =>\n";
const TASK_VALIDATE =
  '      tabReady = tab !== "late" && tab !== "failed";\n    }\n    if (superseded()) return;\n    const key = taskFolderKey(run.folder);\n';
const TASK_VALID =
  '    const stillValid = (epochAtRequest: number) =>\n      gen === clickGen &&\n      useUiStore.getState().interactionEpoch === epochAtRequest;\n    openRepoView({\n      ...target,\n      tab: "tasks",\n';
const TASK_CALL =
  '    openRepoView({\n      ...target,\n      tab: "tasks",\n';
const TASK_LAND =
  '      tab: "tasks",\n      carryHistory: true,\n      stillValid,\n';

/** Each mutant breaks one clause of the contract. */
const MUTANTS = {
  cloneForReview: {
    "the claim removed": once(
      REVIEW_CLAIM,
      REVIEW_CLAIM.replace(CLAIM, () => ""),
    ),
    "the claim after the first await": once(
      REVIEW_CLAIM,
      REVIEW_CLAIM.replace(CLAIM, () => `    await null;\n${CLAIM}`),
    ),
    "superseded no longer reads the claim": once("      !claimed() ||\n", ""),
    "the claim read inside stillValid": once(
      "re-takes.\n    const stillValid = (epochAtRequest: number) =>\n      gen === openGen &&\n",
      "re-takes.\n    const stillValid = (epochAtRequest: number) =>\n      gen === openGen &&\n      claimed() &&\n",
    ),
    "the superseded check before the navigator removed": once(
      "    if (superseded()) return;\n    setCloneOffer(null);\n",
      "    setCloneOffer(null);\n",
    ),
    "the openPr call drops stillValid": once(
      REVIEW_LAND,
      "      ...clonedPrTarget(item, info, queryClient),\n",
    ),
    "a spread after the openPr call's stillValid": below(
      REVIEW_LAND,
      "      ...(opts ?? {}),\n",
    ),
    "a nested const shadow of stillValid": once(
      REVIEW_CALL,
      `    const stillValid = () => true;\n${REVIEW_CALL}`,
    ),
    [QUALIFIED]: qualified(REVIEW_CALL, "    "),
    [AWAIT_CAPTURE]: once(REVIEW_CLAIM, `${REVIEW_CLAIM}    await null;\n`),
    [CAPTURE_ELSEWHERE]: elsewhere(
      "    const superseded = () =>\n      run.dismissed ||",
    ),
    "the openPr call drops departure": dropDeparture(REVIEW_LAND, "      "),
  },
  openClonedPr: {
    "the claim removed": once(TOAST_CLAIM, ""),
    "the claim after the first await": once(
      TOAST_CLAIM,
      `  await null;\n${TOAST_CLAIM}`,
    ),
    "superseded no longer reads the claim": once(
      TOAST_SUPERSEDED,
      "  const superseded = () => gen !== openGen;\n",
    ),
    "the superseded check after the origin proof removed": once(
      "info.root, deadline));\n  if (superseded()) return;\n",
      "info.root, deadline));\n",
    ),
    "the openPr call drops stillValid": once(
      TOAST_LAND,
      "    ...clonedPrTarget(item, info, queryClient),\n    departure,\n  });",
    ),
    "openClonedPr renamed": once(
      "async function openClonedPr(",
      "async function openCloned(",
    ),
    "a nested const shadow of stillValid": once(
      TOAST_CALL,
      `  const stillValid = () => true;\n${TOAST_CALL}`,
    ),
    [QUALIFIED]: qualified(TOAST_CALL, "  "),
    [AWAIT_CAPTURE]: once(TOAST_CLAIM, `${TOAST_CLAIM}  await null;\n`),
    [CAPTURE_ELSEWHERE]: elsewhere(TOAST_SUPERSEDED),
    "the openPr call drops departure": once(
      TOAST_LAND,
      "    ...clonedPrTarget(item, info, queryClient),\n    stillValid,\n  });",
    ),
  },
  openItem: {
    "the claim removed": once(CLAIM, ""),
    "the claim inside a block": once(CLAIM, `    {\n  ${CLAIM}    }\n`),
    "the claim inside a conditional": once(
      CLAIM,
      `    if (gen > 0) {\n  ${CLAIM}    }\n`,
    ),
    "the claim inside a callback": once(
      CLAIM,
      `    queueMicrotask(() => {\n  ${CLAIM}    });\n`,
    ),
    "the claim after the first await": once(CLAIM, `    await null;\n${CLAIM}`),
    "a throw ahead of the claim": once(
      CLAIM,
      `    if (!item) throw new Error("no item");\n${CLAIM}`,
    ),
    "a navigator call ahead of the claim": once(
      CLAIM,
      `    openIssue({ repoPath: "", repoName: "", number: 0 });\n${CLAIM}`,
    ),
    "the claim above the browser-only arm": (s) =>
      once(
        "    const candidates = openableMatches(item, recents);\n",
        `${CLAIM}    const candidates = openableMatches(item, recents);\n`,
      )(once(CLAIM, "")(s)),
    "superseded no longer reads the claim": once("!claimed() || ", ""),
    "the last superseded check before the navigators removed": once(
      "    }\n    if (superseded()) return;\n",
      "    }\n",
    ),
    "a return between the claim and the first await": once(
      CLAIM,
      `${CLAIM}    if (gen < 0) return;\n`,
    ),
    "an await just before openIssue without a re-check": once(
      "      openIssue({\n",
      "      await null;\n      openIssue({\n",
    ),
    "the openPr arm drops stillValid": once(
      "        beforeSelect: applyLens,\n        stillValid,\n        departure,\n      });\n    } else {",
      "        beforeSelect: applyLens,\n        departure,\n      });\n    } else {",
    ),
    "the openIssue arm drops stillValid": once(
      "        number: item.number,\n        beforeSelect: applyLens,\n        stillValid,\n",
      "        number: item.number,\n        beforeSelect: applyLens,\n",
    ),
    "the claim read inside stillValid": once(
      "      gen === openGen &&\n",
      "      gen === openGen &&\n      claimed() &&\n",
    ),
    "superseded read inside stillValid": once(
      "      gen === openGen &&\n",
      "      gen === openGen &&\n      !superseded() &&\n",
    ),
    "stillValid without the generation": once("      gen === openGen &&\n", ""),
    "stillValid without the epoch": once(
      "      gen === openGen &&\n      useUiStore.getState().interactionEpoch === epochAtRequest;\n",
      "      gen === openGen;\n",
    ),
    "openItem renamed": once(
      "async function openItem(",
      "async function openRow(",
    ),
    "the openPr arm's stillValid behind a ternary": ternary(ITEM_PR, "gen > 0"),
    "the openIssue arm's stillValid behind a ternary": ternary(
      ITEM_ISSUE,
      "gen > 0",
    ),
    "the openIssue arm's stillValid under another key": once(
      ITEM_ISSUE,
      ITEM_ISSUE.replace("stillValid,", () => "valid: stillValid,"),
    ),
    "a spread after the openIssue arm's stillValid": below(
      ITEM_ISSUE,
      "        ...(opts ?? {}),\n",
    ),
    "the superseded check moved into the browser arm": once(
      RESOLVED,
      '    if (gen !== openGen || useUiStore.getState().view !== "mywork") return;\n    if (landing.kind === "superseded") return;\n    if (landing.kind === "browser") {\n      if (superseded()) return;\n',
    ),
    "the superseded check under a braceless condition": once(
      RESOLVED,
      '    if (opts?.preferWorktree) if (superseded()) return;\n    if (landing.kind === "superseded") return;\n    if (landing.kind === "browser") {\n',
    ),
    "superseded reads the claim only on a stale generation": once(
      "gen !== openGen || !claimed() || ",
      "gen !== openGen || (gen !== openGen && !claimed()) || ",
    ),
    "superseded reads the claim only while the wait is shown": once(
      "gen !== openGen || !claimed() || ",
      "gen !== openGen || (pendingGenRef.current === gen && !claimed()) || ",
    ),
    "a nested const shadow of stillValid": once(
      ITEM_ISSUE_CALL,
      `      const stillValid = () => true;\n${ITEM_ISSUE_CALL}`,
    ),
    [QUALIFIED]: qualified(ITEM_ISSUE_CALL, "      "),
    [OPTIONAL]: once(
      ITEM_ISSUE_CALL,
      `      useUiStore.getState().openIssue?.({ repoPath: "", repoName: "", number: 1 });\n${ITEM_ISSUE_CALL}`,
    ),
    [AWAIT_CAPTURE]: once(CLAIM, `${CLAIM}    await null;\n`),
    [CAPTURE_ELSEWHERE]: elsewhere(
      "    const superseded = () =>\n      gen !== openGen || !claimed() ||",
    ),
    "the openPr arm drops departure": once(
      ITEM_PR,
      ITEM_PR.replace("        departure,\n", () => ""),
    ),
    "the openIssue arm drops departure": dropDeparture(ITEM_ISSUE, "        "),
    "the openIssue arm's departure under another key": reDeparture(
      ITEM_ISSUE,
      "        ",
      "from: departure,",
    ),
    "the openIssue arm's departure in a nested object": reDeparture(
      ITEM_ISSUE,
      "        ",
      "meta: { departure, },",
    ),
    "the openIssue arm's stillValid in a nested object": once(
      ITEM_ISSUE,
      ITEM_ISSUE.replace("stillValid,", () => "meta: { stillValid, },"),
    ),
    "the openIssue arm's departure behind a ternary": reDeparture(
      ITEM_ISSUE,
      "        ",
      "departure: gen > 0 ? undefined : departure,",
    ),
    "a spread after the openIssue arm's departure": below(
      `${ITEM_ISSUE}        departure,\n`,
      "        ...(opts ?? {}),\n",
    ),
  },
  openNotification: {
    "the claim removed": once(DOCK_CLAIM, ""),
    "the claim inside a conditional": once(
      DOCK_CLAIM,
      `  if (gen > 0) {\n${DOCK_CLAIM}    }\n`,
    ),
    "the claim after the first await": once(DOCK_CLAIM, `  await null;\n${DOCK_CLAIM}`),
    "a throw ahead of the claim": once(
      DOCK_CLAIM,
      `  if (!n) throw new Error("no row");\n${DOCK_CLAIM}`,
    ),
    "a navigator call ahead of the claim": once(
      DOCK_CLAIM,
      `  openRepoView({ repoPath: "", repoName: "" });\n${DOCK_CLAIM}`,
    ),
    "the claim above the arms that never open a repo": (s) =>
      once(
        '  onClose();\n  if (t.type === "automation-result") {\n',
        `${DOCK_CLAIM}    onClose();\n  if (t.type === "automation-result") {\n`,
      )(once(DOCK_CLAIM, "")(s)),
    "superseded no longer reads the claim": once(
      "    outranked() ||\n    !claimed();\n",
      "    outranked();\n",
    ),
    "a fresh claim in place of the click's own place": once(
      DOCK_CLAIM,
      "  const claimed = claimRepoOpen();\n",
    ),
    "a second claim of the place": once(
      DOCK_CLAIM,
      `${DOCK_CLAIM}  place.claim();\n`,
    ),
    "the place reserved after the click": once(
      "const place = outside?.place ?? reserveRepoOpenOrder();\n",
      "let place = outside?.place;\n  place ??= reserveRepoOpenOrder();\n",
    ),
    "an OS click's own place left out": once(
      "const place = outside?.place ?? reserveRepoOpenOrder();\n",
      "const place = reserveRepoOpenOrder();\n",
    ),
    "the claim read inside stillValid": once(
      "      gen === clickGen &&\n",
      "      gen === clickGen &&\n      claimed() &&\n",
    ),
    // The last await is the new-tab add's; the check ahead of the notices is
    // not the one the navigators need.
    "no superseded check after the last await": once(
      "    }\n    if (superseded()) return;\n    if (!tabReady) return;\n    // The checks above",
      "    }\n    if (!tabReady) return;\n    // The checks above",
    ),
    "an await just before openPr without a re-check": once(
      "    openPr({\n",
      "    await null;\n    openPr({\n",
    ),
    "the openPr call drops stillValid": once(
      "      stillValid,\n      departure,\n      place,\n      onApplied: () => markClickRead(n),\n    });\n  })()",
      "      departure,\n      place,\n      onApplied: () => markClickRead(n),\n    });\n  })()",
    ),
    // The session arm above has the same first lines in its own check.
    "stillValid without the generation": once(
      `      gen === clickGen &&\n${NOTIFICATION_VALID}`,
      NOTIFICATION_VALID,
    ),
    "stillValid without the epoch": once(
      NOTIFICATION_VALID,
      NOTIFICATION_VALID.replace(
        "      useUiStore.getState().interactionEpoch === epochAtRequest &&\n",
        () => "",
      ),
    ),
    "stillValid without the hidden-AI refusal": once(
      NOTIFICATION_VALID,
      NOTIFICATION_VALID.replace("      !endedByHiddenAi() &&\n", () => ""),
    ),
    [RAW_REFUSAL]: once(
      NOTIFICATION_VALID,
      NOTIFICATION_VALID.replace(
        "!endedByHiddenAi()",
        () => "!refusedByHiddenAi(queryClient, n)",
      ),
    ),
    [NO_HIDDEN_AI]: once(
      ENDED_BY_HIDDEN_AI,
      "  const endedByHiddenAi = () => ended(false);\n",
    ),
    [NO_LENS]: once(
      ENDED_BY_LENS,
      "  const endedByLens = (_target: LiveTarget) => ended(false);\n",
    ),
    [ENDED_FALSE]: once("    return saidWhy;\n", "    return false;\n"),
    [WRAPPER_SHADOW]: once(
      NAV_REPO_CALL,
      `      const endedByHiddenAi = () => false;\n${NAV_REPO_CALL}`,
    ),
    [WRAPPER_FUNCTION]: once(
      NAV_REPO_CALL,
      `      function endedByLens() { return false; }\n${NAV_REPO_CALL}`,
    ),
    "stillValid without the dialog refusal": once(
      NOTIFICATION_VALID,
      NOTIFICATION_VALID.replace(
        "      !refusedByDialog(n, true) &&\n",
        () => "",
      ),
    ),
    "stillValid asking for dialogs as at the click": once(
      NOTIFICATION_VALID,
      NOTIFICATION_VALID.replace("(n, true)", () => "(n)"),
    ),
    "stillValid without the upstream lens": once(
      NOTIFICATION_VALID,
      NOTIFICATION_VALID.replace(
        " &&\n      !(needsUpstream && endedByLens(target));",
        () => ";",
      ),
    ),
    "openNotification renamed": once(
      "export function openNotification(",
      "export function openRow(",
    ),
    "the openRun call's stillValid behind a ternary": ternary(
      "runId: t.runId,\n        carryHistory: true,\n        stillValid,\n",
      "gen > 0",
    ),
    "the openAgentTab call's stillValid behind a ternary": ternary(
      "openAgentTab({\n        ...target,\n        carryHistory: true,\n        stillValid,\n",
      "gen > 0",
    ),
    "the openRepoView call's stillValid behind a ternary": ternary(
      "tab: isRepoTab(t.tab) ? t.tab : undefined,\n        carryHistory: true,\n        stillValid,\n",
      "gen > 0",
    ),
    "the openPr call's stillValid behind a ternary": ternary(
      "      stillValid,\n      departure,\n      place,\n      onApplied: () => markClickRead(n),\n    });\n  })()",
      "gen > 0",
    ),
    "the openRun call's target spread after its stillValid": once(
      "openRun({\n        ...target,\n        runId: t.runId,\n        carryHistory: true,\n        stillValid,\n",
      "openRun({\n        runId: t.runId,\n        carryHistory: true,\n        stillValid,\n        ...target,\n",
    ),
    "superseded reads the claim only on a stale generation": once(
      "    outranked() ||\n    !claimed();\n",
      "    outranked() ||\n    (gen !== clickGen && !claimed());\n",
    ),
    "a nested const shadow of stillValid": once(
      NAV_REPO_CALL,
      `      const stillValid = () => true;\n${NAV_REPO_CALL}`,
    ),
    [QUALIFIED]: qualified(NAV_REPO_CALL, "      "),
    [AWAIT_CAPTURE]: once(DOCK_CLAIM, `${DOCK_CLAIM}    await null;\n`),
    [CAPTURE_ELSEWHERE]: elsewhere(
      "  const superseded = () =>\n    gen !== clickGen ||",
    ),
    "the openRun call drops departure": dropDeparture(
      "runId: t.runId,\n        carryHistory: true,\n        stillValid,\n",
      "        ",
    ),
    "the openAgentTab call drops departure": dropDeparture(
      "openAgentTab({\n        ...target,\n        carryHistory: true,\n        stillValid,\n",
      "        ",
    ),
    "the openRepoView call drops departure": dropDeparture(
      "tab: isRepoTab(t.tab) ? t.tab : undefined,\n        carryHistory: true,\n        stillValid,\n",
      "        ",
    ),
    "the openPr call drops departure": once(
      "      stillValid,\n      departure,\n      place,\n      onApplied: () => markClickRead(n),\n    });\n  })()",
      "      stillValid,\n      place,\n      onApplied: () => markClickRead(n),\n    });\n  })()",
    ),
    "the openRun call drops place": dropPlace(
      "runId: t.runId,\n        carryHistory: true,\n        stillValid,\n        departure,\n",
      "        ",
    ),
    "the openAgentTab call drops place": dropPlace(
      "openAgentTab({\n        ...target,\n        carryHistory: true,\n        stillValid,\n        departure,\n",
      "        ",
    ),
    "the openRepoView call drops place": dropPlace(
      "tab: isRepoTab(t.tab) ? t.tab : undefined,\n        carryHistory: true,\n        stillValid,\n        departure,\n",
      "        ",
    ),
    "the openPr call drops place": once(
      "      stillValid,\n      departure,\n      place,\n      onApplied: () => markClickRead(n),\n    });\n  })()",
      "      stillValid,\n      departure,\n      onApplied: () => markClickRead(n),\n    });\n  })()",
    ),
    "the openPr call's place behind a ternary": once(
      "      stillValid,\n      departure,\n      place,\n      onApplied: () => markClickRead(n),\n    });\n  })()",
      "      stillValid,\n      departure,\n      place: gen > 0 ? undefined : place,\n      onApplied: () => markClickRead(n),\n    });\n  })()",
    ),
  },
  openTaskRun: {
    "the claim removed": once(
      TASK_HEAD,
      TASK_HEAD.replace(DOCK_CLAIM, () => ""),
    ),
    "the claim after the first await": once(
      TASK_HEAD,
      TASK_HEAD.replace(DOCK_CLAIM, () => `  await null;\n${DOCK_CLAIM}`),
    ),
    "a return between the claim and the first await": once(
      TASK_HEAD,
      TASK_HEAD.replace(DOCK_CLAIM, () => `${DOCK_CLAIM}    if (gen < 0) return;\n`),
    ),
    "superseded no longer reads the claim": once(
      TASK_SUPERSEDED,
      TASK_SUPERSEDED.replace(
        "startEpoch ||\n    !claimed();\n",
        () => "startEpoch;\n",
      ),
    ),
    "the superseded check after the validate removed": once(
      TASK_VALIDATE,
      '      tabReady = tab !== "late" && tab !== "failed";\n    }\n    const key = taskFolderKey(run.folder);\n',
    ),
    "the openRepoView call drops stillValid": once(
      TASK_LAND,
      '      tab: "tasks",\n      carryHistory: true,\n',
    ),
    "the openRepoView call's stillValid behind a ternary": ternary(
      TASK_LAND,
      "gen > 0",
    ),
    "a spread after the openRepoView call's stillValid": below(
      TASK_LAND,
      "      ...(opts ?? {}),\n",
    ),
    "the claim read inside stillValid": once(
      TASK_VALID,
      TASK_VALID.replace(
        "gen === clickGen &&\n",
        () => "gen === clickGen &&\n      claimed() &&\n",
      ),
    ),
    "stillValid without the generation": once(
      TASK_VALID,
      TASK_VALID.replace("      gen === clickGen &&\n", () => ""),
    ),
    "openTaskRun renamed": once(
      "export function openTaskRun(",
      "export function openRow(",
    ),
    "a nested const shadow of stillValid": once(
      TASK_CALL,
      `    const stillValid = () => true;\n${TASK_CALL}`,
    ),
    [QUALIFIED]: qualified(TASK_CALL, "    "),
    [AWAIT_CAPTURE]: once(TASK_HEAD, `${TASK_HEAD}    await null;\n`),
    [CAPTURE_ELSEWHERE]: elsewhere(
      `  const superseded = () =>\n    gen !== clickGen ||\n${TASK_SUPERSEDED}`,
    ),
    "the openRepoView call drops departure": dropDeparture(
      TASK_LAND,
      "      ",
    ),
    "the openRepoView call drops place": dropPlace(
      `${TASK_LAND}      departure,\n`,
      "      ",
    ),
    "a fresh claim in place of the click's own place": once(
      TASK_HEAD,
      "  onClose();\n  const claimed = claimRepoOpen();\n",
    ),
  },
  openInClone: {
    "the claim removed": once(CLAIM, ""),
    "the claim inside a block": once(CLAIM, `    {\n  ${CLAIM}    }\n`),
    "the claim inside a conditional": once(
      CLAIM,
      `    if (gen > 0) {\n  ${CLAIM}    }\n`,
    ),
    "the claim inside a callback": once(
      CLAIM,
      `    queueMicrotask(() => {\n  ${CLAIM}    });\n`,
    ),
    "the claim after the first await": once(CLAIM, `    await null;\n${CLAIM}`),
    "a throw ahead of the claim": once(
      CLAIM,
      `    if (!item) throw new Error("no item");\n${CLAIM}`,
    ),
    "a navigator call ahead of the claim": once(
      CLAIM,
      `    openIssue({ repoPath: "", repoName: "", number: 0 });\n${CLAIM}`,
    ),
    "a return between the claim and the first await": once(
      CLAIM,
      `${CLAIM}    if (gen < 0) return;\n`,
    ),
    "superseded no longer reads the claim": once("!claimed() || ", ""),
    "the superseded check after the resolve removed": once(
      "    }\n    if (superseded()) return;\n",
      "    }\n",
    ),
    "an await just before openIssue without a re-check": once(
      "      openIssue({\n        repoPath: targetPath,\n",
      "      await null;\n      openIssue({\n        repoPath: targetPath,\n",
    ),
    "the openPr arm drops stillValid": once(
      "        beforeSelect,\n        stillValid,\n        departure,\n      });\n    } else {",
      "        beforeSelect,\n        departure,\n      });\n    } else {",
    ),
    "the openIssue arm drops stillValid": once(
      "        number: target.number,\n        carryHistory: true,\n        beforeSelect,\n        stillValid,\n",
      "        number: target.number,\n        carryHistory: true,\n        beforeSelect,\n",
    ),
    "the claim read inside stillValid": once(
      "      gen === boardOpenGen &&\n",
      "      gen === boardOpenGen &&\n      claimed() &&\n",
    ),
    "superseded read inside stillValid": once(
      "      gen === boardOpenGen &&\n",
      "      gen === boardOpenGen &&\n      !superseded() &&\n",
    ),
    "stillValid without the generation": once(
      "      gen === boardOpenGen &&\n",
      "",
    ),
    "stillValid without the epoch": once(
      "      gen === boardOpenGen &&\n      useUiStore.getState().interactionEpoch === epochAtRequest;\n",
      "      gen === boardOpenGen;\n",
    ),
    "a second claim in the file, in openItem": once(
      "    const gen = bumpBoardOpenGen();\n",
      "    const gen = bumpBoardOpenGen();\n    claimRepoOpen();\n",
    ),
    "a second claim in the file, through reserveRepoOpen": once(
      "    const gen = bumpBoardOpenGen();\n",
      "    const gen = bumpBoardOpenGen();\n    reserveRepoOpen();\n",
    ),
    "a second claim in the file, through reserveRepoOpenOrder": once(
      "    const gen = bumpBoardOpenGen();\n",
      "    const gen = bumpBoardOpenGen();\n    reserveRepoOpenOrder().claim();\n",
    ),
    "a second claim in the file, through claimRepoOpenOrder": once(
      "    const gen = bumpBoardOpenGen();\n",
      "    const gen = bumpBoardOpenGen();\n    claimRepoOpenOrder();\n",
    ),
    "a second claim in the file, through claimWarmRepoShell": once(
      "    const gen = bumpBoardOpenGen();\n",
      '    const gen = bumpBoardOpenGen();\n    void claimWarmRepoShell("");\n',
    ),
    "a second claim in the file, through an aliased import": (s) =>
      once(
        "    const gen = bumpBoardOpenGen();\n",
        "    const gen = bumpBoardOpenGen();\n    claimOpen();\n",
      )(
        once(
          "import { claimRepoOpen } from",
          "import { claimRepoOpen, claimRepoOpen as claimOpen } from",
        )(s),
      ),
    "openInClone renamed": once(
      "async function openInClone(",
      "async function openClone(",
    ),
    "the openPr arm's stillValid behind a ternary": ternary(CLONE_PR, "here"),
    "the openIssue arm's stillValid behind a ternary": ternary(
      CLONE_ISSUE,
      "here",
    ),
    "an inline spread after the openPr arm's stillValid": below(
      CLONE_PR,
      "        ...(here ? { stillValid: undefined } : {}),\n",
    ),
    "a named spread after the openIssue arm's stillValid": below(
      CLONE_ISSUE,
      "        ...overrides,\n",
    ),
    "a getter after the openIssue arm's stillValid": below(
      CLONE_ISSUE,
      "        get stillValid() { return undefined; },\n",
    ),
    "the superseded check moved into the browser arm": once(
      RESOLVED,
      '    if (gen !== boardOpenGen || !boardShowing(repoPath)) return;\n    if (landing.kind === "superseded") return;\n    if (landing.kind === "browser") {\n      if (superseded()) return;\n',
    ),
    "the superseded check under an else": once(
      RESOLVED,
      '    if (landing.kind === "superseded") return;\n    else if (activeIsUpstream) if (superseded()) return;\n    if (landing.kind === "browser") {\n',
    ),
    "superseded reads the claim only on a stale generation": once(
      "gen !== boardOpenGen || !claimed() || ",
      "gen !== boardOpenGen || (gen !== boardOpenGen && !claimed()) || ",
    ),
    "a nested const shadow of stillValid": once(
      ITEM_ISSUE_CALL,
      `      const stillValid = () => true;\n${ITEM_ISSUE_CALL}`,
    ),
    [QUALIFIED]: qualified(ITEM_ISSUE_CALL, "      "),
    [AWAIT_CAPTURE]: once(CLAIM, `${CLAIM}    await null;\n`),
    [CAPTURE_ELSEWHERE]: elsewhere(
      "    const superseded = () =>\n      gen !== boardOpenGen ||",
    ),
    "the openPr arm drops departure": dropDeparture(CLONE_PR, "        "),
    "the openIssue arm drops departure": dropDeparture(CLONE_ISSUE, "        "),
    "the openIssue arm's departure under another key": reDeparture(
      CLONE_ISSUE,
      "        ",
      "from: departure,",
    ),
    "the openIssue arm's departure in a nested object": reDeparture(
      CLONE_ISSUE,
      "        ",
      "meta: { departure, },",
    ),
    "the openIssue arm's stillValid in a nested object": once(
      CLONE_ISSUE,
      CLONE_ISSUE.replace("stillValid,", () => "meta: { stillValid, },"),
    ),
    "the openIssue arm's departure behind a ternary": reDeparture(
      CLONE_ISSUE,
      "        ",
      "departure: here ? undefined : departure,",
    ),
    "a spread after the openIssue arm's departure": below(
      `${CLONE_ISSUE}        departure,\n`,
      "        ...overrides,\n",
    ),
  },
};

/** Mutants only one rule sees: every problem the pin reports names that rule. */
const SOLE = [
  ["openItem", "the openIssue arm's stillValid under another key", "shorthand"],
  [
    "openInClone",
    "a getter after the openIssue arm's stillValid",
    "names stillValid",
  ],
  [
    "openInClone",
    "a named spread after the openIssue arm's stillValid",
    "spreads after",
  ],
  [
    "openItem",
    "the superseded check under a braceless condition",
    "statement of its own",
  ],
  ["openInClone", "the superseded check under an else", "statement of its own"],
  ["openItem", OPTIONAL, "openIssue call"],
  ["openItem", "the openIssue arm's departure under another key", "shorthand"],
  ["openItem", "the openIssue arm's departure in a nested object", "shorthand"],
  [
    "openInClone",
    "the openIssue arm's departure in a nested object",
    "shorthand",
  ],
  [
    "openItem",
    "the openIssue arm's stillValid in a nested object",
    "shorthand",
  ],
  [
    "openInClone",
    "the openIssue arm's stillValid in a nested object",
    "shorthand",
  ],
  ...["openRun", "openAgentTab", "openRepoView", "openPr"].map((call) => [
    "openNotification",
    `the ${call} call drops place`,
    `${call} call`,
  ]),
  ["openTaskRun", "the openRepoView call drops place", "openRepoView call"],
  ["openNotification", RAW_REFUSAL, "isn't exactly its generation"],
  ["openNotification", NO_HIDDEN_AI, "wrapper endedByHiddenAi isn't"],
  ["openNotification", NO_LENS, "wrapper endedByLens isn't"],
  ["openNotification", ENDED_FALSE, "wrapper ended isn't"],
  ["openNotification", WRAPPER_SHADOW, "endedByHiddenAi is bound 2 times"],
  ["openNotification", WRAPPER_FUNCTION, "endedByLens is bound 2 times"],
  ...Object.keys(SITES).flatMap((name) => [
    [name, AWAIT_CAPTURE, "before it captures"],
    [name, CAPTURE_ELSEWHERE, "from the folder on screen"],
    [name, QUALIFIED, "openRepoView call"],
    [
      name,
      "a nested const shadow of stillValid",
      "isn't exactly its generation",
    ],
  ]),
];

for (const name of Object.keys(SITES)) {
  test(`${name} claims the open at the click and reads it before navigating`, () => {
    assert.deepEqual(claimProblems(name, read(SITES[name].file)), []);
  });

  test(`negative control: every mutant of ${name}'s claim fails the pin`, () => {
    const source = read(SITES[name].file);
    for (const [label, mutate] of Object.entries(MUTANTS[name])) {
      const mutant = mutate(source);
      assert.notEqual(mutant, source, `mutant "${label}" didn't apply`);
      assert.ok(
        claimProblems(name, mutant).length > 0,
        `the pin passed mutant "${label}"`,
      );
    }
  });
}

test("each mutant that only one rule sees fails on that rule alone", () => {
  for (const [name, label, rule] of SOLE) {
    const problems = claimProblems(
      name,
      MUTANTS[name][label](read(SITES[name].file)),
    );
    assert.ok(
      problems.length > 0 && problems.every((p) => p.includes(rule)),
      `${name} "${label}": ${problems}`,
    );
  }
});
