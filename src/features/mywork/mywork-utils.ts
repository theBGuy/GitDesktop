import type {
  ForgeProvider,
  MyWorkItem,
  MyWorkPage,
  MyWorkReviewSeed,
  MyWorkReviewState,
  MyWorkReviews,
} from "@/lib/git/types";
import { prRef } from "@/lib/pulls/pr-state";

/** Which slice of the inbox the tab strip is showing. */
export type MyWorkTab = "all" | "prs" | "issues";

export const MY_WORK_LISTBOX_ID = "my-work-listbox";

/** Stable DOM id per row, so the filter input's aria-activedescendant can point
 *  at the keyboard-highlighted option. The item URL is unique per item, and the
 *  encoding is injective (every char outside `[A-Za-z0-9-]`, `_` included,
 *  becomes `_` + its 4-hex UTF-16 unit), so the id stays unique and needs no
 *  CSS escaping. */
export const myWorkOptionId = (url: string) =>
  `my-work-${url.replace(
    /[^A-Za-z0-9-]/g,
    (c) => `_${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  )}`;

/**
 * Newest first by `updatedAt`. Forge timestamps are untrusted, so an
 * unparseable date sorts to the bottom rather than landing wherever a NaN
 * comparison drops it.
 */
function sortMyWork(items: readonly MyWorkItem[]): MyWorkItem[] {
  return items.toSorted((a, b) => {
    const at = Date.parse(a.updatedAt);
    const bt = Date.parse(b.updatedAt);
    const aOk = !Number.isNaN(at);
    const bOk = !Number.isNaN(bt);
    if (aOk !== bOk) return aOk ? -1 : 1;
    if (!aOk) return 0;
    return bt - at;
  });
}

/**
 * Every provider's leg merged into one page, in the order given. Dedups by
 * `url` — the identity a row navigates by — keeping the first leg's copy, and
 * never re-caps: each leg arrives already capped, so `truncated` only has to
 * carry whether ANY of them was.
 */
export function mergeMyWorkPages(
  pages: Array<MyWorkPage | undefined>,
): MyWorkPage {
  const seen = new Set<string>();
  const items: MyWorkItem[] = [];
  for (const page of pages) {
    for (const item of page?.items ?? []) {
      if (seen.has(item.url)) continue;
      seen.add(item.url);
      items.push(item);
    }
  }
  return {
    items: sortMyWork(items),
    truncated: pages.some((p) => p?.truncated ?? false),
  };
}

/** The review slice the Review switch picks. */
export type MyWorkReviewPick = "any" | "requested" | "reviewed";

/** One forge chip: a (provider, host) pair the rows came from. `multiHost` is
 *  true while that provider has two or more hosts in the rows, so the chip's
 *  label has to name the host. */
export interface MyWorkSource {
  key: string;
  provider: ForgeProvider;
  host: string;
  multiHost: boolean;
}

const MY_WORK_TABS: readonly MyWorkTab[] = ["all", "prs", "issues"];

const PROVIDER_ORDER: Record<ForgeProvider, number> = {
  github: 0,
  gitlab: 1,
  bitbucket: 2,
};

/** Every state the wire may carry; total so a new state fails to compile here. */
const KNOWN_REVIEW_STATES: Record<MyWorkReviewState, true> = {
  none: true,
  requested: true,
  reviewed: true,
  notRequested: true,
  unknown: true,
  pending: true,
};

/** Per pick, the states a pull request carries when its forge could not say
 *  whether it belongs under that pick. To review leaves "notRequested" out:
 *  that answer is exact there. */
const UNREPORTED_UNDER: Record<MyWorkReviewPick, readonly MyWorkReviewState[]> =
  {
    any: [],
    requested: ["unknown"],
    reviewed: ["unknown", "notRequested"],
  };

/** Host names compare case-insensitively, so one host is one source however
 *  a forge spells it. */
export const myWorkSourceKey = (
  item: Pick<MyWorkItem, "provider" | "host">,
): string => `${item.provider}:${item.host.toLowerCase()}`;

/** The distinct sources of `items`: github, gitlab, bitbucket, then host
 *  ascending. */
export function myWorkSources(items: readonly MyWorkItem[]): MyWorkSource[] {
  const byKey = new Map<string, MyWorkSource>();
  const hosts = new Map<ForgeProvider, number>();
  for (const item of items) {
    const key = myWorkSourceKey(item);
    if (byKey.has(key)) continue;
    byKey.set(key, {
      key,
      provider: item.provider,
      host: item.host.toLowerCase(),
      multiHost: false,
    });
    hosts.set(item.provider, (hosts.get(item.provider) ?? 0) + 1);
  }
  return [...byKey.values()]
    .map((s) => ({ ...s, multiHost: (hosts.get(s.provider) ?? 0) >= 2 }))
    .sort((a, b) => {
      const byProvider =
        PROVIDER_ORDER[a.provider] - PROVIDER_ORDER[b.provider];
      if (byProvider !== 0) return byProvider;
      if (a.host === b.host) return 0;
      return a.host < b.host ? -1 : 1;
    });
}

/** An issue has no review state. The wire is untrusted, so a pull request
 *  carrying anything but the known states reads as "unknown", never "none". */
export function reviewStateOf(item: MyWorkItem): MyWorkReviewState {
  if (!item.isPullRequest) return "none";
  const value: unknown = item.reviewState;
  return typeof value === "string" && Object.hasOwn(KNOWN_REVIEW_STATES, value)
    ? (value as MyWorkReviewState)
    : "unknown";
}

/** The states the unreported note counts under `pick`. */
export const unreportedUnder = (
  pick: MyWorkReviewPick,
): readonly MyWorkReviewState[] => UNREPORTED_UNDER[pick];

/** Issues have no review state, so the Issues slice never applies a pick. */
const reviewForTab = (
  tab: MyWorkTab,
  review: MyWorkReviewPick,
): MyWorkReviewPick => (tab === "issues" ? "any" : review);

export function myWorkMatchesKind(item: MyWorkItem, tab: MyWorkTab): boolean {
  if (tab === "prs") return item.isPullRequest;
  if (tab === "issues") return !item.isPullRequest;
  return true;
}

/** An empty pick is no pick: every source matches. */
export function myWorkMatchesSource(
  item: MyWorkItem,
  sources: readonly string[],
): boolean {
  return sources.length === 0 || sources.includes(myWorkSourceKey(item));
}

/** A pick other than "any" keeps only pull requests whose forge reported
 *  exactly that state. */
export function myWorkMatchesReview(
  item: MyWorkItem,
  review: MyWorkReviewPick,
): boolean {
  if (review === "any") return true;
  return item.isPullRequest && reviewStateOf(item) === review;
}

export function myWorkMatchesText(item: MyWorkItem, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    item.title.toLowerCase().includes(q) ||
    item.repoFullName.toLowerCase().includes(q) ||
    `#${item.number}`.includes(q) ||
    myWorkRef(item).toLowerCase().includes(q)
  );
}

