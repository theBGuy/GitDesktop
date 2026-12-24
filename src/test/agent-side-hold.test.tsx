// A side chat that works holds back what ends its session, and nothing else.
import "./fixtures/agent/composer-mocks";
import { act, screen } from "@testing-library/react";
import { beforeEach, expect, it } from "vitest";
import { endHold, useAgentStore } from "@/features/agent/store";
import {
  button,
  drawComposer,
  flush,
  resetComposer,
} from "./fixtures/agent/composer-harness";
import { session } from "./fixtures/agent/composer-sessions";
import { emit } from "./fixtures/agent/store-harness";
import { NO_WORKSPACE, working } from "./fixtures/agent/summaries";

beforeEach(resetComposer);

it("doesn't hold a session's move to Edit", async () => {
  const { user } = await drawComposer([
    session("a", { record: { access: "plan", workspace: NO_WORKSPACE } }),
  ]);
  await act(async () => {
    emit({
      kind: "upserted",
      summary: working("chat", {
        workspace: NO_WORKSPACE,
        links: [{ type: "sideOf", sessionId: "a" }],
      }),
    });
    await flush();
  });
  expect(endHold(useAgentStore.getState(), "a")).toBe("sideChat");
  await user.click(button(/^What the agent may do/));
  const edit = await screen.findByRole("menuitemradio", { name: /^Edit/ });
  expect(edit).not.toHaveTextContent("still working");
  expect(edit).not.toHaveAttribute("aria-disabled", "true");
});
