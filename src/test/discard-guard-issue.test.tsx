// Create issue: a user close of changed text (a staged image's reference
// included) asks before discarding it; a close the next open would undo (a
// draft generating, a create in flight) does not.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { CreateIssueDialog } from "@/features/issues/CreateIssueDialog";
import { attachmentDiscard, attachmentStage } from "@/lib/attachments/api";
import { mintAttachmentOwner, sweepOtherOwners } from "@/lib/attachments/store";
import { forgeIssueCreate } from "@/lib/git/api";
import { lensKey } from "@/lib/repo-lens/queries";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => {
  const pending = () => new Promise(() => undefined);
  return {
    ...(await importOriginal<typeof import("@/lib/git/api")>()),
    forgeStatus: vi.fn(pending),
    gitRemoteUrl: vi.fn(pending),
    gitRemotes: vi.fn(pending),
    forgeRepoLabels: vi.fn(pending),
    forgeMilestones: vi.fn(pending),
    ghIssueTypes: vi.fn(pending),
    forgeRepoWriteAccess: vi.fn(pending),
    ghTokenScopes: vi.fn(pending),
    forgeIssueCreate: vi.fn(),
  };
});
vi.mock("@/lib/attachments/use-attachment-support", () => ({
  useAttachmentSupport: () => null,
}));
vi.mock("@/lib/attachments/api", () => ({
  attachmentStage: vi.fn(),
  attachmentDiscard: vi.fn(async () => undefined),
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
type Draft = { title: string; body: string; labels?: string[] };

const realAsk = useConfirm.getState().ask;

beforeEach(() => {
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  gen.generating = false;
  gen.generate.mockReset();
  gen.generate.mockImplementation(
    async (args: { onResult: (d: Draft) => void }) => {
      args.onResult({ title: "Drafted title", body: "Drafted body" });
    },
  );
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeIssueCreate).mockReset();
  let n = 0;
  vi.mocked(attachmentStage).mockReset();
  vi.mocked(attachmentStage).mockImplementation(async (session) => {
    n += 1;
    return {
      session: session ?? "0".repeat(32),
      name: `image-${n}.png`,
      mime: "image/png",
      size: 2,
      width: 1,
      height: 1,
    };
  });
  vi.mocked(attachmentDiscard).mockClear();
  useUiStore.setState({ repoPath: REPO, selectIssue: vi.fn() });
  URL.createObjectURL = vi.fn(() => "blob:create-1");
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  sweepOtherOwners("issue-create", mintAttachmentOwner("issues-panel"));
});

afterAll(() => expect(unmockedCommands).toEqual([]));

const control = {
  setOpen: (_open: boolean) => undefined as void,
  rerender: () => undefined as void,
};

function Host({ initialDraft }: { initialDraft?: Draft }) {
  const [open, setOpen] = useState(true);
  const [, setTick] = useState(0);
  control.setOpen = setOpen;
  control.rerender = () => setTick((n) => n + 1);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Reopen
      </button>
      <CreateIssueDialog
        repoPath={REPO}
        lens="origin"
        open={open}
        onOpenChange={setOpen}
        host="issues-panel"
        initialDraft={initialDraft}
      />
    </>
  );
}

function mount(initialDraft?: Draft) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(lensKey(REPO), "origin");
  render(
    <QueryClientProvider client={client}>
      <Host initialDraft={initialDraft} />
      <ConfirmDialogHost />
    </QueryClientProvider>,
  );
}

const dialog = () =>
  screen.queryByRole("dialog", { name: "Create issue", hidden: true });
const promptDialog = () =>
  screen.queryByRole("dialog", { name: "Discard this draft?" });
const titleBox = () =>
  within(dialog() as HTMLElement).getByRole("textbox", {
    name: "Title",
    hidden: true,
  }) as HTMLInputElement;
const bodyBox = () =>
  within(dialog() as HTMLElement).getByRole("textbox", {
    name: "Description",
    hidden: true,
  }) as HTMLTextAreaElement;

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

const pressEscape = async (user: User) => {
  act(() => titleBox().focus());
  await user.keyboard("{Escape}");
};

async function discard(user: User) {
  await user.click(
    within(
      await screen.findByRole("dialog", { name: "Discard this draft?" }),
    ).getByRole("button", { name: "Discard draft" }),
  );
}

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
    await user.type(titleBox(), "Broken build");
    await close(user);
    const prompt = await screen.findByRole("dialog", {
      name: "Discard this draft?",
    });
    await user.click(
      within(prompt).getByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() => expect(promptDialog()).toBeNull());
    expect(titleBox().value).toBe("Broken build");

    await close(user);
    await discard(user);
    await waitFor(() => expect(dialog()).toBeNull());
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(titleBox().value).toBe("");
  });
});

describe("what counts as changed", () => {
  it("whitespace-only typing closes without asking", async () => {
    const user = userEvent.setup();
    mount();
    await user.type(bodyBox(), "  ");
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
  });

  it("text only Generate wrote asks", async () => {
    const user = userEvent.setup();
    mount({ title: "", body: "notes" });
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", {
        name: "Draft with AI",
        hidden: true,
      }),
    );
    await waitFor(() => expect(titleBox().value).toBe("Drafted title"));
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard this draft?" });
  });

  // Control: delete the `mark` beside the seed; the untouched duplicate asks.
  it("an untouched duplicate closes without asking; one edit asks", async () => {
    const user = userEvent.setup();
    mount({ title: "Copy of #4", body: "Steps", labels: ["bug"] });
    await waitFor(() => expect(titleBox().value).toBe("Copy of #4"));
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();

    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(titleBox().value).toBe("Copy of #4"));
    await user.type(titleBox(), "!");
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard this draft?" });
  });

  it("a staged image asks, and Keep editing leaves it staged", async () => {
    const user = userEvent.setup();
    mount();
    fireEvent.paste(bodyBox(), {
      clipboardData: {
        files: [
          new File([new Uint8Array([1, 2])], "shot.png", { type: "image/png" }),
        ],
        types: ["Files"],
        getData: () => "",
      },
    });
    await waitFor(() => expect(bodyBox().value).toContain("](image-1.png)"));
    await pressEscape(user);
    const prompt = await screen.findByRole("dialog", {
      name: "Discard this draft?",
    });
    await user.click(
      within(prompt).getByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() => expect(promptDialog()).toBeNull());
    expect(bodyBox().value).toContain("](image-1.png)");
    expect(attachmentDiscard).not.toHaveBeenCalled();
  });
});

// Control: drop the keep arm from isDirty; both closes ask.
describe("a kept draft", () => {
  it("closes without asking while it generates, and asks once the run ends", async () => {
    const user = userEvent.setup();
    mount();
    await user.type(titleBox(), "Typed while drafting");
    gen.generating = true;
    act(() => control.rerender());
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(titleBox().value).toBe("Typed while drafting");

    gen.generating = false;
    act(() => control.rerender());
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard this draft?" });
  });

  it("closes without asking while its create runs, and asks once it failed", async () => {
    const user = userEvent.setup();
    let reject: (e: unknown) => void = () => undefined;
    vi.mocked(forgeIssueCreate).mockReturnValueOnce(
      new Promise((_res, rej) => {
        reject = rej;
      }),
    );
    mount();
    await user.type(titleBox(), "Filed once");
    await user.click(
      within(dialog() as HTMLElement).getByRole("button", {
        name: /Create issue$/,
        hidden: true,
      }),
    );
    await waitFor(() => expect(forgeIssueCreate).toHaveBeenCalled());
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(titleBox().value).toBe("Filed once");

    await act(async () => reject(new Error("offline")));
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard this draft?" });
  });
});