/** The rows a tab + filters leave visible. Client-side over already-loaded
 *  data, so no debounce: every keystroke re-filters an array, never the
 *  network. Callers pass effective picks; the Issues tab ignores `review`. */
export function filterMyWork(
  items: readonly MyWorkItem[],
  tab: MyWorkTab,
  query: string,
  more: { sources?: readonly string[]; review?: MyWorkReviewPick } = {},
): MyWorkItem[] {
  const sources = more.sources ?? [];
  const review = reviewForTab(tab, more.review ?? "any");
  return items.filter(
    (item) =>
      myWorkMatchesKind(item, tab) &&
      myWorkMatchesSource(item, sources) &&
      myWorkMatchesReview(item, review) &&
      myWorkMatchesText(item, query),
  );
}

/** Faceted counts: each control's numbers follow the OTHER filters. */
export interface MyWorkFacets {
  /** Rows each tab would show under the source and review picks. */
  tabs: Record<MyWorkTab, number>;
  /** Per source key, its rows under the current tab and review pick. Every
   *  source in the rows has an entry, 0 included. */
  sources: Record<string, number>;
  /** Pull requests of the current tab and picked sources in each state. */
  review: { requested: number; reviewed: number };
  /** Per source key, the pull requests of the current tab and picked sources
   *  that the review pick leaves out because the forge could not say. Only
   *  sources with at least one; empty under "any" and on the Issues tab. */
  unreported: Record<string, number>;
}

/** Every count My work shows, in one pass. Takes no text query: typing moves
 *  no count. */
