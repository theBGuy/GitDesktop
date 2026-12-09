import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { TasksPanel } from "@/features/scripts/TasksPanel";
import { useUiStore } from "@/lib/stores/ui";

const REPO = "C:/repo-a";

// One task scoped to a repository that is not open, so the panel lists it under
// Other repositories.
const { tasks } = vi.hoisted(() => ({
  tasks: [
    {
      id: "t1",
      name: "Release",
      description: "",
      interpreter: "powershell",
      source: { kind: "inline", body: "" },
      args: "",
      scope: "C:/elsewhere",
    },
  ],
}));

vi.mock("@/lib/scripts/queries", () => {
  const mutation = () => ({
    mutateAsync: vi.fn(),
    isPending: false,
    variables: undefined,
  });
  return {
    useScripts: () => ({
      data: { enabled: true, tasks },
      isPending: false,
      isError: false,
      error: null,
    }),
    useSetTasksEnabled: mutation,
    useAddTask: mutation,
    useUpdateTask: mutation,
    useRemoveTask: mutation,
    useTaskRepoKeys: () => ({ keys: [REPO], settled: true }),
  };
});

describe("the Tasks panel across an away-and-back it never rendered", () => {
  it("closes Other repositories and drops the row cursor", async () => {
    useUiStore.setState({ repoPath: REPO });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <TasksPanel />
      </QueryClientProvider>,
    );
    const group = () =>
      screen.getByRole("button", { name: /^Other repositories/ });
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", { name: /^Other repositories/ }),
    );
    expect(group()).toHaveAttribute("aria-expanded", "true");
    expect(group()).toHaveClass("bg-accent");

    act(() => {
      const s = useUiStore.getState();
      useUiStore.setState({
        repoPath: "C:/repo-b",
        repoVisit: s.repoVisit + 1,
      });
      useUiStore.setState({ repoPath: REPO, repoVisit: s.repoVisit + 2 });
    });
    expect(group()).toHaveAttribute("aria-expanded", "false");
    expect(group()).not.toHaveClass("bg-accent");
  });
});
