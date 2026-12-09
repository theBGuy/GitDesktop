// Create Jira issue: a user close of changed text asks before discarding it; a
// close the next open would undo (a draft generating, a create in flight) does
// not.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { CreateJiraIssueDialog } from "@/features/issues/CreateJiraIssueDialog";
import { jiraIssueCreate, jiraIssueTypes } from "@/lib/jira/api";
import type { JiraLink } from "@/lib/jira/store";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/jira/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/api")>()),
  jiraIssueTypes: vi.fn(),
  jiraIssueCreate: vi.fn(),
}));
const gen = vi.hoisted(() => ({
  generating: false,
  generate: vi.fn(),
}));
vi.mock("@/features/issues/useGenerateIssueDraft", () => ({
  useGenerateIssueDraft: () => ({
    generate: gen.generate,
    cancel: vi.fn(),
    generating: gen.generating,
  }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    dismiss: vi.fn(),
  }),
}));

const REPO = "C:/repo";
const LINK: JiraLink = {
  siteHost: "acme.atlassian.net",
  projectKey: "PROJ",
  projectName: "Project",
};
const realAsk = useConfirm.getState().ask;

const control = { rerender: () => undefined as void };

function Host() {
  const [open, setOpen] = useState(true);
  const [, setTick] = useState(0);
  control.rerender = () => setTick((n) => n + 1);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Reopen
      </button>
      <CreateJiraIssueDialog
        repoPath={REPO}
        link={LINK}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
}

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Host />
      <ConfirmDialogHost />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  gen.generating = false;
  gen.generate.mockReset();
  gen.generate.mockImplementation(
    async (args: {
      onResult: (d: { title: string; body: string }) => void;
    }) => {
      args.onResult({ title: "Drafted summary", body: "Drafted body" });
    },
  );
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(jiraIssueTypes).mockReset();
  vi.mocked(jiraIssueTypes).mockResolvedValue([
    { id: "10001", name: "Task", iconUrl: "", subtask: false },
  ]);
  vi.mocked(jiraIssueCreate).mockReset();
  useUiStore.setState({ repoPath: REPO, selectIssue: vi.fn() });
});

afterAll(() => expect(unmockedCommands).toEqual([]));

const dialog = () =>
  screen.queryByRole("dialog", { name: "Create Jira issue", hidden: true });
const promptDialog = () =>
  screen.queryByRole("dialog", { name: "Discard this draft?" });
const summaryBox = () =>
  within(dialog() as HTMLElement).getByRole("textbox", {
    name: "Summary",
    hidden: true,
  }) as HTMLInputElement;

type User = ReturnType<typeof userEvent.setup>;

const ROUTES: { name: string; close: (user: User) => Promise<void> }[] = [
  {
    name: "Escape",
    close: async (user) => {
      act(() => summaryBox().focus());
      await user.keyboard("{Escape}");
    },
  },
  {
    name: "the corner X",
    close: (user) =>
      user.click(
        within(dialog() as HTMLElement).getByRole("button", {
          name: "Close",
          hidden: true,
        }),
      ),
  },
  {
    name: "a backdrop click",
    close: (user) => {
      const el = document.querySelector<HTMLElement>(
        '[data-slot="dialog-overlay"]',
      );
      if (el === null) throw new Error("no backdrop");
      return user.click(el);
    },
  },
  {
    name: "Cancel",
    close: (user) =>
      user.click(
        within(dialog() as HTMLElement).getByRole("button", {
          name: "Cancel",
          hidden: true,
        }),
      ),
  },
];

const pressEscape = async (user: User) => {
  act(() => summaryBox().focus());
  await user.keyboard("{Escape}");
};

describe("the four close routes", () => {
  it.each(ROUTES)(
    "$name closes unchanged text without asking",
    async ({ close }) => {
      const user = userEvent.setup();
      mount();
      await close(user);
      await waitFor(() => expect(dialog()).toBeNull());
      expect(promptDialog()).toBeNull();
    },
  );

  it.each(ROUTES)("$name over changed text asks", async ({ close }) => {
    const user = userEvent.setup();
    mount();
    await user.type(summaryBox(), "Login fails");
    await close(user);
    const prompt = await screen.findByRole("dialog", {
      name: "Discard this draft?",
    });
    await user.click(
      within(prompt).getByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() => expect(promptDialog()).toBeNull());
    expect(summaryBox().value).toBe("Login fails");

    await close(user);
    await user.click(
      within(
        await screen.findByRole("dialog", { name: "Discard this draft?" }),
      ).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(summaryBox().value).toBe("");
  });
});

describe("what counts as changed", () => {
  it("whitespace-only typing closes without asking", async () => {
    const user = userEvent.setup();
    mount();
    await user.type(summaryBox(), "   ");
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
  });
});

// Control: drop the keep arms from isDirty; both closes ask.
describe("a kept draft", () => {
  it("closes without asking while it generates, and asks once the run ends", async () => {
    const user = userEvent.setup();
    mount();
    await user.type(summaryBox(), "Typed while drafting");
    gen.generating = true;
    act(() => control.rerender());
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(summaryBox().value).toBe("Typed while drafting");

    gen.generating = false;
    act(() => control.rerender());
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard this draft?" });
  });

  it("closes without asking while its create runs, and asks once it failed", async () => {
    const user = userEvent.setup();
    let reject: (e: unknown) => void = () => undefined;
    vi.mocked(jiraIssueCreate).mockReturnValueOnce(
      new Promise((_res, rej) => {
        reject = rej;
      }),
    );
    mount();
    const type = within(dialog() as HTMLElement).getByRole("combobox", {
      name: "Issue type",
      hidden: true,
    });
    await waitFor(() => expect(type).toHaveTextContent("Task"));
    await user.type(summaryBox(), "Filed once");
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", {
        name: "Create issue",
        hidden: true,
      }),
    );
    await waitFor(() => expect(jiraIssueCreate).toHaveBeenCalled());
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(summaryBox().value).toBe("Filed once");

    await act(async () => reject(new Error("400")));
    await waitFor(() => expect(summaryBox()).not.toHaveAttribute("readonly"));
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard this draft?" });
  });
});