export function myWorkFacets(
  items: readonly MyWorkItem[],
  {
    tab,
    sources,
    review,
  }: {
    tab: MyWorkTab;
    sources: readonly string[];
    review: MyWorkReviewPick;
  },
): MyWorkFacets {
  const facets: MyWorkFacets = {
    tabs: { all: 0, prs: 0, issues: 0 },
    sources: {},
    review: { requested: 0, reviewed: 0 },
    unreported: {},
  };
  const current = reviewForTab(tab, review);
  const unreported = unreportedUnder(current);
  for (const item of items) {
    const key = myWorkSourceKey(item);
    const picked = myWorkMatchesSource(item, sources);
    if (picked) {
      for (const t of MY_WORK_TABS) {
        if (
          myWorkMatchesKind(item, t) &&
          myWorkMatchesReview(item, reviewForTab(t, review))
        ) {
          facets.tabs[t] += 1;
        }
      }
    }
    const inTab = myWorkMatchesKind(item, tab);
    facets.sources[key] ??= 0;
    if (inTab && myWorkMatchesReview(item, current)) facets.sources[key] += 1;
    if (!picked || !inTab || !item.isPullRequest) continue;
    if (myWorkMatchesReview(item, "requested")) facets.review.requested += 1;
    if (myWorkMatchesReview(item, "reviewed")) facets.review.reviewed += 1;
    if (unreported.includes(reviewStateOf(item))) {
      facets.unreported[key] = (facets.unreported[key] ?? 0) + 1;
    }
  }
  return facets;
}

/** The ref a row prints: a request's per-forge sigil (`!12` on GitLab), and
 *  `#N` for an issue on every forge. The filter matches it too. */
export function myWorkRef(item: MyWorkItem): string {
  return item.isPullRequest
    ? prRef(item.provider, item.number)
    : `#${item.number}`;
}

/** What one load left on screen, its review read's answer or hold included,
 *  kept so the next load of the same leg can show it while that load's own
 *  read runs. */
export interface MyWorkShownReviews {
  /** The displayed review state of every row the load listed. */
  states: readonly (readonly [url: string, state: MyWorkReviewState])[];
  /** The rows the read added, as displayed: only those that made that load's
   *  page cut. */
  lateRows: readonly MyWorkItem[];
  /** The previous displayed GitHub page's truncation flag (always false on
   *  GitLab, whose review read never marks a page). */
  truncated: boolean;
  /** The page cut `lateRows` were listed under; null when there are none. */
  limit: number | null;
  /** The display rested on a review read that answered (landed or failed), its
   *  own or one it held; false for a page still waiting on its first check. */
  answered: boolean;
}

/** What a provider leg's review read has to say about its current page.
 *  `held` is what the previous load displayed, while this load's read is out:
 *  it speaks only for rows that load listed. */
export type MyWorkOverlay =
  | { kind: "none" }
  | { kind: "pending" }
  | { kind: "failed" }
  | { kind: "landed"; facts: MyWorkReviews }
  | { kind: "held"; shown: MyWorkShownReviews };

const EMPTY_SEED: MyWorkReviewSeed = {
  requestedIncomplete: false,
  requestedHiddenUrls: [],
  requestedHiddenOnlyCause: false,
  cutUrls: [],
  reviewerClearUrls: [],
  pendingHosts: [],
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const stringsOf = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];

/** The page's seed, field by field: an absent or malformed field reads as the
 *  empty seed's value, and a list keeps its readable entries and drops the
 *  malformed ones. The hidden-hit cause clears truncation, so it stands only
 *  beside a non-empty list of the hits it names whose every entry is readable. */
function seedOf(page: MyWorkPage): MyWorkReviewSeed {
  const raw: unknown = page.reviewSeed;
  if (!isRecord(raw)) return EMPTY_SEED;
  const hidden = raw.requestedHiddenUrls;
  const hiddenReadable =
    Array.isArray(hidden) &&
    hidden.length > 0 &&
    hidden.every((u: unknown) => typeof u === "string");
  return {
    requestedIncomplete: raw.requestedIncomplete === true,
    requestedHiddenUrls: stringsOf(hidden),
    requestedHiddenOnlyCause:
      raw.requestedHiddenOnlyCause === true && hiddenReadable,
    cutUrls: stringsOf(raw.cutUrls),
    reviewerClearUrls: stringsOf(raw.reviewerClearUrls),
    pendingHosts: Array.isArray(raw.pendingHosts)
      ? raw.pendingHosts.flatMap((h: unknown) =>
          isRecord(h) && typeof h.host === "string"
            ? [{ host: h.host, urls: stringsOf(h.urls) }]
            : [],
        )
      : [],
  };
}

