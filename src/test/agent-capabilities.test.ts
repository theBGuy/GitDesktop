import { describe, expect, it } from "vitest";
import {
  CONTAINER_BLOCKED_REASON,
  CONTAINER_BLOCKED_REASON_IN_SETTINGS,
  CONTAINER_CAPABLE,
  FILES_ON_DISK,
  HOST_HOME_CLEANUP,
  MCP_DISABLED_REASON,
  READS_REPO_BY_PATH,
  SELF_MCP_CAPABLE,
} from "@/lib/ai/agent-capabilities";

describe("agent capabilities", () => {
  it("hold each agent's value", () => {
    expect(SELF_MCP_CAPABLE).toEqual({
      claude: true,
      codex: false,
      copilot: true,
      opencode: true,
      antigravity: false,
    });
    expect(CONTAINER_CAPABLE).toEqual({
      claude: true,
      codex: true,
      copilot: true,
      opencode: true,
      antigravity: false,
    });
    expect(HOST_HOME_CLEANUP).toEqual({
      claude: false,
      codex: false,
      copilot: false,
      opencode: false,
      antigravity: true,
    });
    expect(FILES_ON_DISK).toEqual({
      claude: true,
      codex: true,
      copilot: true,
      opencode: true,
      antigravity: false,
    });
    expect(READS_REPO_BY_PATH).toEqual({
      claude: false,
      codex: false,
      copilot: false,
      opencode: false,
      antigravity: true,
    });
  });

  it("state the reasons verbatim", () => {
    expect(MCP_DISABLED_REASON).toEqual({
      codex:
        "Codex runs MCP in container sessions — switch Isolation to Container above",
      antigravity: "GitDesktop doesn't pass MCP servers to Antigravity yet.",
    });
    expect(CONTAINER_BLOCKED_REASON).toBe(
      "Antigravity runs on this computer only. Set Isolation to Worktree.",
    );
    expect(CONTAINER_BLOCKED_REASON_IN_SETTINGS).toBe(
      'Antigravity runs on this computer only. Turn off "Run agent sessions in an isolated container" in Settings → AI.',
    );
  });
});
