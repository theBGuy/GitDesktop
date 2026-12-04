/**
 * Where a Projects board card's issue or pull request opens, and what its menu
 * rows say. Pure: no React, no store, no IPC, so the labels and the open read
 * one classification. The click can still differ from the label: a card the
 * menu sends to a clone opens on GitHub when that checkout can't be confirmed
 * at the click, and a card the menu sends to GitHub because of a fork clone's
 * `upstream` remote checks that remote again at the click and can open in the
 * app.
 */
import type {
  BoardItem,
  BoardItemContent,
  RemoteLens,
  RepoOrigin,
} from "@/lib/git/types";
import {
  type LocalLandingTarget,
  type LocalMatch,
  openableMatches,
  urlAuthority,
} from "@/lib/local-landing/match";
import {
  CANNOT_LAND_REASON,
  type CannotLand,
  isCannotLand,
  openKind,
} from "@/lib/local-landing/open-kind";
import type { RecentRepo } from "@/lib/settings/api";

/** A card the app can open: an issue or a pull request. */
export type OpenableContent = Extract<
  BoardItemContent,
  { kind: "issue" | "pullRequest" }
>;

/** What the board knows about the open repository when a card is classified. */
export interface CardOpenContext {
  /** The open repository's slug under the ACTIVE lens; null until its remote URL read answers. */
  repoSlug: string | null;
  /** The other fork side; null where the lens does not apply. `slug` null until its read answers. */
  otherSide: { lens: RemoteLens; slug: string | null } | null;
  /** The open repository's forge host (`forge_status.host`). */
  forgeHost: string;
  recents: readonly RecentRepo[];
  /** A fork clone's `upstream` identity by path; undefined until its read answers. */
  upstreamOf: (path: string) => RepoOrigin | undefined;
  /** The open repository's origin web authority (host[:port]); null until its read answers. */
  forgeAuthority: string | null;
}

type CardDestination =
  | { kind: "here" }
  | { kind: "lens"; lens: RemoteLens }
  | { kind: "clone"; target: LocalLandingTarget; candidates: LocalMatch[] }
  | { kind: "browser"; reason?: CannotLand };

/** The one spelling of each fork side, shared by the menu row and the spoken
 *  arrival so the two cannot drift; the switcher's own words. */
const SIDE_WORD: Record<RemoteLens, string> = {
  upstream: "Upstream",
  origin: "Fork",
};

const OPEN_ON_WEB = "Open on GitHub";

const WEB_PATH: Record<OpenableContent["kind"], string> = {
  issue: "issues",
  pullRequest: "pull",
};

/** THE same-repository rule: two "owner/name" slugs, compared case-insensitively. */
export function sameRepoSlug(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * The resolver's target for a card, or null when it can't be proven: a slug
 * that isn't exactly `owner/name`, or a forge host that won't parse. `host`
 * drops any port (the spelling the origin read and recents store) while
 * `authority` keeps it. A port-less forge host takes the open repository's
 * origin web authority (`forgeAuthority`) when that names the same host, since
 * the forge host can omit the port the instance's web UI lives on; a forge host
 * that spells its own port keeps it.
 */
export function cardLandingTarget(
  content: OpenableContent,
  forgeHost: string,
  forgeAuthority: string | null = null,
): LocalLandingTarget | null {
  const parts = content.repoNameWithOwner.split("/");
  if (parts.length !== 2 || parts[0] === "" || parts[1] === "") return null;
  const url = `https://${forgeHost}`;
  const forgeOwn = urlAuthority(url);
  if (forgeOwn === null) return null;
  const host = new URL(url).hostname.toLowerCase();
  const ported =
    forgeAuthority && forgeOwn === host
      ? urlAuthority(`https://${forgeAuthority}`)
      : null;
  const authority =
    ported !== null && new URL(`https://${ported}`).hostname === host
      ? ported
      : forgeOwn;
  return {
    // The board reads projects only on GitHub.
    provider: "github",
    host,
    authority,
    repoOwner: parts[0],
    repoName: parts[1],
    repoFullName: content.repoNameWithOwner,
    number: content.number,
    isPullRequest: content.kind === "pullRequest",
  };
}

/**
 * Where a card opens; the first match wins. An unresolved active slug takes the
 * browser: until it answers, "another repository" can't be told from this one,
 * and an in-app open on an unconfirmed match would paint the wrong repository's
 * detail view under this number.
 */
export function cardDestination(
  content: OpenableContent,
  ctx: CardOpenContext,
): CardDestination {
  if (ctx.repoSlug === null) return { kind: "browser" };
  if (sameRepoSlug(content.repoNameWithOwner, ctx.repoSlug))
    return { kind: "here" };
  const other = ctx.otherSide;
  if (
    other !== null &&
    other.slug !== null &&
    sameRepoSlug(content.repoNameWithOwner, other.slug)
  )
    return { kind: "lens", lens: other.lens };
  const target = cardLandingTarget(content, ctx.forgeHost, ctx.forgeAuthority);
  if (target === null) return { kind: "browser" };
  const candidates = openableMatches(target, ctx.recents);
  // The board offers no clone: a card with no match takes the browser.
  const kind = openKind(target, candidates, ctx.upstreamOf);
  if (kind === "local") return { kind: "clone", target, candidates };
  if (isCannotLand(kind)) return { kind: "browser", reason: kind };
  return { kind: "browser" };
}

/** `https://<authority>/${repoNameWithOwner}/${"issues" | "pull"}/${number}`, on
 *  the same authority the landing target resolves (the origin's port kept on a
 *  port-less forge host), or the forge host as spelled when no target parses. */
export function cardWebUrl(
  content: OpenableContent,
  forgeHost: string,
  forgeAuthority: string | null = null,
): string {
  const authority =
    cardLandingTarget(content, forgeHost, forgeAuthority)?.authority ??
    forgeHost;
  return `https://${authority}/${content.repoNameWithOwner}/${WEB_PATH[content.kind]}/${content.number}`;
}

/** The primary row's words for a destination. A clone row names the card's own
 *  repository, never the clone's folder. */
function primaryLabel(destination: CardDestination): string {
  switch (destination.kind) {
    case "here":
      return "Open";
    case "lens":
      return `Open in ${SIDE_WORD[destination.lens]}`;
    case "clone":
      return `Open in ${destination.target.repoName}`;
    case "browser":
      // A reason rides the label: the house form for a menu row.
      return destination.reason === undefined
        ? OPEN_ON_WEB
        : `${OPEN_ON_WEB} (${CANNOT_LAND_REASON[destination.reason]})`;
  }
}

/** The card menu's Open rows, or null where the menu carries none: a draft
 *  opens its notes from the card itself, and a redacted item has no
 *  destination. `secondary` is null when `primary` already opens the web. */
export function openRowLabels(
  item: BoardItem | undefined,
  ctx: CardOpenContext,
): { primary: string; secondary: string | null } | null {
  const content = item?.content;
  if (
    content === undefined ||
    (content.kind !== "issue" && content.kind !== "pullRequest")
  )
    return null;
  const destination = cardDestination(content, ctx);
  return {
    primary: primaryLabel(destination),
    secondary: destination.kind === "browser" ? null : OPEN_ON_WEB,
  };
}

/** "Opened in <repoName>" */
export function openedInStatus(repoName: string): string {
  return `Opened in ${repoName}`;
}

/** "Opened in Upstream" / "Opened in Fork": the side word the menu row uses. */
export function openedInSideStatus(lens: RemoteLens): string {
  return `Opened in ${SIDE_WORD[lens]}`;
}
