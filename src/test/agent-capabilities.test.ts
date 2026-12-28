import { describe, expect, it } from "vitest";
import {
  ALWAYS_READS_REPO,
  CONTAINER_CAPABLE,
  FILES_ON_DISK,
  READS_REPO_BY_PATH,
  REVIEWS_WITHOUT_PROJECT_CODEX,
  SELF_MCP_CAPABLE,
  VERSION_GATED,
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
    expect(FILES_ON_DISK).toEqual({
      claude: true,
      codex: true,
      copilot: false,
      opencode: true,
      antigravity: false,
    });
    expect(READS_REPO_BY_PATH).toEqual({
      claude: false,
      codex: false,
      copilot: true,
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
    expect(REVIEWS_WITHOUT_PROJECT_CODEX).toEqual({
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
  });
});
