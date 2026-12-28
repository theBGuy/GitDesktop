/**
 * The synchronous half of finding a local clone for an issue or pull request
 * from any repository: which recents could hold it, the URL authority its origin
 * must answer with, and the spoken line for a slow open.
 *
 * Import-free at runtime on purpose (types only, erased):
 * `scripts/local-landing-match.test.mjs` loads it straight from `src/` under
 * Node's type stripping. A runtime import added here fails that test.
 */
import type { ForgeProvider, RemoteLens } from "@/lib/git/types";
import type { RecentRepo } from "@/lib/settings/api";

/** The repository half of a target: all that finding and proving a local clone
 *  of it reads. */
export interface LocalRepoTarget {
  provider: ForgeProvider;
  /** Forge host as the match key spells it ("github.com"); compared
   *  case-insensitively with RecentRepo.host and with the origin's host. */
  host: string;
  /** host[:port] lowercased, the default port dropped (URL.host); null when
   *  unknown, which never proves. */
  authority: string | null;
  repoOwner: string;
  repoName: string;
  /** "owner/name" as the forge spells it; compared with the origin path and
   *  with a PR head's repo. */
  repoFullName: string;
}

/** The part of a target that a remote's address answers. */
export type RemoteIdentity = Pick<
  LocalRepoTarget,
  "provider" | "host" | "authority" | "repoFullName"
>;

/** What a surface knows about one issue or pull request, enough to find, prove
 *  and land a local clone of its repository. */
export interface LocalLandingTarget extends LocalRepoTarget {
  number: number;
  isPullRequest: boolean;
}

/** What a landing is resolved for: an item, or its repository alone. The
 *  literal `false` lets `isPullRequest` narrow to a target with a number. */
export type LocalResolveTarget =
  | LocalLandingTarget
  | (LocalRepoTarget & { number: null; isPullRequest: false });

/** The part of a target the synchronous candidate check reads. */
export type LocalMatchKey = Pick<
  LocalLandingTarget,
  "provider" | "host" | "repoOwner" | "repoName" | "repoFullName"
>;

/** Which remote of a matched checkout names the target's repository: its own
 *  origin, or the `upstream` of a fork clone. A landing applies it as the lens. */
export type LocalMatchSide = RemoteLens;

/** A recent that may hold the target, with the side it was matched on. */
export interface LocalMatch {
  recent: RecentRepo;
  side: LocalMatchSide;
}

/** Grace before a resolving open shows its wait. */
export const PENDING_AFFORDANCE_MS = 300;

/** Every provider id, as an exhaustive Record so widening `ForgeProvider` fails
 *  the build here rather than quietly narrowing `asForgeProvider`. */
const FORGE_PROVIDERS: Record<ForgeProvider, true> = {
  github: true,
  gitlab: true,
  bitbucket: true,
};

/** `RecentRepo.provider` is a stored string, so an id this build doesn't know
 *  fails over to the target's own provider rather than reaching the backend as a
 *  tag it can't deserialize — a rejection the open's deadline would swallow into
 *  a silent main-workspace landing. */
export function asForgeProvider(
  value: string | undefined,
): ForgeProvider | null {
  return value !== undefined && Object.hasOwn(FORGE_PROVIDERS, value)
    ? (value as ForgeProvider)
    : null;
}

/**
 * The host/owner/name test a recent must pass to look like the target's, or
 * null when the key can't supply one. Matches on `RecentRepo.repoName` (the name
 * the origin URL spells), falling back to `name`, the FOLDER basename, on rows
 * the owner probe hasn't touched: a heuristic both ways (a renamed clone never
 * matches; a folder named after another repo of the same owner can). A recent
 * missing `owner` or `host` never matches, nor does a key with an empty field.
 */
function localMatcher(
  key: Pick<LocalMatchKey, "host" | "repoOwner" | "repoName">,
): ((r: RecentRepo) => boolean) | null {
  const host = key.host.toLowerCase();
  const owner = key.repoOwner.toLowerCase();
  const name = key.repoName.toLowerCase();
  if (!host || !owner || !name) return null;
  return (r) =>
    !!r.host &&
    !!r.owner &&
    r.host.toLowerCase() === host &&
    r.owner.toLowerCase() === owner &&
    (r.repoName ?? r.name).toLowerCase() === name;
}

