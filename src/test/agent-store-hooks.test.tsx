import { act, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { expect, it, vi } from "vitest";
import {
  ensureWatching,
  useAgentStore,
  useDraft,
  useNeedsYouCount,
  useSessionGroups,
} from "@/features/agent/store";
import { emit, fake } from "./fixtures/agent/store-harness";
import { asking, OTHER_REPO, REPO, summary } from "./fixtures/agent/summaries";

vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
vi.mock("@/features/agent/agentNumber", () => ({
  useAgentNumbers: { getState: () => ({ ensure: () => undefined }) },
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSettings: () => ({ data: undefined }),
}));

function Probe() {
  const groups = useSessionGroups(REPO);
  const count = useNeedsYouCount(REPO);
  const { text } = useDraft("a");
  const rows = groups.map(
    ({ label, rows }) => `${label}: ${rows.map(({ id }) => id).join(",")}`,
  );
  return <p>{[count, text || "no draft", ...rows].join(" | ")}</p>;
}

it("follows the store, and a count starts no watch by itself", () => {
  render(
    <StrictMode>
      <Probe />
    </StrictMode>,
  );
  expect(fake.log).toEqual([]);
  void ensureWatching();
  void ensureWatching();
  expect(fake.log).toEqual(["watch"]);
  expect(screen.getByText("0 | no draft")).toBeInTheDocument();
  act(() => {
    emit({
      kind: "all",
      summaries: [
        asking("a"),
        summary("b", { kept: true }),
        asking("x", { repoPath: OTHER_REPO }),
      ],
    });
    useAgentStore.getState().setDraft("a", { text: "Typed" });
  });
  expect(
    screen.getByText("1 | Typed | Needs you: a | Earlier: b"),
  ).toBeInTheDocument();
});
