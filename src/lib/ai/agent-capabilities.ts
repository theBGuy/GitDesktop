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

/** Whether a session of this kind says what its turns cost. Mirrors the drivers. */
export const REPORTS_COST: Record<AgentKind, boolean> = {
  claude: true,
  codex: false,
  copilot: false,
  opencode: true,
  antigravity: false,
};

/** Whether an agentic review of this kind runs with the pull request's files in its
 *  working directory. */
export const FILES_ON_DISK: Record<AgentKind, boolean> = {
  claude: true,
  codex: true,
  copilot: false,
  opencode: true,
  antigravity: false,
};

/** Whether a run of this kind reads repository files by absolute path from the
 *  repository the backend names in its prompt, rather than from its working
 *  directory. */
export const READS_REPO_BY_PATH: Record<AgentKind, boolean> = {
  claude: false,
  codex: false,
  copilot: true,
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

/** Whether a review of this kind runs without the project's `.codex` in its working
 *  directory, since the CLI has no option that leaves a project's settings out.
 *  `git_review_worktree` takes it as `withoutCodex`. */
export const REVIEWS_WITHOUT_PROJECT_CODEX: Record<AgentKind, boolean> = {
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