/** Mirror of the Rust merge's sort key: a timestamp only in its canonical
 *  fixed-width UTC spelling, else "" so it sorts last. */
function mergeKey(item: MyWorkItem): string {
  const s: unknown = item.updatedAt;
  if (typeof s !== "string" || s.length !== 24) return "";
  return !Number.isNaN(Date.parse(s)) && new Date(s).toISOString() === s
    ? s
    : "";
}

/** Stable two-way merge of two newest-first lists; `a` wins a tie. */
function mergeNewestFirst(
  a: readonly MyWorkItem[],
  b: readonly MyWorkItem[],
): MyWorkItem[] {
  const out: MyWorkItem[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (mergeKey(b[j]) > mergeKey(a[i])) out.push(b[j++]);
    else out.push(a[i++]);
  }
  return [...out, ...a.slice(i), ...b.slice(j)];
}

type GithubFacts = Extract<MyWorkReviews, { provider: "github" }>;
type GitlabHostFacts = Extract<
  MyWorkReviews,
  { provider: "gitlab" }
>["hosts"][number];

/** A late row carries every field the screen reads, and the state the reviews
 *  command emits for it (pending for a pull request, none for an issue), so one
 *  malformed row can never reach the list. Its number must be a non-negative
 *  safe integer, since opening the row sends it to the backend as an unsigned
 *  integer. */
const isWireItem = (r: unknown): r is MyWorkItem =>
  isRecord(r) &&
  typeof r.number === "number" &&
  Number.isSafeInteger(r.number) &&
  r.number >= 0 &&
  typeof r.title === "string" &&
  typeof r.isPullRequest === "boolean" &&
  r.reviewState === (r.isPullRequest ? "pending" : "none") &&
  typeof r.isDraft === "boolean" &&
  typeof r.repoFullName === "string" &&
  typeof r.repoOwner === "string" &&
  typeof r.repoName === "string" &&
  typeof r.host === "string" &&
  typeof r.url === "string" &&
  typeof r.updatedAt === "string" &&
  r.provider === "github" &&
  (r.authorLogin === undefined ||
    r.authorLogin === null ||
    typeof r.authorLogin === "string");

/** GitHub facts as the overlay may read them, or null to apply as failed. */
function githubFacts(facts: unknown): GithubFacts | null {
  if (
    !isRecord(facts) ||
    facts.provider !== "github" ||
    !Array.isArray(facts.urls) ||
    !facts.urls.every((u: unknown) => typeof u === "string") ||
    !Array.isArray(facts.rows) ||
    typeof facts.incomplete !== "boolean" ||
    typeof facts.limit !== "number" ||
    !Number.isInteger(facts.limit) ||
    facts.limit < 0 ||
    !facts.rows.every(isWireItem)
  ) {
    return null;
  }
  return {
    provider: "github",
    urls: facts.urls as string[],
    incomplete: facts.incomplete,
    rows: facts.rows as MyWorkItem[],
    limit: facts.limit,
  };
}

/** GitLab's per-host facts, or null to apply as failed. A malformed host entry
 *  reads as that host's read having failed. */
function gitlabHosts(facts: unknown): GitlabHostFacts[] | null {
  if (
    !isRecord(facts) ||
    facts.provider !== "gitlab" ||
    !Array.isArray(facts.hosts)
  ) {
    return null;
  }
  return facts.hosts.flatMap((h: unknown) =>
    isRecord(h) && typeof h.host === "string"
      ? [
          {
            host: h.host,
            states: isRecord(h.states)
              ? (h.states as Record<string, MyWorkReviewState>)
              : null,
          },
        ]
      : [],
  );
}

/** Rewrites every pending row's state; every other row is kept as is. */
function resolvePending(
  items: readonly MyWorkItem[],
  stateOf: (url: string) => MyWorkReviewState,
): MyWorkItem[] {
  return items.map((item) =>
    reviewStateOf(item) === "pending"
      ? { ...item, reviewState: stateOf(item.url) }
      : item,
  );
}

