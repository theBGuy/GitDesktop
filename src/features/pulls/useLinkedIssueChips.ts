import { useQueryClient } from "@tanstack/react-query";
import { Marked, type Token } from "marked";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { awaitQueryInput, type InputWait } from "@/lib/ai/generate-inputs";
import {
  issueDetailsOptions,
  issueListOptions,
  useIssueList,
} from "@/lib/git/queries";
import type { RemoteLens } from "@/lib/git/types";
import { extractIssueNumbers } from "@/lib/issues/extract";
import { jiraIssueView } from "@/lib/jira/api";
import { extractJiraKeys } from "@/lib/jira/keys";
import { jiraIssuesOptions, useJiraIssues } from "@/lib/jira/queries";
import type { JiraLink } from "@/lib/jira/store";
import { remoteStateMatches } from "@/lib/remote-state-filter";
import type { JiraMentionChip, LinkedIssueChip } from "./LinkedIssuesField";
import {
  addExtractedIssue,
  backfillFromOpenPage,
  bucketFor,
  dismissIssue,
  fillIssueMeta,
  INITIAL_LINKED_ISSUE_BUCKETS,
  isPullRequestUrl,
  type LinkedIssueBucket,
  type LinkedIssueBuckets,
  type LinkedIssueTargetSig,
  linkedIssueTargetKey,
  pickIssue,
  routeBucketUpdate,
  seedBuckets,
  toggleIssueKeyword,
  upsertAiIssues,
} from "./linked-issue-selection";

/** A validated real issue the model may link (grounded candidate for the AI
 *  generate). Structurally matches `useGeneratePrDescription`'s IssueCandidate. */
export interface IssueCandidate {
  number: number;
  title: string;
  state: string;
}

/** One ref peeled from a body's trailing block or seeded manually: the issue
 *  number plus the keyword to preserve (a pre-existing `Closes` stays closes). */
export interface BodyRef {
  number: number;
  keyword: "closes" | "relates";
}

// A trailing-block line: `Closes #N` or `Relates to #N` (case-insensitive),
// optional surrounding whitespace. The block is the run of these lines at the
// very end of the body (blank lines between/after are consumed).
const REF_LINE = /^(closes|relates to)\s+#(\d+)\s*$/i;
// A trailing Jira mention line: `Relates to KEY-123` (case-insensitive). Only
// `Relates to` is recognized — `Closes KEY` is deliberately NOT a form (Jira
// tickets are never closed from PR text, so we neither peel nor compose it).
const JIRA_REF_LINE = /^relates to\s+([A-Z][A-Z0-9_]*-\d+)\s*$/i;

/**
 * Peel the EXACT trailing ref block off a PR body for the ACTIVE tracker `kind`.
 * The block is the run of final lines each matching either the numeric form
 * (`Closes #N` / `Relates to #N`) or the Jira mention form (`Relates to KEY-123`);
 * blank lines between/after are consumed. The whole block is walked, but only
 * ACTIVE-kind lines are EXTRACTED into chips — INACTIVE-kind lines are RE-APPENDED
 * to `text` in canonical form and original relative order, so an unedited save
 * loses no line of either kind. Prose refs elsewhere in the body are untouched.
 *
 * Contract: exactly ONE of `refs` / `jiraRefs` is populated (the active kind); the
 * other is always `[]`. Native: a repeated number yields one ref, at its first
 * line's position, that closes when any of its lines says Closes. Jira: first
 * occurrence wins.
 *
 *   native: "x\n\nCloses #6\nRelates to JIRA-4"
 *             → { text: "x\n\nRelates to JIRA-4", refs: [C#6] }
 *   jira:   same input → { text: "x\n\nCloses #6", jiraRefs: [JIRA-4] }
 */
export function splitBodyRefBlock(
  body: string,
  kind: "native" | "jira",
): {
  text: string;
  refs: BodyRef[];
  jiraRefs: string[];
} {
  const lines = body.split("\n");
  // Walk up from the end, collecting block lines (either kind); blank lines
  // inside/after the block are consumed but not treated as refs. Stop at the
  // first non-blank, non-ref line — that's the end of the description text. The
  // two forms never overlap (the numeric form requires `#\d+`).
  let cut = lines.length; // index where the block (incl. its leading blanks) starts
  // Each block line captured bottom-to-top, tagged by kind so the inactive ones
  // can be re-appended in original (top-to-bottom) order.
  type BlockLine =
    | { kind: "native"; ref: BodyRef }
    | { kind: "jira"; key: string };
  const block: BlockLine[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.trim() === "") {
      // A trailing/inside blank before any ref is consumed. Keep scanning; `cut`
      // only advances past a ref line.
      cut = i;
      continue;
    }
    const m = REF_LINE.exec(line);
    if (m) {
      block.push({
        kind: "native",
        ref: {
          number: Number.parseInt(m[2], 10),
          keyword: m[1].toLowerCase() === "closes" ? "closes" : "relates",
        },
      });
      cut = i;
      continue;
    }
    const jm = JIRA_REF_LINE.exec(line);
    if (!jm) break;
    block.push({ kind: "jira", key: jm[1].toUpperCase() });
    cut = i;
  }
  // No block at all → whole body is text; leave it as-is.
  if (block.length === 0) {
    return { text: body.trimEnd(), refs: [], jiraRefs: [] };
  }
  // `block` is bottom-to-top; reverse to original order.
  block.reverse();

  // Extract the ACTIVE kind; collect INACTIVE lines to re-append (canonical
  // form, so no stray CRLF/whitespace from the raw source rides along).
  const refs: BodyRef[] = [];
  const jiraRefs: string[] = [];
  const inactiveLines: string[] = [];
  if (kind === "native") {
    // Dedupe by number at its first line's position; a Closes on any of its
    // lines wins, so a repeated reference is never weakened.
    const byNumber = new Map<number, "closes" | "relates">();
    for (const b of block)
      if (b.kind === "native" && byNumber.get(b.ref.number) !== "closes")
        byNumber.set(b.ref.number, b.ref.keyword);
    const emitted = new Set<number>();
    for (const b of block) {
      if (b.kind === "native") {
        if (emitted.has(b.ref.number)) continue;
        emitted.add(b.ref.number);
        const keyword = byNumber.get(b.ref.number);
        if (keyword) refs.push({ number: b.ref.number, keyword });
      } else {
        inactiveLines.push(`Relates to ${b.key}`);
      }
    }
  } else {
    // Jira active: extract mention keys (first occurrence wins — no keyword to
    // carry). Inactive numeric lines re-appended in canonical form.
    const emittedJira = new Set<string>();
    for (const b of block) {
      if (b.kind === "jira") {
        if (emittedJira.has(b.key)) continue;
        emittedJira.add(b.key);
        jiraRefs.push(b.key);
      } else {
        inactiveLines.push(
          b.ref.keyword === "closes"
            ? `Closes #${b.ref.number}`
            : `Relates to #${b.ref.number}`,
        );
      }
    }
  }

  // Prose above the block, then any inactive-kind lines re-appended below it
  // (separated by one blank line when prose remains). `filter(Boolean)` collapses
  // an empty prose half so a block-only body doesn't gain a leading blank line.
  const prose = lines.slice(0, cut).join("\n").trimEnd();
  const text =
    inactiveLines.length > 0
      ? [prose, inactiveLines.join("\n")].filter(Boolean).join("\n\n")
      : prose;
  return { text, refs, jiraRefs };
}

