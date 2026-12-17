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

/** Whether an agentic review of this kind reads the pull request's files by absolute
 *  path from the repository the backend names at the top of its prompt. */
export const READS_REPO_BY_PATH: Record<AgentKind, boolean> = {
  claude: false,
  codex: false,
  copilot: false,
  opencode: false,
  antigravity: true,
};

/** Why the composer offers no MCP servers when `mcpSupportedFor` answers false. */
export const MCP_DISABLED_REASON: Partial<Record<AgentKind, string>> = {
  codex:
    "Codex runs MCP in container sessions — switch Isolation to Container above",
  antigravity: "GitDesktop doesn't pass MCP servers to Antigravity yet.",
};

/** Why a container session can't start for an agent `CONTAINER_CAPABLE` refuses,
 *  where an Isolation control sits beside it. */
export const CONTAINER_BLOCKED_REASON =
  "Antigravity runs on this computer only. Set Isolation to Worktree.";

/** The same, where only the stored Settings isolation applies. */
export const CONTAINER_BLOCKED_REASON_IN_SETTINGS =
  'Antigravity runs on this computer only. Turn off "Run agent sessions in an isolated container" in Settings → AI.';