/** Whether a row GitHub's review read can still add to `page` could carry
 *  `pick`. It mirrors applyGithubReviews' `stateOf` for a late row, and its
 *  cut filter, so a pick waits on joins only while that read could give one
 *  of them its state. */
export function lateRowsMayMatch(
  page: MyWorkPage,
  pick: MyWorkReviewPick,
): boolean {
  const seed = seedOf(page);
  const cut = new Set(seed.cutUrls);
  const mayMatch: Record<MyWorkReviewPick, boolean> = {
    any: true,
    requested: seed.requestedHiddenUrls.some((url) => !cut.has(url)),
    reviewed: !seed.requestedIncomplete,
  };
  return mayMatch[pick];
}

/** Which picks each provider's review read can give a row still pending on
 *  the page, mirroring the appliers' `stateOf`: GitHub's page rows never read
 *  requested (a hidden url is never a page row, and a row is pending only once
 *  the requested search was complete), and Bitbucket has no read. */
const PENDING_ROW_MAY_MATCH: Record<
  ForgeProvider,
  Record<MyWorkReviewPick, boolean>
> = {
  github: { any: true, requested: false, reviewed: true },
  gitlab: { any: true, requested: true, reviewed: true },
  bitbucket: { any: true, requested: false, reviewed: false },
};

/** Whether a pending row of `provider` could still carry `pick` once its
 *  review read lands. */
export function pendingRowMayMatch(
  provider: ForgeProvider,
  pick: MyWorkReviewPick,
): boolean {
  return PENDING_ROW_MAY_MATCH[provider][pick];
}

/** GitHub's single-pass review page, rebuilt from phase 1 and the reviewed-by
 *  facts (null = that read failed): requested wins over reviewed, a capped
 *  requested search reads unknown, and reviewed-by-only rows join under the
 *  same page cut. */
function applyGithubReviews(page: MyWorkPage, rawFacts: unknown): MyWorkPage {
  const seed = seedOf(page);
  const hidden = new Set(seed.requestedHiddenUrls);
  const facts = rawFacts === null ? null : githubFacts(rawFacts);
  const reviewed = new Set(facts?.urls);
  const stateOf = (url: string): MyWorkReviewState => {
    if (hidden.has(url)) return "requested";
    if (seed.requestedIncomplete) return "unknown";
    if (reviewed.has(url)) return "reviewed";
    if (facts === null || facts.incomplete) return "notRequested";
    return "none";
  };
  if (facts === null) {
    return {
      ...page,
      items: resolvePending(page.items, stateOf),
      truncated: true,
    };
  }
  const onPage = new Set(page.items.map((i) => i.url));
  const cut = new Set(seed.cutUrls);
  const late = facts.rows.filter((r) => !onPage.has(r.url) && !cut.has(r.url));
  const merged = mergeNewestFirst(page.items, late);
  const items = resolvePending(merged.slice(0, facts.limit), stateOf);
  const final = new Set(items.map((i) => i.url));
  const truncated =
    (page.truncated && !seed.requestedHiddenOnlyCause) ||
    seed.requestedHiddenUrls.some((url) => !final.has(url)) ||
    facts.incomplete ||
    merged.length > facts.limit ||
    facts.urls.some((url) => !final.has(url));
  return { ...page, items, truncated };
}

const GITLAB_LISTED_STATES: Partial<Record<MyWorkReviewState, true>> = {
  requested: true,
  reviewed: true,
  unknown: true,
};

/** GitLab's review state per pending row: its OWN host's read when that read
 *  answered and lists it, else the REST reviewer fallback. A failed review
 *  read never marks the page incomplete. */
function applyGitlabReviews(page: MyWorkPage, rawFacts: unknown): MyWorkPage {
  const seed = seedOf(page);
  const hosts = rawFacts === null ? null : gitlabHosts(rawFacts);
  const ownHost = new Map<string, string>();
  for (const entry of seed.pendingHosts) {
    for (const url of entry.urls) {
      if (!ownHost.has(url)) ownHost.set(url, entry.host);
    }
  }
  const clear = new Set(seed.reviewerClearUrls);
  const stateOf = (url: string): MyWorkReviewState => {
    const host = ownHost.get(url);
    const states =
      host === undefined
        ? null
        : (hosts?.find((h) => h.host === host)?.states ?? null);
    if (states !== null && Object.hasOwn(states, url)) {
      const value: unknown = states[url];
      return typeof value === "string" &&
        Object.hasOwn(GITLAB_LISTED_STATES, value)
        ? (value as MyWorkReviewState)
        : "unknown";
    }
    return clear.has(url) ? "none" : "unknown";
  };
  return { ...page, items: resolvePending(page.items, stateOf) };
}

