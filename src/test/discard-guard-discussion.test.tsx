// New discussion: a user close of changed text asks before discarding it; a
// category pick by itself never does.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { CreateDiscussionDialog } from "@/features/discussions/CreateDiscussionDialog";
import { ghDiscussionCategories, ghDiscussionCreate } from "@/lib/git/api";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(() => new Promise(() => undefined)),
  ghTokenScopes: vi.fn(() => new Promise(() => undefined)),
  ghDiscussionCategories: vi.fn(),
  ghDiscussionCreate: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  }),
}));

const REPO = "C:/repo";
const realAsk = useConfirm.getState().ask;

function Host() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Reopen
      </button>
      <CreateDiscussionDialog
        repoPath={REPO}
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
  useUiStore.setState({ repoPath: REPO, selectDiscussion: vi.fn() });
  vi.mocked(ghDiscussionCategories).mockReset();
  vi.mocked(ghDiscussionCategories).mockResolvedValue({
    repoId: "R_1",
    hasDiscussionsEnabled: true,
    categories: [
      { id: "C_1", name: "General", emoji: "", isAnswerable: false },
      { id: "C_2", name: "Ideas", emoji: "", isAnswerable: false },
    ],
  });
  vi.mocked(ghDiscussionCreate).mockReset();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

const dialog = () =>
  screen.queryByRole("dialog", { name: "New discussion", hidden: true });
const promptDialog = () =>
  screen.queryByRole("dialog", { name: "Discard this draft?" });
const titleBox = () =>
  within(dialog() as HTMLElement).getByRole("textbox", {
    name: "Title",
    hidden: true,
  }) as HTMLInputElement;

type User = ReturnType<typeof userEvent.setup>;

const ROUTES: { name: string; close: (user: User) => Promise<void> }[] = [
  {
    name: "Escape",
    close: async (user) => {
      act(() => titleBox().focus());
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
    await user.type(titleBox(), "Roadmap thoughts");
    await close(user);
    const prompt = await screen.findByRole("dialog", {
      name: "Discard this draft?",
    });
    await user.click(
      within(prompt).getByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() => expect(promptDialog()).toBeNull());
    expect(titleBox().value).toBe("Roadmap thoughts");

    await close(user);
    await user.click(
      within(
        await screen.findByRole("dialog", { name: "Discard this draft?" }),
      ).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(titleBox().value).toBe("");
  });
});

describe("while its own create runs", () => {
  // Control: drop the dialog's `sendingBody`; the second prompt keeps the plain line.
  it("the prompt says it still starts, and the plain line before", async () => {
    const user = userEvent.setup();
    vi.mocked(ghDiscussionCreate).mockReturnValue(new Promise(() => undefined));
    mount();
    const lost = "What you've entered here will be lost.";
    const ask = async () => {
      act(() => titleBox().focus());
      await user.keyboard("{Escape}");
      const prompt = await screen.findByRole("dialog", {
        name: "Discard this draft?",
      });
      const text = prompt.textContent ?? "";
      await user.click(
        within(prompt).getByRole("button", { name: "Keep editing" }),
      );
      await waitFor(() => expect(promptDialog()).toBeNull());
      return text;
    };
    await user.type(titleBox(), "Roadmap thoughts");
    const idle = await ask();
    expect(idle).toContain(lost);
    expect(idle).not.toContain("already being created");
    const start = within(dialog() as HTMLElement).getByRole("button", {
      name: "Start discussion",
      hidden: true,
    });
    const category = within(dialog() as HTMLElement).getByRole("combobox", {
      name: "Category",
      hidden: true,
    });
    await waitFor(() => expect(category).toHaveTextContent("General"));
    await user.click(start);
    await waitFor(() => expect(ghDiscussionCreate).toHaveBeenCalledTimes(1));
    const sending = await ask();
    expect(sending).toContain(
      "It's already being created and will be created anyway. If that fails, this draft won't come back.",
    );
    expect(sending).not.toContain(lost);
  });
});

describe("a Discard draft during its create", () => {
  // Control: skip the dialog's seed reset; first failure: the title reads
  // "Roadmap thoughts".
  it("stays discarded when the create fails", async () => {
    const user = userEvent.setup();
    let reject: (e: unknown) => void = () => undefined;
    vi.mocked(ghDiscussionCreate).mockReturnValue(
      new Promise((_res, rej) => {
        reject = rej;
      }),
    );
    mount();
    await user.type(titleBox(), "Roadmap thoughts");
    const category = within(dialog() as HTMLElement).getByRole("combobox", {
      name: "Category",
      hidden: true,
    });
    await waitFor(() => expect(category).toHaveTextContent("General"));
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", {
        name: "Start discussion",
        hidden: true,
      }),
    );
    await waitFor(() => expect(ghDiscussionCreate).toHaveBeenCalledTimes(1));
    act(() => titleBox().focus());
    await user.keyboard("{Escape}");
    await user.click(
      within(
        await screen.findByRole("dialog", { name: "Discard this draft?" }),
      ).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    await act(async () => reject(new Error("boom")));
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(titleBox().value).toBe("");
  });
});

describe("what counts as changed", () => {
  it("whitespace-only typing closes without asking", async () => {
    const user = userEvent.setup();
    mount();
    await user.type(titleBox(), "   ");
    act(() => titleBox().focus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
  });

  it("a category pick by itself closes without asking", async () => {
    const user = userEvent.setup();
    mount();
    const category = within(dialog() as HTMLElement).getByRole("combobox", {
      name: "Category",
      hidden: true,
    });
    await waitFor(() => expect(category).toHaveTextContent("General"));
    await user.click(category);
    await user.click(await screen.findByRole("option", { name: "Ideas" }));
    await waitFor(() => expect(category).toHaveTextContent("Ideas"));
    act(() => titleBox().focus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
  });
});
