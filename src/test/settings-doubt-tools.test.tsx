import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { useTools } from "@/features/agent/composer/Tools";
import { AGENTS_ID } from "@/features/agent/contract";
import { settingsKeys } from "@/lib/settings/queries";
import type { SettingsDoubt } from "@/lib/settings/trust";
import { DOUBTS, settingsIn } from "./fixtures/settings-doubt";

vi.mock("@/lib/git/repo-identity", async (original) => ({
  ...(await original<object>()),
  repoIdentityStrict: async (path: string) => path,
}));

function toolsWith(doubt: SettingsDoubt | null) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 60_000 } },
  });
  client.setQueryData(
    settingsKeys.settings,
    settingsIn(doubt, { letAgentsAskAgents: true }),
  );
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(
    () =>
      useTools("C:/repos/shop", "claude", {
        isolation: "host",
        capabilities: undefined,
      }),
    { wrapper },
  ).result.current;
}

it.each(DOUBTS)("offers no other agent with %s settings", (doubt) =>
  expect(toolsWith(doubt)).toMatchObject({ others: null, defaults: [] }),
);

it("offers them with the user's settings", () =>
  expect(toolsWith(null)).toMatchObject({
    others: { hold: null },
    defaults: [AGENTS_ID],
  }));
