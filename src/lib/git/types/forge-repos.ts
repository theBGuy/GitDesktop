import type {
  ForgeCapabilities,
  ForgeImplemented,
  ForgeProvider,
} from "./forge";

export interface GhRepo {
  nameWithOwner: string;
  owner: string;
  name: string;
  private: boolean;
  archived: boolean;
  fork: boolean;
  cloneUrl: string;
  sshUrl: string;
  description: string | null;
  pushedAt: string | null;
}

export interface GhRepoList {
  /** The signed-in user's login, so the UI can list their repos first. */
  viewer: string;
  repos: GhRepo[];
}

/** Provider-neutral repository row for the clone browser (GitHub via gh, GitLab
 *  via glab). Mirrors {@link GhRepo} but with a provider-agnostic `fullName`. */
export interface ForgeRepo {
  /** "owner/name" (GitHub) or "group/subgroup/name" (GitLab). */
  fullName: string;
  owner: string;
  name: string;
  private: boolean;
  archived: boolean;
  fork: boolean;
  cloneUrl: string;
  sshUrl: string;
  description: string | null;
  pushedAt: string | null;
}

export interface ForgeRepoList {
  /** The signed-in user's login. Kept on the wire; no frontend consumer today. */
  viewer: string;
  /** The `owner` namespaces that count as the viewer's own — a set because "yours" is
   *  provider-shaped: a login on GitHub and GitLab, any workspace you belong to on
   *  Bitbucket. Drives the own-repo Fork gate and the yours-first grouping; empty
   *  means unresolved, so both fail open. */
  ownedNamespaces: string[];
  repos: ForgeRepo[];
}

/** A repository row from the Explore search/browse surface — richer than
 *  {@link ForgeRepo} (stars/language/updatedAt) so results you don't own can rank and
 *  describe. Rust `Option<T>` serializes to `null`. */
export interface ForgeSearchRepo {
  fullName: string;
  owner: string;
  name: string;
  private: boolean;
  archived: boolean;
  fork: boolean;
  cloneUrl: string;
  sshUrl: string;
  description: string | null;
  updatedAt: string | null;
  stars: number | null;
  language: string | null;
  webUrl: string | null;
  defaultBranch: string | null;
}

/** One page of Explore search results. `hasMore` drives the load-more button;
 *  `total` is the provider's reported match count (GitHub caps search at 1000
 *  reachable results, so `total` may exceed what paging can reach; null when the
 *  provider gives no count). */
export interface ForgeSearchList {
  repos: ForgeSearchRepo[];
  hasMore: boolean;
  total: number | null;
}

/** The result of forking a repo by name. Fork is async server-side, so
 *  `ready: false` means the fork was created but its git objects may not be
 *  clonable yet. */
export interface ForgeForkResult {
  fullName: string;
  cloneUrl: string;
  webUrl: string | null;
  ready: boolean;
}

/** What a provider supports *and* what GitDesktop has built for it, bundled for
 *  the Explore surface so it can gate Fork/Star/README in one fetch. */
export interface ForgeProviderFeatures {
  capabilities: ForgeCapabilities;
  implemented: ForgeImplemented;
}

/** The signed-in user's review relation to one My work item, as its forge
 *  reported it. "notRequested" means it is not waiting on you but the forge
 *  could not say whether you reviewed it; "unknown" means the forge could not
 *  say at all. Never read either as "none". "pending" means the answer rides
 *  the separate reviews read (`forge_my_work_reviews`), which has not been
 *  applied yet. */
export type MyWorkReviewState =
  | "none"
  | "requested"
  | "reviewed"
  | "notRequested"
  | "unknown"
  | "pending";

/** One row of the cross-repo work inbox: the wire shape of `forge_my_work`.
 *  Items come from the provider, not a local repo, so each carries its own
 *  `host` + `repoFullName` — the only identity a row has to navigate by. */
export interface MyWorkItem {
  number: number;
  title: string;
  isPullRequest: boolean;
  /** False for issues. */
  isDraft: boolean;
  repoFullName: string;
  repoOwner: string;
  repoName: string;
  host: string;
  url: string;
  updatedAt: string;
  authorLogin?: string | null;
  /** Which forge the row came from. The rows of several providers merge into one
   *  list, so the item carries its own provider rather than inheriting the
   *  screen's — it drives the row glyph and the per-row open/link copy. */
  provider: ForgeProvider;
  /** "none" for an issue, and for a pull request you don't review, your own
   *  usually included: your own reads "notRequested" when GitHub's reviewed-by
   *  search failed or was capped, and "unknown" when its review-requested
   *  search was capped. */
  reviewState: MyWorkReviewState;
}

/** One page of the work inbox. `truncated` is true when a search leg hit its
 *  own server-side cap, the merged union overshot the page, or a provider lost
 *  part of its results (a host, a repo) — so it can be true on a page that
 *  arrives short; it means "items may be missing", not "the page is full". */
export interface MyWorkPage {
  items: MyWorkItem[];
  truncated: boolean;
  /** What the review overlay needs that no row carries. Optional and
   *  untrusted: an absent seed, or one that isn't an object, reads as the
   *  all-empty seed; otherwise each absent or malformed field reads as that
   *  field's empty value, and its readable siblings still apply. */
  reviewSeed?: MyWorkReviewSeed | null;
}

/** Page-level facts the review overlay reads. GitHub fills the first four,
 *  GitLab the last two; every list is sorted and deduped. */
export interface MyWorkReviewSeed {
  /** GitHub's review-requested search capped or held a URL-less hit. */
  requestedIncomplete: boolean;
  /** Review-requested URLs with no row on this page. */
  requestedHiddenUrls: string[];
  /** `truncated` is true ONLY because of `requestedHiddenUrls`. */
  requestedHiddenOnlyCause: boolean;
  /** URLs of required-search rows the page cut dropped. */
  cutUrls: string[];
  /** GitLab pending merge requests whose REST reviewer list is readable and
   *  names someone else only (or no one). */
  reviewerClearUrls: string[];
  /** Per GitLab host, in host order, the pending rows that host produced. */
  pendingHosts: { host: string; urls: string[] }[];
}

/** The optional review read's answer (`forge_my_work_reviews`), tagged by
 *  provider. A GitLab host whose read failed carries `states: null`. */
export type MyWorkReviews =
  | {
      provider: "github";
      urls: string[];
      incomplete: boolean;
      rows: MyWorkItem[];
      limit: number;
    }
  | {
      provider: "gitlab";
      hosts: {
        host: string;
        states: Record<string, MyWorkReviewState> | null;
      }[];
    };

/** Which forges the work inbox can fetch from right now — one flag per provider,
 *  so a provider the user isn't signed in to is never asked and never contributes
 *  a failure the other providers' rows would have to share a screen with. */
export interface MyWorkSources {
  github: boolean;
  gitlab: boolean;
  bitbucket: boolean;
}
