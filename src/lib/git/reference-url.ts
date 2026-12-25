import type { ForgeStatus } from "./types";

function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

const credentialFree = (url: URL) => !url.username && !url.password;

/** Whether `url` is on `viewedHost`. A viewed host that names a port must match it.
 *  One that names none accepts any port, except on `cloudHost`, which serves only
 *  the default. */
function isOnHost(url: URL, viewedHost: string, cloudHost: string): boolean {
  // A parsed http(s) host is already lowercase.
  const viewed = viewedHost.toLowerCase();
  return (
    url.host === viewed || (viewed !== cloudHost && url.hostname === viewed)
  );
}

/**
 * The href a timeline reference may open in the browser, or null. The url is forge
 * data, so it opens only as credential-free https on the GitHub host being viewed
 * (`ghHost`, null off GitHub or while the host is unknown). A `ghHost` that names a
 * port must match it. The forge status drops a custom port, so a port-less Enterprise
 * host can't vouch for the url's port and any is accepted; github.com serves only on
 * the default one.
 */
export function githubReferenceUrl(
  url: string,
  ghHost: string | null,
): string | null {
  const parsed = parseUrl(url);
  if (ghHost === null || !parsed) return null;
  if (parsed.protocol !== "https:" || !credentialFree(parsed)) return null;
  return isOnHost(parsed, ghHost, "github.com") ? parsed.href : null;
}

/** {@link githubReferenceUrl}'s rule for GitLab. A self-managed server may serve
 *  plain http, so its links may be http too. Its forge host comes from the git
 *  remote, which can differ from the web host, so a link on `viewedUrl`'s origin
 *  passes as well. */
function gitlabReferenceUrl(
  url: string,
  host: string | null,
  viewedUrl: string | undefined,
): string | null {
  const parsed = parseUrl(url);
  if (!parsed || !credentialFree(parsed)) return null;
  // Checked ahead of the origin: an opaque origin reads "null", and a `blob:` url
  // carries its inner url's origin, so either could match `viewedUrl`'s.
  const schemeOk =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && parsed.hostname !== "gitlab.com");
  if (!schemeOk) return null;
  const vouched =
    (host && isOnHost(parsed, host, "gitlab.com")) ||
    (viewedUrl && parseUrl(viewedUrl)?.origin === parsed.origin);
  return vouched ? parsed.href : null;
}

/**
 * The href an item of another repository may open in the browser, or null: by
 * {@link githubReferenceUrl} on GitHub, by {@link gitlabReferenceUrl} on GitLab.
 * `viewedUrl` is the web address of the item on screen, answered by the same server;
 * GitHub ignores it, since its forge host already is the web host.
 */
export function forgeReferenceUrl(
  url: string,
  forge: Pick<ForgeStatus, "provider" | "host"> | undefined,
  viewedUrl?: string,
): string | null {
  switch (forge?.provider) {
    case "github":
      return githubReferenceUrl(url, forge.host || "github.com");
    case "gitlab":
      return gitlabReferenceUrl(url, forge.host, viewedUrl);
    default:
      return null;
  }
}
