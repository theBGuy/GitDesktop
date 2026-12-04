import type {
  ForgeProvider,
  MyWorkItem,
  MyWorkPage,
  MyWorkReviewState,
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
 *  carrying anything but the five states reads as "unknown", never "none". */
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
