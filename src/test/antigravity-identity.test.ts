import { describe, expect, it } from "vitest";
import {
  defaultAgentKind,
  isAgentKind,
  kindProvider,
  providerKind,
} from "@/lib/ai/agent";
import { LOGIN_COMMAND } from "@/lib/ai/cli-client";
import { resolveBudgetProfile, scaledProfile } from "@/lib/ai/context-budget";
import {
  defaultModelForProvider,
  isCliProvider,
  MODEL_SUGGESTIONS,
  PROVIDER_LABELS,
} from "@/lib/ai/providers";
import type { AiSettings } from "@/lib/ai/types";
import { DEFAULT_SETTINGS } from "@/lib/settings/api";

describe("the Antigravity agent and provider ids", () => {
  it("is an agent kind paired with its CLI provider both ways", () => {
    expect(isAgentKind("antigravity")).toBe(true);
    expect(providerKind("antigravity-cli")).toBe("antigravity");
    expect(kindProvider("antigravity")).toBe("antigravity-cli");
    expect(isCliProvider("antigravity-cli")).toBe(true);
  });

  it("is labeled for the provider lists", () => {
    expect(PROVIDER_LABELS["antigravity-cli"]).toBe("Google Antigravity (CLI)");
  });

  it("leaves the model blank and suggests the CLI's slugs in order", () => {
    expect(defaultModelForProvider("antigravity-cli")).toBe("");
    expect(MODEL_SUGGESTIONS["antigravity-cli"]).toEqual([
      "gemini-4-hydrogen-high",
      "gemini-4-hydrogen-xhigh",
      "gemini-4-hydrogen-medium",
      "gemini-4-hydrogen-low",
    ]);
  });

  it("names its sign-in command", () => {
    expect(LOGIN_COMMAND.antigravity).toBe("agy login");
  });

  it("is the default agent when it is the main provider and no default is set", () => {
    expect(
      defaultAgentKind({
        defaultAgent: undefined,
        ai: { ...DEFAULT_SETTINGS.ai, provider: "antigravity-cli", model: "" },
      }),
    ).toBe("antigravity");
  });

  it("gets the hosted and CLI budget on auto", async () => {
    const ai: AiSettings = {
      ...DEFAULT_SETTINGS.ai,
      provider: "antigravity-cli",
      model: "antigravity-identity-budget-probe",
    };
    expect(await resolveBudgetProfile(ai, "auto")).toEqual(scaledProfile(3));
  });
});
