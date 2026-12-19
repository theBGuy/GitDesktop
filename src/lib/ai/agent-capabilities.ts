import type { AgentKind } from "./agent";

/** Whether an agentic review of this kind may be handed GitDesktop's own MCP tools. */
export const SELF_MCP_CAPABLE: Record<AgentKind, boolean> = {
  claude: true,
  codex: false,
  copilot: true,
  opencode: true,
  antigravity: false,
};

/** Whether a session of this kind can run under container isolation. */
export const CONTAINER_CAPABLE: Record<AgentKind, boolean> = {
  claude: true,
  codex: true,
  copilot: true,
  opencode: true,
  antigravity: false,
};

/** Whether a session of this kind keeps a per-session folder on the host that its
 *  discard must remove (`cleanupHostAgentHome`). */
export const HOST_HOME_CLEANUP: Record<AgentKind, boolean> = {
  claude: false,
  codex: false,
  copilot: false,
  opencode: false,
  antigravity: true,
};

/** Whether an agentic review of this kind runs with the pull request's files in its
 *  working directory. */
export const FILES_ON_DISK: Record<AgentKind, boolean> = {
  claude: true,
  codex: true,
  copilot: true,
  opencode: true,
  antigravity: false,
};

/** Whether a run of this kind reads repository files by absolute path from the
 *  repository the backend names in its prompt, rather than from its working
 *  directory: an agentic review, and a read-only session turn (Plan, Research),
 *  which gets the same repository preamble. */
export const READS_REPO_BY_PATH: Record<AgentKind, boolean> = {
  claude: false,
  codex: false,
  copilot: false,
  opencode: false,
  antigravity: true,
};

/** Whether a review of this kind reads the repository whatever the user's
 *  repository-access setting says, since its CLI has no diff-only mode. Gates review
 *  preparation and the head requirement only, never the prompt or the AI-ignore
 *  filter. */
export const ALWAYS_READS_REPO: Record<AgentKind, boolean> = {
  claude: false,
  codex: true,
  copilot: false,
  opencode: false,
  antigravity: false,
};

/** Whether the CLI refuses a run whose version probe failed, so a found CLI with
 *  no readable version cannot run at all. Mirrors the backend's version gates. */
export const VERSION_GATED: Record<AgentKind, boolean> = {
  claude: false,
  codex: false,
  copilot: false,
  opencode: true,
  antigravity: true,
};

/** Whether a Research run of this kind can open a web page by URL. Antigravity's
 *  read-only settings deny its URL-reading tools, so it can only search. */
export const WEB_PAGE_READS: Record<AgentKind, boolean> = {
  claude: true,
  codex: true,
  copilot: true,
  opencode: true,
  antigravity: false,
};

/** Why the composer offers no MCP servers when `mcpSupportedFor` answers false. */
export const MCP_DISABLED_REASON: Partial<Record<AgentKind, string>> = {
  codex:
    "Codex runs MCP in container sessions — switch Isolation to Container above",
  antigravity: "GitDesktop doesn't pass MCP servers to Antigravity yet.",
};

/** Why a container session can't start for an agent `CONTAINER_CAPABLE` refuses,
 *  where an Isolation control sits beside it. Read with `CONTAINER_BLOCKED_FALLBACK`
 *  so a blocked agent without an entry still gets a reason. */
export const CONTAINER_BLOCKED_REASON: Partial<Record<AgentKind, string>> = {
  antigravity:
    "Antigravity runs on this computer only. Set Isolation to Worktree.",
};

/** The same, where only the stored Settings isolation applies. Read with
 *  `CONTAINER_BLOCKED_FALLBACK_IN_SETTINGS`. */
export const CONTAINER_BLOCKED_REASON_IN_SETTINGS: Partial<
  Record<AgentKind, string>
> = {
  antigravity:
    'Antigravity runs on this computer only. Turn off "Run agent sessions in an isolated container" in Settings → AI.',
};

/** The reason for a blocked agent `CONTAINER_BLOCKED_REASON` has no entry for. */
export const CONTAINER_BLOCKED_FALLBACK =
  "This agent runs on this computer only. Set Isolation to Worktree.";

/** The reason for a blocked agent `CONTAINER_BLOCKED_REASON_IN_SETTINGS` has no
 *  entry for. */
export const CONTAINER_BLOCKED_FALLBACK_IN_SETTINGS =
  'This agent runs on this computer only. Turn off "Run agent sessions in an isolated container" in Settings → AI.';