/**
 * EVERY recent repository that looks like the target's, in recents order. The
 * key is not always identity: a GitLab owner is only the segment before the repo
 * name, so two different projects can both answer it and only reading each
 * checkout's origin can say which is the target's.
 */
export function matchLocalRepos(
  key: Pick<LocalMatchKey, "host" | "repoOwner" | "repoName">,
  recents: readonly RecentRepo[],
): RecentRepo[] {
  const matches = localMatcher(key);
  return matches ? recents.filter(matches) : [];
}

/**
 * Whether a matched checkout's STORED classification can support opening the
 * target. Repo detection answers from glab's SAVED hosts while forge listings
 * also reach token-only hosts, so a clone of such a host can classify as GitHub
 * while its items arrive as GitLab. Only KNOWN disagreement drops here (no IPC):
 * an unclassified checkout passes, and the origin proof settles it live.
 */
export function providerAgrees(
  recent: RecentRepo,
  key: Pick<LocalMatchKey, "provider">,
): boolean {
  const stored = asForgeProvider(recent.provider);
  return stored === null || stored === key.provider;
}

/** The fork-clone test: a recent whose probe recorded it as a fork of exactly
 *  the target's repository, on the target's host. The parent is compared whole
 *  with `repoFullName`: a GitLab owner is only the last namespace segment, so
 *  owner/name would match a subgroup project's fork against a top-level one.
 *  Null for a key with an empty field, like {@link localMatcher}. */
function forkMatcher(
  key: Pick<LocalMatchKey, "host" | "repoOwner" | "repoName" | "repoFullName">,
): ((r: RecentRepo) => boolean) | null {
  const host = key.host.toLowerCase();
  const owner = key.repoOwner.toLowerCase();
  const name = key.repoName.toLowerCase();
  const parent = key.repoFullName.toLowerCase();
  if (!host || !owner || !name || !parent) return null;
  return (r) =>
    r.isFork === true &&
    !!r.forkParent &&
    r.forkParent.toLowerCase() === parent &&
    !!r.host &&
    r.host.toLowerCase() === host;
}

/**
 * The checkouts an open may land on: key-matched AND classified compatibly. The
 * open resolves from this list and the display sites read it, so an affordance
 * never advertises a local landing the open refuses over a provider. Every
 * origin-side match comes first, then every fork clone of the target's
 * repository (`side: "upstream"`), each in recents order; a row matching both
 * is listed once, as origin. The proofs are not part of it: they cost git reads
 * per candidate, so they stay an open-time check with the browser as fallback.
 */
export function openableMatches(
  key: LocalMatchKey,
  recents: readonly RecentRepo[],
): LocalMatch[] {
  const origin = matchLocalRepos(key, recents).filter((r) =>
    providerAgrees(r, key),
  );
  const fork = forkMatcher(key);
  const upstream = fork
    ? recents.filter(
        (r) => fork(r) && providerAgrees(r, key) && !origin.includes(r),
      )
    : [];
  return [
    ...origin.map((recent): LocalMatch => ({ recent, side: "origin" })),
    ...upstream.map((recent): LocalMatch => ({ recent, side: "upstream" })),
  ];
}

/** `new URL(url).host.toLowerCase()`, or null when it won't parse. `URL.host`
 *  drops the scheme's default port (`:443` on https) and keeps any other: the
 *  spelling the origin side answers with. */
export function urlAuthority(url: string): string | null {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

/** "Opening <repoName> issue <n>…" / "Opening <repoName> pull request <n>…"
 *  (the ellipsis is the single character U+2026). "pull request" for every
 *  provider, merge requests included, as the rows' type label reads. */
export function openingStatus(
  target: Pick<LocalLandingTarget, "repoName" | "isPullRequest" | "number">,
): string {
  const noun = target.isPullRequest ? "pull request" : "issue";
  return `Opening ${target.repoName} ${noun} ${target.number}…`;
}
