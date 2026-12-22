import { describe, expect, it } from "vitest";
import type { AgentKind } from "@/lib/ai/agent";
import {
  ALWAYS_READS_REPO,
  CONTAINER_BLOCKED_FALLBACK,
  CONTAINER_BLOCKED_FALLBACK_IN_SETTINGS,
  CONTAINER_BLOCKED_REASON,
  CONTAINER_BLOCKED_REASON_IN_SETTINGS,
  CONTAINER_CAPABLE,
  FILES_ON_DISK,
  HOST_HOME_CLEANUP,
  MCP_DISABLED_REASON,
  READS_REPO_BY_PATH,
  SELF_MCP_CAPABLE,
  VERSION_GATED,
  WEB_PAGE_READS,
} from "@/lib/ai/agent-capabilities";

/** Every kind `CONTAINER_CAPABLE` refuses that lacks one of its two sentences. */
function blockedWithoutReason(
  reasons: Partial<Record<AgentKind, string>>,
  inSettings: Partial<Record<AgentKind, string>>,
): AgentKind[] {
  return (Object.keys(CONTAINER_CAPABLE) as AgentKind[]).filter(
    (k) =>
      !CONTAINER_CAPABLE[k] && !(reasons[k]?.trim() && inSettings[k]?.trim()),
  );
}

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
    expect(ALWAYS_READS_REPO).toEqual({
      claude: false,
      codex: true,
      copilot: false,
      opencode: false,
      antigravity: false,
    });
    expect(VERSION_GATED).toEqual({
      claude: false,
      codex: false,
      copilot: false,
      opencode: true,
      antigravity: true,
    });
    expect(WEB_PAGE_READS).toEqual({
      claude: true,
      codex: true,
      copilot: true,
      opencode: true,
      antigravity: false,
    });
  });

  it("state the reasons verbatim", () => {
    expect(MCP_DISABLED_REASON).toEqual({
      codex:
        "Codex runs MCP in container sessions — switch Isolation to Container above",
      antigravity: "GitDesktop doesn't pass MCP servers to Antigravity yet.",
    });
    expect(CONTAINER_BLOCKED_REASON).toEqual({
      antigravity:
        "Antigravity runs on this computer only. Set Isolation to Worktree.",
    });
    expect(CONTAINER_BLOCKED_REASON_IN_SETTINGS).toEqual({
      antigravity:
        'Antigravity runs on this computer only. Turn off "Run agent sessions in an isolated container" in Settings → AI.',
    });
    expect(CONTAINER_BLOCKED_FALLBACK).toBe(
      "This agent runs on this computer only. Set Isolation to Worktree.",
    );
    expect(CONTAINER_BLOCKED_FALLBACK_IN_SETTINGS).toBe(
      'This agent runs on this computer only. Turn off "Run agent sessions in an isolated container" in Settings → AI.',
    );
  });

  it("give every agent that can't run in a container both sentences", () => {
    expect(
      blockedWithoutReason(
        CONTAINER_BLOCKED_REASON,
        CONTAINER_BLOCKED_REASON_IN_SETTINGS,
      ),
    ).toEqual([]);
    // Control: a table missing the entry is reported.
    const { antigravity: _, ...withoutAntigravity } = CONTAINER_BLOCKED_REASON;
    expect(
      blockedWithoutReason(
        withoutAntigravity,
        CONTAINER_BLOCKED_REASON_IN_SETTINGS,
      ),
    ).toEqual(["antigravity"]);
  });
});