/** Text + ref lines joined by a blank line; either part absent degrades cleanly
 *  (text alone / lines alone / ""). */
function appendRefLines(text: string, refLines: string[]): string {
  return [text.trimEnd(), refLines.join("\n")].filter(Boolean).join("\n\n");
}

const nativeRefLine = (r: BodyRef) =>
  r.keyword === "closes" ? `Closes #${r.number}` : `Relates to #${r.number}`;

/** A reference line written in the text: GitHub's closing family or "relates
 *  to" (which only mentions), ASCII spaces, then `#N` or a Jira key. Only what
 *  both GitHub and GitLab read as a reference counts: the keyword's first
 *  letter in either case and the rest lowercase, and a key in capitals. */
const WRITTEN_REF_LINE =
  /^(?:([Cc]lose[sd]?|[Ff]ix(?:es|ed)?|[Rr]esolve[sd]?)|[Rr]elates +to) +(#\d+|[A-Z][A-Z0-9_]*-\d+)$/;
// Plain GFM: the app's own instance lexes forge references as their own tokens.
const REF_LEXER = new Marked({ gfm: true });
// Elements whose opening tag code-styles or hides what follows it on a forge.
const HIDING_TAG =
  /<(?:pre|code|script|style|textarea|xmp|plaintext|listing|noscript|iframe|noembed|noframes|template|title|svg|math|samp|kbd|tt|var)(?=[\s/>]|$)/i;
const COMPLETE_COMMENT = /<!--[\s\S]*?-->/g;
// `marked` has no footnotes, so it lexes one as a definition or a paragraph; a
// forge lets one interrupt a paragraph and folds the lazy lines under it into a
// definition it may never render, so any line of a block's raw can open one.
const FOOTNOTE_DEF = /^ {0,3}\[\^[^\]]*\]:/m;
// An opening tag's attribute run, quoted values matched whole.
const OPEN_TAG_ATTRS = /<[a-z][^\s/>]*((?:"[^"]*"|'[^']*'|[^"'>])*)/gi;
const QUOTED_VALUE = /"[^"]*"|'[^']*'/g;
// Attributes a forge that keeps them can hide an element's content with.
const HIDING_ATTR = /(?:^|[\s/])(?:hidden|style)(?=[\s=/>]|$)/i;
// GitHub caps a body at 65,536 characters; past this bound the lexer's cost on
// adversarial input outgrows a submit-time call, so nothing counts.
const MAX_SCANNED_TEXT = 100_000;

/** Whether a block's raw can hide or code-style what follows: a `$$` math
 *  opener (a forge extension `marked` doesn't lex), a footnote definition, or
 *  HTML that hides. */
function hidesWhatFollows(raw: string): boolean {
  if (raw.includes("$$") || FOOTNOTE_DEF.test(raw)) return true;
  if (!raw.includes("<")) return false;
  const rest = raw.replace(COMPLETE_COMMENT, "");
  if (rest.includes("<!--") || HIDING_TAG.test(rest)) return true;
  for (const tag of rest.matchAll(OPEN_TAG_ATTRS)) {
    if (HIDING_ATTR.test(tag[1].replace(QUOTED_VALUE, ""))) return true;
  }
  return false;
}

/** Whether a comment in `raw` spans lines. Inside a list item `marked` folds
 *  an unindented closing line in lazily, while a forge ends the HTML block
 *  with the item and leaves the comment open over the rest of the text. */
function commentSpansLines(raw: string): boolean {
  return raw.match(COMPLETE_COMMENT)?.some((c) => c.includes("\n")) ?? false;
}

function recordRefLine(line: string, refs: Map<string, BodyRef["keyword"]>) {
  const m = WRITTEN_REF_LINE.exec(line.trim());
  if (!m) return;
  const target = m[2].toUpperCase();
  if (m[1] !== undefined) refs.set(target, "closes");
  else if (!refs.has(target)) refs.set(target, "relates");
}

/** Records the lines lying wholly inside one inline `text` token, bounded on
 *  each side by a newline in that token, a `br` token or the block's edge; a
 *  line touching any other token (span, tag, link, emphasis) never counts. */
function recordPlainLines(
  inline: Token[],
  refs: Map<string, BodyRef["keyword"]>,
) {
  inline.forEach((token, i) => {
    if (token.type !== "text") return;
    const pieces = token.raw.split("\n");
    const leftBound = i === 0 || inline[i - 1].type === "br";
    const rightBound = i === inline.length - 1 || inline[i + 1].type === "br";
    pieces.forEach((piece, j) => {
      if ((j > 0 || leftBound) && (j < pieces.length - 1 || rightBound)) {
        recordRefLine(piece, refs);
      }
    });
  });
}

/** Walks blocks in order; true once a stop rule fired, which ends the count. */
function walkRefBlocks(
  blocks: Token[],
  refs: Map<string, BodyRef["keyword"]>,
  inItem = false,
): boolean {
  for (const block of blocks) {
    // Code is escaped on the page, so nothing in it stops the count.
    if (block.type === "space" || block.type === "code") continue;
    if (block.type === "list") {
      for (const item of block.items) {
        if (item.task) {
          if (hidesWhatFollows(item.raw) || commentSpansLines(item.raw))
            return true;
        } else if (walkRefBlocks(item.tokens, refs, true)) return true;
      }
      continue;
    }
    if (hidesWhatFollows(block.raw)) return true;
    if (inItem && block.type === "html" && commentSpansLines(block.raw))
      return true;
    // `marked` takes a block opener on the line after `[a]:` as the
    // destination; a forge opens the block there.
    if (block.type === "def" && block.raw.trim().includes("\n")) return true;
    if (block.type !== "paragraph" && block.type !== "text") continue;
    // A single `$` may open an inline math span within this block.
    if (block.raw.includes("$")) continue;
    if (Array.isArray(block.tokens)) recordPlainLines(block.tokens, refs);
  }
  return false;
}

