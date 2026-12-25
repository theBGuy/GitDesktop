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
  if (ghHost === null) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password)
    return null;
  // A parsed https host is already lowercase.
  const viewed = ghHost.toLowerCase();
  const onHost =
    parsed.host === viewed ||
    (viewed !== "github.com" && parsed.hostname === viewed);
  return onHost ? parsed.href : null;
}