type OverlayApplier = (page: MyWorkPage, facts: unknown) => MyWorkPage;

/** Which providers have a review read to apply; Bitbucket has none. */
const OVERLAY_APPLIERS: Record<ForgeProvider, OverlayApplier | null> = {
  github: applyGithubReviews,
  gitlab: applyGitlabReviews,
  bitbucket: null,
};

/** Which providers' review reads can themselves mark the page incomplete. */
const OVERLAY_MARKS_PAGE: Record<ForgeProvider, boolean> = {
  github: true,
  gitlab: false,
  bitbucket: false,
};

/** The previous load's display held over this load's page: a row still
 *  pending takes the state that load showed for it, and that load's late rows
 *  stay listed unless this page lists or cut them. Rows this page decided keep
 *  its own state. */
function applyHeldReviews(
  page: MyWorkPage,
  shown: MyWorkShownReviews,
): MyWorkPage {
  const seed = seedOf(page);
  const states = new Map(shown.states);
  const onPage = new Set(page.items.map((i) => i.url));
  const cut = new Set(seed.cutUrls);
  const late = shown.lateRows.filter(
    (r) => !onPage.has(r.url) && !cut.has(r.url),
  );
  const merged = mergeNewestFirst(page.items, late);
  const limit = shown.limit ?? merged.length;
  const items = merged.slice(0, limit).map((item) => {
    const held = states.get(item.url);
    return reviewStateOf(item) === "pending" && held !== undefined
      ? { ...item, reviewState: held }
      : item;
  });
  return {
    ...page,
    items,
    truncated: page.truncated || shown.truncated || merged.length > limit,
  };
}

/** One provider leg's page with its review read applied. Only rows reading
 *  "pending" ever change state; a `none` or `pending` overlay, and Bitbucket,
 *  return `page` itself. Facts tagged for another provider, or malformed,
 *  apply as a failed read. */
export function applyMyWorkReviews(
  provider: ForgeProvider,
  page: MyWorkPage,
  overlay: MyWorkOverlay,
): MyWorkPage {
  const apply = OVERLAY_APPLIERS[provider];
  if (apply === null) return page;
  switch (overlay.kind) {
    case "none":
    case "pending":
      return page;
    case "failed":
      return apply(page, null);
    case "landed":
      return apply(page, overlay.facts);
    case "held":
      return applyHeldReviews(page, overlay.shown);
  }
}

/** The page cut an overlay listed late rows under. */
function lateLimitOf(overlay: MyWorkOverlay): number | null {
  switch (overlay.kind) {
    case "landed":
      return githubFacts(overlay.facts)?.limit ?? null;
    case "held":
      return overlay.shown.limit;
    default:
      return null;
  }
}

/** Whether an overlay rests on a review read that answered. */
function answeredBy(overlay: MyWorkOverlay): boolean {
  switch (overlay.kind) {
    case "failed":
    case "landed":
      return true;
    case "held":
      return overlay.shown.answered;
    default:
      return false;
  }
}

/** What `overlay` leaves on screen over `page`, kept for the next load's hold. */
export function shownMyWorkReviews(
  provider: ForgeProvider,
  page: MyWorkPage,
  overlay: MyWorkOverlay,
): MyWorkShownReviews {
  const final = applyMyWorkReviews(provider, page, overlay);
  const onPage = new Set(page.items.map((i) => i.url));
  const lateRows = final.items.filter((i) => !onPage.has(i.url));
  return {
    // The state the screen showed for the row, never its raw wire field.
    states: final.items.map((i) => [i.url, reviewStateOf(i)] as const),
    lateRows,
    truncated: OVERLAY_MARKS_PAGE[provider] && final.truncated,
    limit: lateRows.length > 0 ? lateLimitOf(overlay) : null,
    answered: answeredBy(overlay),
  };
}