/** Each issue the text references on a line of its own, by its strongest
 *  keyword there; keyed `#N`, or by the Jira key, which counts only in
 *  capitals. A line counts when it is exactly a keyword and one reference
 *  ({@link WRITTEN_REF_LINE}'s grammar), wholly plain text of a paragraph or
 *  non-task list item outside a quote, in a block holding no `$` with nothing
 *  that stops the scan in or before that block. It may miss a real line (the
 *  chip then writes a second one) but must never count one a forge renders as
 *  code or hides: it reads the markdown lexer's blocks and stops at HTML that
 *  can hide or code-style what follows, at `$$`, at a footnote definition
 *  opening any line of a block (a paragraph's or list item's included), and at a
 *  definition whose destination sits on a later line; a text over
 *  MAX_SCANNED_TEXT counts nothing. Out of its sight: text ending
 *  inside an unclosed fence or comment (the chip lines land inside it),
 *  wherever `marked` and a forge's parser disagree (math, GitLab front matter
 *  and `>>>` quotes, a declaration with no space after its letters, a bare URL
 *  a forge autolinks after parsing, an empty task item), and DOM-level effects
 *  of malformed HTML such as an unbalanced attribute quote. */
function writtenRefs(text: string): Map<string, BodyRef["keyword"]> {
  const refs = new Map<string, BodyRef["keyword"]>();
  if (text.length > MAX_SCANNED_TEXT) return refs;
  let blocks: Token[];
  try {
    blocks = REF_LEXER.lexer(text);
  } catch {
    return refs;
  }
  walkRefBlocks(blocks, refs);
  return refs;
}

/** Whether a written reference already says what a chip's line would: a
 *  closing line covers either chip, a relates line only a relates chip. */
function covers(
  written: BodyRef["keyword"] | undefined,
  chip: BodyRef["keyword"],
): boolean {
  return written === "closes" || (written === "relates" && chip === "relates");
}

/**
 * Compose the final body: text + the chips' `Closes #N` / `Relates to #N`
 * lines, for every create and edit save. A chip writes no line when a counting
 * line anywhere in the text ({@link writtenRefs}) already references its issue
 * at least as strongly ({@link covers}); no chip left returns `text` untouched.
 * The rest merge with the trailing block through {@link splitBodyRefBlock}, so
 * a reopen re-splits to the same chips and a typed Closes is never weakened.
 */
export function composeBodyWithRefs(
  text: string,
  chips: LinkedIssueChip[],
): string {
  const written = writtenRefs(text);
  const kept = chips.filter(
    (c) => !covers(written.get(`#${c.number}`), c.keyword),
  );
  if (kept.length === 0) return text;
  const { text: rest, refs } = splitBodyRefBlock(
    appendRefLines(text, kept.map(nativeRefLine)),
    "native",
  );
  return appendRefLines(rest, refs.map(nativeRefLine));
}

/**
 * The Jira-mention twin of {@link composeBodyWithRefs}: text + the chips'
 * `Relates to KEY` lines, the same no-chips, written-reference and merge rules
 * (a key typed and chipped is written once). Only `Relates to` is emitted —
 * there is no close form for Jira — so any written reference line covers it.
 */
export function composeBodyWithJiraRefs(
  text: string,
  chips: JiraMentionChip[],
): string {
  const written = writtenRefs(text);
  const kept = chips.filter(
    (c) => !covers(written.get(c.key.toUpperCase()), "relates"),
  );
  if (kept.length === 0) return text;
  const line = (key: string) => `Relates to ${key}`;
  const { text: rest, jiraRefs } = splitBodyRefBlock(
    appendRefLines(
      text,
      kept.map((c) => line(c.key)),
    ),
    "jira",
  );
  return appendRefLines(rest, jiraRefs.map(line));
}

/** Lowercased tokens (length ≥ 4, split on non-alphanumerics) for ranking issue
 *  titles against the branch + commit subjects by shared-token overlap. Shared by
 *  the native and Jira candidate rankers. */
function rankTokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 4),
  );
}

/** Count shared ≥4-char tokens between a title/summary and the rank text (the
 *  branch + commit subjects). Shared scoring for both hooks' candidate ranking. */
function sharedTokenScore(title: string, rankText: Set<string>): number {
  let score = 0;
  for (const t of rankTokens(title)) if (rankText.has(t)) score++;
  return score;
}

/** Tie-break comparator: newest `updatedAt` first, as a proper three-way that
 *  returns 0 for equal timestamps (a comparator that never returns 0 violates the
 *  sort contract). ISO-8601 strings compare correctly as plain strings — no
 *  locale-sensitive `localeCompare`. */
function byUpdatedAtDesc(a: string, b: string): number {
  if (a > b) return -1;
  if (a < b) return 1;
  return 0;
}

/** An open-page row the issue candidate derivation reads. */
interface IssuePageRow {
  number: number;
  title: string;
  state: string;
  updatedAt: string;
}

/** The numbers an issue run probes once its open page answered: untitled chips
 *  and extraction hits that are neither chips nor dismissed, both off the raw page. */
function issueNumbersToProbe(
  bucket: LinkedIssueBucket,
  page: readonly IssuePageRow[],
  extractionText: string,
): number[] {
  const onPage = new Set(page.map((i) => i.number));
  const chipNumbers = new Set(bucket.chips.map((c) => c.number));
  const wanted = new Set<number>();
  for (const c of bucket.chips)
    if (c.title === "" && !onPage.has(c.number)) wanted.add(c.number);
  for (const n of extractIssueNumbers(extractionText))
    if (!onPage.has(n) && !chipNumbers.has(n) && !bucket.dismissed.has(n))
      wanted.add(n);
  return [...wanted];
}

/** One target's prompt issue candidates, cap 8: its chips (an untitled one titled
 *  from the raw page, else its probe), then extraction hits that are real issues
 *  (on the raw page, then probed), then the open page's best shared-token matches.
 *  The ranking reads only rows filed open by their own state; every number
 *  lookup reads the raw page, since a hit there only names an issue. */
