import { describe, expect, it } from "vitest";
import { forgeReferenceUrl, githubReferenceUrl } from "@/lib/git/reference-url";
import type { ForgeProvider } from "@/lib/git/types";

const PATH = "/o/r/issues/1";

/** `[case, url without its path, viewed host, opens]`. */
type Row = [string, string, string, boolean];

const GITHUB: Row[] = [
  ["https on the host", "https://github.com", "github.com", true],
  ["http", "http://github.com", "github.com", false],
  ["another scheme", "ftp://github.com", "github.com", false],
  ["a user name", "https://me@github.com", "github.com", false],
  ["a password", "https://:pw@github.com", "github.com", false],
  ["another host", "https://example.com", "github.com", false],
  ["a look-alike host", "https://evilgithub.com", "github.com", false],
  ["another letter case", "https://GitHub.com", "GITHUB.com", true],
  ["the default port", "https://github.com:443", "github.com", true],
  ["a custom port", "https://github.com:8443", "github.com", false],
  ["Enterprise", "https://ghe.test", "ghe.test", true],
  ["Enterprise, an unnamed port", "https://ghe.test:8443", "ghe.test", true],
  ["Enterprise, its port", "https://ghe.test:8443", "ghe.test:8443", true],
  ["Enterprise, other port", "https://ghe.test:9000", "ghe.test:8443", false],
  ["Enterprise over http", "http://ghe.test", "ghe.test", false],
];

const GITLAB: Row[] = [
  ["https on the host", "https://gitlab.com", "gitlab.com", true],
  ["gitlab.com over http", "http://gitlab.com", "gitlab.com", false],
  ["gitlab.com, http on 443", "http://gitlab.com:443", "gitlab.com:443", false],
  [
    "gitlab.com, the default port",
    "https://gitlab.com:443",
    "gitlab.com",
    true,
  ],
  ["gitlab.com, a custom port", "https://gitlab.com:8443", "gitlab.com", false],
  ["another letter case", "https://GitLab.com", "GITLAB.com", true],
  ["another host", "https://github.com", "gitlab.com", false],
  ["self-managed", "https://gl.test", "gl.test", true],
  ["self-managed over http", "http://gl.test", "gl.test", true],
  ["self-managed, an unnamed port", "http://gl.test:8080", "gl.test", true],
  ["self-managed, its port", "http://gl.test:8080", "gl.test:8080", true],
  ["self-managed, other port", "http://gl.test:9000", "gl.test:8080", false],
  ["self-managed, another host", "http://example.com", "gl.test", false],
  ["self-managed, a user name", "http://me@gl.test", "gl.test", false],
  ["self-managed, another scheme", "ftp://gl.test", "gl.test", false],
];

const href = (origin: string) => new URL(origin + PATH).href;

describe("githubReferenceUrl", () => {
  it.each(GITHUB)("%s", (_, origin, host, opens) => {
    expect(githubReferenceUrl(origin + PATH, host)).toBe(
      opens ? href(origin) : null,
    );
  });

  it.each(["", "not a url", "javascript:alert(1)"])("refuses %j", (url) => {
    expect(githubReferenceUrl(url, "github.com")).toBeNull();
  });

  it("refuses everything while the host is unknown", () => {
    expect(githubReferenceUrl(`https://github.com${PATH}`, null)).toBeNull();
  });
});

describe("forgeReferenceUrl", () => {
  it.each(GITHUB)("GitHub: %s", (_, origin, host, opens) => {
    expect(forgeReferenceUrl(origin + PATH, { provider: "github", host })).toBe(
      opens ? href(origin) : null,
    );
  });

  it.each(GITLAB)("GitLab: %s", (_, origin, host, opens) => {
    expect(forgeReferenceUrl(origin + PATH, { provider: "gitlab", host })).toBe(
      opens ? href(origin) : null,
    );
  });

  it.each([null, ""])("GitHub with host %j reads as github.com", (host) => {
    const forge = { provider: "github" as const, host };
    const url = `https://github.com${PATH}`;
    expect(forgeReferenceUrl(url, forge)).toBe(url);
    expect(forgeReferenceUrl(`https://ghe.test${PATH}`, forge)).toBeNull();
  });

  it.each<[ForgeProvider | null, string | null, string]>([
    ["gitlab", null, "gitlab.com"],
    ["gitlab", "", "gitlab.com"],
    ["bitbucket", "bitbucket.org", "bitbucket.org"],
    [null, "github.com", "github.com"],
  ])("refuses provider %j with host %j", (provider, host, on) => {
    expect(forgeReferenceUrl(`https://${on}${PATH}`, { provider, host })).toBe(
      null,
    );
  });

  // The forge host is the git remote's; the server's web pages are elsewhere.
  it.each<[string, string, string, boolean]>([
    ["https", "https://web.test", "https://web.test", true],
    ["http", "http://web.test", "http://web.test", true],
    ["a custom port", "https://web.test:8443", "https://web.test:8443", true],
    ["another port", "https://web.test:9000", "https://web.test:8443", false],
    ["another scheme", "http://web.test", "https://web.test", false],
    ["a third host", "https://third.test", "https://web.test", false],
    ["a user name", "https://me@web.test", "https://web.test", false],
    ["a password", "https://:pw@web.test", "https://web.test", false],
    ["two opaque origins", "ftp-x://web.test", "ftp-x://web.test", false],
    ["a blob: url", "blob:https://web.test", "https://web.test", false],
    ["gitlab.com over http", "http://gitlab.com", "http://gitlab.com", false],
    ["an unparseable viewed url", "https://web.test", "web.test", false],
    ["an empty viewed url", "https://web.test", "", false],
    ["the forge host itself", "https://git.test", "https://web.test", true],
  ])("GitLab beside a viewed url: %s", (_, origin, viewed, opens) => {
    const forge = { provider: "gitlab" as const, host: "git.test" };
    const viewedUrl = viewed.includes("://") ? viewed + PATH : viewed;
    expect(forgeReferenceUrl(origin + PATH, forge, viewedUrl)).toBe(
      opens ? href(origin) : null,
    );
  });

  it("GitLab with no host opens a link on the viewed url's origin", () => {
    const url = `https://web.test${PATH}`;
    const forge = { provider: "gitlab" as const, host: null };
    expect(forgeReferenceUrl(url, forge, url)).toBe(url);
  });

  it("GitHub ignores the viewed url", () => {
    const url = `https://web.test${PATH}`;
    const forge = { provider: "github" as const, host: "git.test" };
    expect(forgeReferenceUrl(url, forge, url)).toBeNull();
  });

  it("refuses everything before the forge status answers", () => {
    expect(
      forgeReferenceUrl(`https://github.com${PATH}`, undefined),
    ).toBeNull();
  });
});
