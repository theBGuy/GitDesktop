// The composer's queries, already answered.
import { QueryClient } from "@tanstack/react-query";
import { repoIdentityQueryOptions } from "@/lib/git/repo-identity-query";
import { lensKey } from "@/lib/repo-lens/queries";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { putSettings } from "../settings-disk";
import { OTHER_REPO, REPO } from "./summaries";

type Settings = typeof DEFAULT_SETTINGS;

const branch = (name: string, isCurrent = false) => ({
  name,
  isCurrent,
  upstream: null,
  lastCommitDate: "2026-03-08T10:00:00Z",
  archived: false,
  upstreamAhead: 0,
  upstreamBehind: 0,
  upstreamGone: false,
  keepLocal: false,
});

const server = (name: string, enabled: boolean) => ({
  id: name,
  name,
  description: "",
  enabled,
  transport: "stdio",
  command: "npx",
  args: [],
  env: [],
  url: "",
  headers: [],
});

export const SERVERS = [
  server("github", true),
  server("browser", true),
  server("database", false),
];

/** Answers that stay fresh, so nothing reaches the backend. The settings are on the disk too,
 *  for a start, which reads them again. */
export function composerClient(
  settings: Partial<Settings> = {},
  provider: "github" | "gitlab" | "bitbucket" | "unasked" | null = "github",
  {
    lens = "origin",
    unborn = false,
    remotes = lens === "upstream" ? ["origin", "upstream"] : ["origin"],
  }: {
    lens?: "origin" | "upstream";
    /** Nothing is committed yet. */
    unborn?: boolean;
    remotes?: string[];
  } = {},
): QueryClient {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const answer = (key: readonly unknown[], data: unknown) =>
    client.setQueryData(key, data, { updatedAt: Date.now() + 1e9 });
  const saved = {
    ...DEFAULT_SETTINGS,
    defaultAgent: "claude",
    mcpServers: SERVERS,
    ...settings,
  };
  answer(settingsKeys.settings, saved);
  putSettings(saved);
  for (const repo of [REPO, OTHER_REPO]) {
    answer(
      ["repo", repo, "branches"],
      [
        branch("feature/drafts"),
        branch("gd/session/a"),
        branch("gd/session/ab12"),
        branch("main", true),
        branch("release"),
      ],
    );
    answer(["repo", repo, "status"], {
      branch: { head: "main", oid: unborn ? null : "c0ffee" },
      entries: [],
    });
    if (provider !== "unasked")
      answer(["repo", repo, "forge-status"], {
        provider,
        installed: true,
        authenticated: provider !== null,
        repo: "shop/shop",
        host: "github.com",
        login: "sam",
        capabilities: {},
        implemented: {},
      });
    answer(["repo", repo, "remotes"], remotes);
    answer(repoIdentityQueryOptions(repo).queryKey, repo);
    answer(lensKey(repo), lens);
  }
  return client;
}