function deriveIssueCandidates(input: {
  bucket: LinkedIssueBucket;
  page: readonly IssuePageRow[] | undefined;
  probes: ReadonlyMap<number, IssueCandidate>;
  headBranch: string | null;
  commitSubjects: readonly string[];
}): IssueCandidate[] {
  const { bucket, page, probes, headBranch, commitSubjects } = input;
  const openRows = page?.filter((i) => remoteStateMatches(i.state, "open"));
  const pinned: IssueCandidate[] = bucket.chips.map((c) => {
    const hit =
      c.title === ""
        ? (page?.find((i) => i.number === c.number) ?? probes.get(c.number))
        : undefined;
    return hit
      ? { number: c.number, title: hit.title, state: hit.state }
      : { number: c.number, title: c.title, state: c.state };
  });
  const pinnedNumbers = new Set(pinned.map((c) => c.number));
  const extracted = extractIssueNumbers(
    `${headBranch ?? ""}\n${commitSubjects.join("\n")}`,
  ).filter((n) => !pinnedNumbers.has(n) && !bucket.dismissed.has(n));
  const pagePins = extracted.flatMap((n) => {
    const hit = page?.find((i) => i.number === n);
    return hit ? [{ number: n, title: hit.title, state: hit.state }] : [];
  });
  const probePins = extracted.flatMap((n) => {
    const hit = probes.get(n);
    return hit && !page?.some((i) => i.number === n) ? [hit] : [];
  });
  for (const c of [...pagePins, ...probePins]) {
    if (pinnedNumbers.has(c.number)) continue;
    pinnedNumbers.add(c.number);
    pinned.push(c);
  }
  const rankText = rankTokens(
    `${headBranch ?? ""} ${commitSubjects.join(" ")}`,
  );
  const ranked = (openRows ?? [])
    .filter((i) => !pinnedNumbers.has(i.number))
    .map((i) => ({ issue: i, score: sharedTokenScore(i.title, rankText) }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        byUpdatedAtDesc(a.issue.updatedAt, b.issue.updatedAt),
    )
    .map((r) => ({
      number: r.issue.number,
      title: r.issue.title,
      state: r.issue.state,
    }));
  return [...pinned, ...ranked].slice(0, 8);
}

/** A Jira page row the Jira candidate derivation reads. */
interface JiraPageRow {
  key: string;
  summary: string;
  statusCategory: string;
  updatedAt: string;
}

/** The prompt's Jira candidates, cap 8: the chips (an empty summary filled from
 *  the page), then extraction keys on the page that are neither chips nor
 *  dismissed, then every other page row by shared-token score. */
function deriveJiraCandidates(input: {
  chips: readonly JiraMentionChip[];
  dismissed: ReadonlySet<string>;
  page: readonly JiraPageRow[] | undefined;
  projectKey: string;
  headBranch: string | null;
  commitSubjects: readonly string[];
}): JiraCandidate[] {
  const { chips, dismissed, page, projectKey, headBranch, commitSubjects } =
    input;
  const pinned: JiraCandidate[] = chips.map((c) => {
    const hit =
      c.summary === "" ? page?.find((i) => i.key === c.key) : undefined;
    return {
      key: c.key,
      summary: hit?.summary ?? c.summary,
      statusCategory: hit?.statusCategory ?? c.statusCategory,
    };
  });
  const pinnedKeys = new Set(pinned.map((c) => c.key));
  for (const key of extractJiraKeys(
    `${headBranch ?? ""}\n${commitSubjects.join("\n")}`,
    projectKey,
  )) {
    if (pinnedKeys.has(key) || dismissed.has(key)) continue;
    const hit = page?.find((i) => i.key === key);
    if (!hit) continue;
    pinnedKeys.add(key);
    pinned.push({
      key,
      summary: hit.summary,
      statusCategory: hit.statusCategory,
    });
  }
  const rankText = rankTokens(
    `${headBranch ?? ""} ${commitSubjects.join(" ")}`,
  );
  const ranked = (page ?? [])
    .filter((i) => !pinnedKeys.has(i.key))
    .map((i) => ({ issue: i, score: sharedTokenScore(i.summary, rankText) }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        byUpdatedAtDesc(a.issue.updatedAt, b.issue.updatedAt),
    )
    .map((r) => ({
      key: r.issue.key,
      summary: r.issue.summary,
      statusCategory: r.issue.statusCategory,
    }));
  return [...pinned, ...ranked].slice(0, 8);
}

/** A chip reset; `follow` keeps the edit session (see `sessionRef`). */
export interface ResetOpts {
  follow?: boolean;
}

/** Resolves one run's issue candidates; see `pinCandidates`. */
export type ResolveIssueCandidates = (
  usable: boolean,
  wait: InputWait,
  run?: { sig?: LinkedIssueTargetSig; commitSubjects?: string[] },
) => Promise<IssueCandidate[]>;

/** Resolves one run's Jira candidates from the caller's awaited link. */
export type ResolveJiraCandidates = (
  link: JiraLink | null,
  wait: InputWait,
) => Promise<JiraCandidate[]>;

/**
 * The shared linked-issue chip state machine used by the create, edit and
 * local-create paths: chips, dismissed/probed refs, extraction seeding, AI union,
 * candidate ranking. Fully inert while `enabled` is false (no queries, no seeding),
 * so a caller can mount it unconditionally and gate on forge/dialog state. Knows
 * only the forge's own issue tracker — the Jira sibling is
 * {@link useJiraMentionChips}.
 *
 * All of it is per TARGET (`repoPath` + `lens`): an issue number means a
 * different issue on another target, so a flip shows that target's own cluster
 * and a flip back restores this one. Async writes land in the bucket of the
 * target they were started under, never whichever one is on screen by then.
 */
export function useLinkedIssueChips(opts: {
  repoPath: string;
  lens: RemoteLens;
  /** Master gate — when false the hook is fully inert (no queries, no seeding). */
  enabled: boolean;
  /** Extraction text sources; re-seed when they change. */
  headBranch: string | null;
  commitSubjects: string[];
}): {
  chips: LinkedIssueChip[];
  /** `follow` keeps the edit session: a run pinned before it still records
   *  the candidates it fed. */
  resetWith: (refs: BodyRef[], opts?: ResetOpts) => void;
  toggleKeyword: (n: number) => void;
  remove: (n: number) => void;
  pick: (n: number) => void;
  /** Pins the press render's chips and generation, synchronously, for one run.
   *  Called in the press handler, so a reseed before the run's first read can't
   *  pair one cycle's chips with another's generation. */
  pinCandidates: () => ResolveIssueCandidates;
  /** `sig` names the target the draft's run was started under; omitted, the
   *  target of the render that produced this function. */
  upsertFromDraft: (
    draft: { closes: number[]; relates: number[] },
    sig?: LinkedIssueTargetSig,
  ) => void;
} {
  const { repoPath, lens, enabled, headBranch, commitSubjects } = opts;
  const queryClient = useQueryClient();
  const targetKey = linkedIssueTargetKey({ repoPath, lens });

  // Open issues (page of 50) to validate seeds against and to rank as prompt
  // candidates. Uses the caller's lens, so the parent target reads the parent's
  // issues; its placeholder is lens-matched, so a flip never reads another
  // target's page.
  // Only the candidate ranking files rows by their own state
  // (`deriveIssueCandidates`); every lookup here reads the raw page.
  const issueList = useIssueList(repoPath, enabled, "open", 50, lens);

  // Every target's chips + dismissals; the visible cluster is the current one.
  // Each async write carries the reset generation it was fired in, so one that
  // settles after a reset is dropped instead of reviving a cleared cluster.
  const [buckets, setBuckets] = useState<LinkedIssueBuckets>(
    INITIAL_LINKED_ISSUE_BUCKETS,
  );
  // The generation's source of truth; `buckets.generation` is its applied
  // mirror. It advances synchronously in `resetWith`, so the reset's own probes
  // carry the new value. The two differ only between a reset and its render —
  // the create dialogs reset in an effect of the same passive flush as this
  // hook's — so effects reading rendered inputs bail then and re-run once it
  // renders.
  const generationRef = useRef(INITIAL_LINKED_ISSUE_BUCKETS.generation);
  const chips = bucketFor(buckets, targetKey).chips;
  // Per target: numbers already probed this reset-cycle (present-or-absent from
  // the open page), so each probe runs at most once per number per target.
  const probedRef = useRef<Map<string, Set<number>>>(new Map());
  // Per target: the exact candidate set last fed to the AI generate —
  // `upsertFromDraft` resolves an AI-proposed number's title/state from the
  // run's own target's set.
  const lastCandidatesRef = useRef<Map<string, Map<number, IssueCandidate>>>(
    new Map(),
  );
  // The edit session a run's fed set belongs to. A reset that only follows the
  // stored record keeps it, so a run pressed before that reset still records
  // what it fed; any other reset starts a new session and drops the record.
  const sessionRef = useRef(0);
  // `enabled` as of the last commit, for landings that settle after it: a
  // caller may compose chips while the field is hidden, so a chip that lands
  // then would write a line nobody saw.
  const enabledRef = useRef(enabled);
  useLayoutEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);

  function probedFor(key: string): Set<number> {
    let probed = probedRef.current.get(key);
    if (!probed) {
      probed = new Set();
      probedRef.current.set(key, probed);
    }
    return probed;
  }
  function route(
    key: string,
    gen: number,
    update: (bucket: LinkedIssueBucket) => LinkedIssueBucket,
  ) {
    setBuckets((prev) => routeBucketUpdate(prev, key, gen, update));
  }
  // Resolve a chip's title/state once; a failed probe leaves the chip as it is.
  function probeTitle(key: string, gen: number, n: number) {
    probedFor(key).add(n);
    queryClient
      .fetchQuery(issueDetailsOptions(repoPath, n, lens))
      .then((issue) => route(key, gen, (b) => fillIssueMeta(b, n, issue)))
      .catch(() => undefined);
  }

  // Reset EVERY target's chip state and seed the current one from body-parsed
  // refs. An unresolvable body-parsed ref KEEPS its chip with title "" (the
  // author's existing content must never be silently dropped; contrast
  // extraction seeds, which drop when unverified). Resolves titles/states
  // lazily from the open page or a one-shot probe.
  const resetWith = useEffectEvent((refs: BodyRef[], opts?: ResetOpts) => {
    // Advance first, then seed with that value: the counter and the applied
    // generation must stay in lockstep.
    generationRef.current += 1;
    const gen = generationRef.current;
    probedRef.current = new Map();
    if (!opts?.follow) {
      sessionRef.current += 1;
      lastCandidatesRef.current = new Map();
    }
    // Seed a chip per body ref, keyword preserved, source "manual"; title/state
    // fill in lazily below. A repeated number keeps its first appearance.
    const seen = new Set<number>();
    const seeded: LinkedIssueChip[] = [];
    const unresolved: number[] = [];
    for (const r of refs) {
      if (seen.has(r.number)) continue;
      seen.add(r.number);
      const hit = (issueList.data ?? []).find((i) => i.number === r.number);
      seeded.push({
        number: r.number,
        title: hit?.title ?? "",
        state: hit?.state ?? "OPEN",
        keyword: r.keyword,
        source: "manual",
        aiSuggestedClose: false,
      });
      if (!hit) unresolved.push(r.number);
    }
    setBuckets(seedBuckets(gen, targetKey, seeded));
    // Not on the open page yet — probe once to resolve title/state, but keep
    // the chip regardless of the probe outcome (author content is preserved).
    if (enabled) for (const n of unresolved) probeTitle(targetKey, gen, n);
  });

  // Backfill a body-parsed chip's title/state once the open-issues page arrives.
  // Only touches chips still missing a title, so it never fights a probe result or a
  // user edit. A chip NOT on the open page is probed once here — resetWith's own
  // probe is skipped when `enabled` still reflects the pre-open render, so this is
  // the reliable resolution point. A failed probe leaves the chip intact (title "").
  const backfillTitles = useEffectEvent(
    (
      key: string,
      openIssues: NonNullable<typeof issueList.data>,
      current: LinkedIssueChip[],
    ) => {
      const gen = generationRef.current;
      // Rendered chips from before a reset in this same flush would mark their
      // numbers probed for the new cycle; the reset's own render re-runs this.
      if (buckets.generation !== gen) return;
      route(key, gen, (b) => backfillFromOpenPage(b, openIssues));
      // Probe any still-unresolved chip not on the open page, once per number.
      const probed = probedFor(key);
      for (const c of current) {
        if (c.title !== "" || probed.has(c.number)) continue;
        if (openIssues.some((i) => i.number === c.number)) continue;
        probeTitle(key, gen, c.number);
      }
    },
  );
  useEffect(() => {
    if (!enabled || !issueList.data) return;
    backfillTitles(targetKey, issueList.data, chips);
  }, [enabled, issueList.data, chips, targetKey]);

  function toggleKeyword(issueNumber: number) {
    route(targetKey, generationRef.current, (b) =>
      toggleIssueKeyword(b, issueNumber),
    );
  }
  function remove(issueNumber: number) {
    route(targetKey, generationRef.current, (b) =>
      dismissIssue(b, issueNumber),
    );
  }
  // Manual pick: explicit intent, so it clears any prior dismissal and adds a
  // `manual` relates chip (the picker already excludes current chips). The picker
  // offers CLOSED issues too, which aren't on the open page — seed those with an
  // empty title/state so the backfill-probe effect resolves them (a placeholder
  // `#N`/OPEN would be a permanent lie: that effect only targets empty titles).
  // Clearing the probed marker lets the effect re-probe this number.
  function pick(issueNumber: number) {
    probedFor(targetKey).delete(issueNumber);
    const found = (issueList.data ?? []).find((i) => i.number === issueNumber);
    route(targetKey, generationRef.current, (b) =>
      pickIssue(b, {
        number: issueNumber,
        title: found?.title ?? "",
        state: found?.state ?? "",
        keyword: "relates",
        source: "manual",
        aiSuggestedClose: false,
      }),
    );
  }

  // Extraction seeding: pull candidate issue numbers from the head branch name and
  // commit subjects, then add a chip for each that's a real repo issue — resolved
  // from the open page or probed once. A failed probe (a deleted issue, or noise)
  // adds nothing, and neither does a probe that answers with a pull request.
  // Dismissed/present numbers skipped; once per number per reset, per target, so
  // returning to a target re-seeds only what it lacks.
  const seedExtractedIssues = useEffectEvent(
    (
      key: string,
      numbers: number[],
      openIssues: typeof issueList.data,
      renderedGeneration: number,
    ) => {
      const gen = generationRef.current;
      // A reset queued in this same flush hasn't rendered yet, so `numbers` came
      // from the previous draft's head and commits; its render re-runs this.
      if (renderedGeneration !== gen) return;
      const current = bucketFor(buckets, key);
      const existing = new Set(current.chips.map((c) => c.number));
      const probed = probedFor(key);
      for (const n of numbers) {
        if (existing.has(n) || current.dismissed.has(n)) continue;
        const hit = openIssues?.find((i) => i.number === n);
        if (hit) {
          if (enabledRef.current)
            route(key, gen, (b) => addExtractedIssue(b, extractedChip(hit)));
          continue;
        }
        // Not on the open page — probe the tracker once. Skip if the open list
        // hasn't loaded yet (a later run resolves it) so we don't probe numbers
        // that would have matched the page.
        if (!openIssues) continue;
        if (probed.has(n)) continue;
        // `gen` was read at fire time: a reset before this settles makes the
        // seed stale.
        probed.add(n);
        // gh's `issue view` answers a pull request's number too; that answer
        // stays probed and adds no chip. An answer landing while the hook is
        // disabled is dropped unprobed, so the run `enabled`'s return re-fires
        // probes it again.
        queryClient
          .fetchQuery(issueDetailsOptions(repoPath, n, lens))
          .then((issue) => {
            if (isPullRequestUrl(issue.url)) return;
            if (!enabledRef.current) {
              probed.delete(n);
              return;
            }
            route(key, gen, (b) => addExtractedIssue(b, extractedChip(issue)));
          })
          .catch(() => undefined);
      }
    },
  );
  // Join the subjects into a stable string so a fresh `commitSubjects` array each
  // render doesn't re-fire this effect (the seeder is idempotent, but keep it to
  // real changes). `targetKey` re-runs it on a flip to seed the incoming target,
  // and the rendered generation once a reset renders.
  const subjectsText = commitSubjects.join("\n");
  const renderedGeneration = buckets.generation;
  useEffect(() => {
    if (!enabled) return;
    const numbers = extractIssueNumbers(`${headBranch ?? ""}\n${subjectsText}`);
    if (numbers.length === 0) return;
    seedExtractedIssues(targetKey, numbers, issueList.data, renderedGeneration);
  }, [
    enabled,
    headBranch,
    subjectsText,
    issueList.data,
    targetKey,
    renderedGeneration,
  ]);

  // Pins this render's buckets and edit session. The resolver reads the hook
  // again only to compare `sessionRef` before recording the fed set, so a new
  // session after the press records nothing for the old one.
  function pinCandidates(): ResolveIssueCandidates {
    const pinnedBuckets = buckets;
    const pinnedSession = sessionRef.current;
    const pinnedTarget = { repoPath, lens };
    const pinnedHead = headBranch;
    const pinnedSubjects = commitSubjects;
    return async (usable, wait, run) => {
      const sig = run?.sig ?? pinnedTarget;
      const key = linkedIssueTargetKey(sig);
      if (!usable) {
        if (sessionRef.current === pinnedSession)
          lastCandidatesRef.current.delete(key);
        return [];
      }
      const subjects = run?.commitSubjects ?? pinnedSubjects;
      const bucket = bucketFor(pinnedBuckets, key);
      const page = await awaitQueryInput(
        queryClient,
        issueListOptions(sig.repoPath, "open", 50, sig.lens),
        wait,
      );
      const probes = new Map<number, IssueCandidate>();
      if (page) {
        const wanted = issueNumbersToProbe(
          bucket,
          page,
          `${pinnedHead ?? ""}\n${subjects.join("\n")}`,
        );
        await Promise.all(
          wanted.map(async (n) => {
            const issue = await awaitQueryInput(
              queryClient,
              issueDetailsOptions(sig.repoPath, n, sig.lens),
              wait,
            );
            if (issue && !isPullRequestUrl(issue.url))
              probes.set(n, {
                number: n,
                title: issue.title,
                state: issue.state,
              });
          }),
        );
      }
      const candidates = deriveIssueCandidates({
        bucket,
        page,
        probes,
        headBranch: pinnedHead,
        commitSubjects: subjects,
      });
      if (sessionRef.current === pinnedSession)
        lastCandidatesRef.current.set(
          key,
          new Map(candidates.map((c) => [c.number, c])),
        );
      return candidates;
    };
  }

  // Union the model's proposed close/relate numbers into the run target's chip
  // cluster — a chunk arriving after a flip lands in the target the run was
  // grounded against, whose candidates resolve its titles.
  function upsertFromDraft(
    draft: { closes: number[]; relates: number[] },
    sig?: LinkedIssueTargetSig,
  ) {
    const key = sig ? linkedIssueTargetKey(sig) : targetKey;
    const fed = lastCandidatesRef.current.get(key) ?? new Map();
    route(key, generationRef.current, (b) => upsertAiIssues(b, draft, fed));
  }

  return {
    chips,
    resetWith,
    toggleKeyword,
    remove,
    pick,
    pinCandidates,
    upsertFromDraft,
  };
}

/** An extraction-seeded chip for a validated issue. */
function extractedChip(issue: {
  number: number;
  title: string;
  state: string;
}): LinkedIssueChip {
  return {
    number: issue.number,
    title: issue.title,
    state: issue.state,
    keyword: "relates",
    source: "extraction",
    aiSuggestedClose: false,
  };
}

/** A validated Jira issue the model may MENTION (grounded candidate for the AI
 *  generate). Structurally matches `useGeneratePrDescription`'s JiraCandidate. */
export interface JiraCandidate {
  key: string;
  summary: string;
  statusCategory: string;
}

/**
 * The Jira twin of {@link useLinkedIssueChips} for Bitbucket repos with a linked
 * project (no native tracker). Same state machine — dismissed set, manual picks,
 * extraction seeding, AI union, candidate ranking — but keyed by the human key
 * (`PROJ-123`) and MENTION-ONLY: no keyword, no close semantics; chips compose into
 * the body as `Relates to KEY` lines. Fully inert while `enabled` is false.
 */
export function useJiraMentionChips(opts: {
  repoPath: string;
  /** Master gate — when false the hook is fully inert (no queries, no seeding). */
  enabled: boolean;
  /** Extraction text sources; re-seed when they change. */
  headBranch: string | null;
  commitSubjects: string[];
  /** The repo's Jira link (site + project). Null ⇒ the hook is inert regardless
   *  of `enabled` (nothing to fetch or extract against). */
  link: JiraLink | null;
}): {
  chips: JiraMentionChip[];
  /** `follow` keeps the edit session; see useLinkedIssueChips. */
  resetWith: (keys: string[], opts?: ResetOpts) => void;
  remove: (key: string) => void;
  pick: (key: string) => void;
  /** Pins the press render's chips, dismissals and generation for one run;
   *  called in the press handler, like the forge hook's. */
  pinCandidates: () => ResolveJiraCandidates;
  upsertFromDraft: (draft: { jiraMentions: string[] }) => void;
} {
  const { repoPath, enabled, headBranch, commitSubjects, link } = opts;
  const queryClient = useQueryClient();

  // Open page of the linked project's issues to validate seeds against and to
  // rank as prompt candidates. `useJiraIssues` gates on `!!link`, so pass null to
  // disable when the hook is inert (or the repo is unlinked).
  const active = enabled && !!link;
  const issueList = useJiraIssues(repoPath, active ? link : null, "open");

  const [chips, setChips] = useState<JiraMentionChip[]>([]);
  // Each async write carries the reset generation it was fired in and is dropped
  // if a reset lands first. The ref is the source of truth, advanced
  // synchronously in `resetWith` (the create dialog's open-seed effect runs
  // before this hook's in one flush); `chipsGeneration` is the rendered mirror.
  // A repo switch always closes and reseeds the dialog, and Jira has one link
  // per repo, so this covers what per-target buckets cover on the forge path.
  const generationRef = useRef(0);
  const [chipsGeneration, setChipsGeneration] = useState(0);
  // A key the user removed (or that came in dismissed): upserts (seed/AI) skip it;
  // a MANUAL pick clears it (explicit intent overrides). Reset in resetWith.
  const dismissedRef = useRef<Set<string>>(new Set());
  // Keys already probed this reset-cycle (present-or-absent from the open page),
  // so the per-key fetch runs at most once per key per reset.
  const probedRef = useRef<Set<string>>(new Set());
  // The exact candidate set last fed to the AI generate — `upsertFromDraft`
  // resolves an AI-proposed key's summary/status from here.
  const lastCandidatesRef = useRef<Map<string, JiraCandidate>>(new Map());
  // The edit session the fed set belongs to; see useLinkedIssueChips.
  const sessionRef = useRef(0);
  // `active` as of the last commit; see `enabledRef` in useLinkedIssueChips.
  const activeRef = useRef(active);
  useLayoutEffect(() => {
    activeRef.current = active;
  }, [active]);

  // Resolve a chip's summary/status once; a failed probe, or an answer under
  // another key, leaves the chip as it is.
  function probeSummary(gen: number, siteHost: string, key: string) {
    probedRef.current.add(key);
    jiraIssueView(siteHost, key)
      .then((issue) => {
        if (generationRef.current !== gen) return;
        if (issue.key.toUpperCase() !== key.toUpperCase()) return;
        setChips((prev) =>
          prev.map((c) =>
            c.key === key && c.summary === ""
              ? {
                  ...c,
                  summary: issue.summary,
                  statusCategory: issue.statusCategory,
                }
              : c,
          ),
        );
      })
      .catch(() => undefined);
  }

  // Reset and seed from body-parsed keys. An unresolvable key KEEPS its chip with
  // summary "" (author content is never silently dropped; contrast extraction seeds,
  // which drop when unverified); summary/status resolve lazily.
  const resetWith = useEffectEvent((keys: string[], opts?: ResetOpts) => {
    // Advance first: every write below, and every probe fired from here, carries
    // the new generation.
    generationRef.current += 1;
    const gen = generationRef.current;
    dismissedRef.current = new Set();
    probedRef.current = new Set();
    if (!opts?.follow) {
      sessionRef.current += 1;
      lastCandidatesRef.current = new Map();
    }
    const seen = new Set<string>();
    const seeded: JiraMentionChip[] = [];
    for (const key of keys) {
      if (seen.has(key)) continue;
      seen.add(key);
      const hit = (issueList.data ?? []).find((i) => i.key === key);
      seeded.push({
        key,
        summary: hit?.summary ?? "",
        statusCategory: hit?.statusCategory ?? "",
        source: "manual",
      });
      // Not on the open page yet — probe once to resolve summary/status, but keep
      // the chip regardless of the probe outcome (author content is preserved).
      if (!hit && active && link) probeSummary(gen, link.siteHost, key);
    }
    setChips(seeded);
    setChipsGeneration(gen);
  });

  // Backfill a chip's summary/status once the open page arrives. Only touches chips
  // still missing a summary, so it never fights a probe result or a user edit. A chip
  // NOT on the open page is probed once here — `resetWith`'s own probe is skipped
  // when `active` still reflects the pre-open render. A failed probe leaves the chip
  // intact (summary "").
  const backfillSummaries = useEffectEvent(
    (
      siteHost: string,
      openIssues: NonNullable<typeof issueList.data>,
      current: JiraMentionChip[],
    ) => {
      const gen = generationRef.current;
      // Rendered chips from before a reset in this same flush would mark their
      // keys probed for the new cycle; the reset's own render re-runs this.
      if (chipsGeneration !== gen) return;
      setChips((prev) => {
        let changed = false;
        const next = prev.map((c) => {
          if (c.summary !== "") return c;
          const hit = openIssues.find((i) => i.key === c.key);
          if (!hit) return c;
          changed = true;
          return {
            ...c,
            summary: hit.summary,
            statusCategory: hit.statusCategory,
          };
        });
        return changed ? next : prev;
      });
      // Probe any still-unresolved chip not on the open page, once per key.
      for (const c of current) {
        if (c.summary !== "" || probedRef.current.has(c.key)) continue;
        if (openIssues.some((i) => i.key === c.key)) continue;
        probeSummary(gen, siteHost, c.key);
      }
    },
  );
  useEffect(() => {
    if (!active || !issueList.data || !link) return;
    backfillSummaries(link.siteHost, issueList.data, chips);
  }, [active, issueList.data, link, chips]);

  function remove(key: string) {
    dismissedRef.current.add(key);
    setChips((prev) => prev.filter((c) => c.key !== key));
  }
  // Manual pick: explicit intent, so it clears any prior dismissal and adds a
  // `manual` chip (the picker already excludes current chips). The picker offers ALL
  // states, which aren't on the open page — seed those with an empty summary so the
  // backfill-probe effect resolves them (a `key` placeholder would be a permanent
  // lie: that effect only targets empty summaries). Clearing the probed marker lets
  // the effect re-probe this key.
  function pick(key: string) {
    dismissedRef.current.delete(key);
    probedRef.current.delete(key);
    const found = (issueList.data ?? []).find((i) => i.key === key);
    setChips((prev) => {
      if (prev.some((c) => c.key === key)) return prev;
      return [
        ...prev,
        {
          key,
          summary: found?.summary ?? "",
          statusCategory: found?.statusCategory ?? "",
          source: "manual",
        },
      ];
    });
  }

  // Extraction seeding: pull linked-project keys from the head branch and commit
  // subjects, then add a chip for each that's a real project issue — resolved from
  // the open page or probed once (dropped on any error). Dismissed/present keys
  // skipped; once per key per reset.
  const seedExtractedKeys = useEffectEvent(
    (
      keys: string[],
      openIssues: typeof issueList.data,
      renderedGeneration: number,
    ) => {
      // A reset queued in this same flush hasn't rendered yet, so `keys` came
      // from the previous draft's head and commits; its render re-runs this.
      const gen = generationRef.current;
      if (renderedGeneration !== gen) return;
      const existing = new Set(chips.map((c) => c.key));
      for (const key of keys) {
        if (existing.has(key) || dismissedRef.current.has(key)) continue;
        const hit = openIssues?.find((i) => i.key === key);
        if (hit) {
          if (!activeRef.current) continue;
          setChips((prev) =>
            prev.some((c) => c.key === key)
              ? prev
              : [
                  ...prev,
                  {
                    key,
                    summary: hit.summary,
                    statusCategory: hit.statusCategory,
                    source: "extraction",
                  },
                ],
          );
          continue;
        }
        // Not on the open page — probe the project once. Skip if the open list
        // hasn't loaded yet (a later run resolves it) so we don't probe keys that
        // would have matched the page.
        if (!openIssues) continue;
        if (probedRef.current.has(key) || !link) continue;
        probedRef.current.add(key);
        jiraIssueView(link.siteHost, key)
          .then((issue) => {
            if (generationRef.current !== gen) return;
            if (dismissedRef.current.has(key)) return;
            // Dropped unprobed, so the run `active`'s return re-fires probes
            // it again.
            if (!activeRef.current) {
              probedRef.current.delete(key);
              return;
            }
            // An answer under another key is not the issue the text named.
            if (issue.key.toUpperCase() !== key.toUpperCase()) return;
            setChips((prev) =>
              prev.some((c) => c.key === key)
                ? prev
                : [
                    ...prev,
                    {
                      key: issue.key,
                      summary: issue.summary,
                      statusCategory: issue.statusCategory,
                      source: "extraction",
                    },
                  ],
            );
          })
          .catch(() => undefined);
      }
    },
  );
  const subjectsText = commitSubjects.join("\n");
  useEffect(() => {
    if (!active || !link) return;
    const keys = extractJiraKeys(
      `${headBranch ?? ""}\n${subjectsText}`,
      link.projectKey,
    );
    if (keys.length === 0) return;
    seedExtractedKeys(keys, issueList.data, chipsGeneration);
  }, [active, link, headBranch, subjectsText, issueList.data, chipsGeneration]);

  // Pins the rendered chips, the edit session and a copy of the dismissals.
  // The fed map is keyed by UPPERCASED key: AI mention keys arrive uppercased
  // from `extractPrDraft`, while candidate keys come raw from Jira.
  function pinCandidates(): ResolveJiraCandidates {
    const pinnedChips = chips;
    const pinnedSession = sessionRef.current;
    const pinnedDismissed = new Set(dismissedRef.current);
    const pinnedRepo = repoPath;
    const pinnedHead = headBranch;
    const pinnedSubjects = commitSubjects;
    return async (runLink, wait) => {
      if (!runLink) {
        if (sessionRef.current === pinnedSession)
          lastCandidatesRef.current = new Map();
        return [];
      }
      const page = await awaitQueryInput(
        queryClient,
        jiraIssuesOptions(pinnedRepo, runLink, "open"),
        wait,
      );
      const candidates = deriveJiraCandidates({
        chips: pinnedChips,
        dismissed: pinnedDismissed,
        page,
        projectKey: runLink.projectKey,
        headBranch: pinnedHead,
        commitSubjects: pinnedSubjects,
      });
      if (sessionRef.current === pinnedSession)
        lastCandidatesRef.current = new Map(
          candidates.map((c) => [c.key.toUpperCase(), c]),
        );
      return candidates;
    };
  }

  // Union the model's proposed mention keys into the chip cluster, marked `ai`.
  // Skip dismissed keys; skip existing chips. Resolve a new chip's summary/status
  // from the last-built candidates (looked up case-insensitively). Needs no
  // generation stamp: a reset empties the candidate set its keys resolve against.
  function upsertFromDraft(draft: { jiraMentions: string[] }) {
    const fed = lastCandidatesRef.current;
    setChips((prev) => {
      let next = prev;
      for (const key of draft.jiraMentions) {
        if (dismissedRef.current.has(key)) continue;
        if (next.some((c) => c.key === key)) continue;
        const meta = fed.get(key.toUpperCase());
        if (!meta) continue;
        next = [
          ...next,
          {
            key,
            summary: meta.summary,
            statusCategory: meta.statusCategory,
            source: "ai",
          },
        ];
      }
      return next;
    });
  }

  return { chips, resetWith, remove, pick, pinCandidates, upsertFromDraft };
}
