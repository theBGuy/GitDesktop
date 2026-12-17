// Edit title and description: a user close of changed text asks before
// discarding it, naming the host's item, while a close the next open resumes
// (this session's save still running) does not.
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
import { toast } from "sonner";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import {
  EditTitleBodyDialog,
  useEditTitleBody,
} from "@/features/conversations/EditTitleBodyDialog";
import { attachmentStage } from "@/lib/attachments/api";
import type { AttachmentRefs } from "@/lib/attachments/references";
import { draftKeyFor } from "@/lib/attachments/store";
import {
  useAttachmentOwner,
  useDraftAttachments,
} from "@/lib/attachments/use-draft-attachments";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/attachments/api", () => ({
  attachmentStage: vi.fn(),
  attachmentDiscard: vi.fn(async () => undefined),
}));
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
const KEY = draftKeyFor("issue-edit", `${REPO}#origin#7`);
const OTHER_KEY = draftKeyFor("issue-edit", `${REPO}#origin#8`);
const realAsk = useConfirm.getState().ask;

type Noun = "issue" | "pull request" | "merge request";
type Save = (value: { title: string; body: string }) => Promise<unknown>;

interface HostProps {
  save?: Save;
  /** The remote hosts' `attach` (the keep arm reads its draft key). */
  attach?: boolean;
  draftKey?: string;
  /** The keyed hosts' `attach.reread`. */
  reread?: () => Promise<unknown>;
  fresh?: { title: string; body: string } | null;
  /** null renders the dialog without `discardNoun`. */
  noun?: Noun | null;
  /** Present: a host Generate that writes this description. */
  generated?: string;
  /** The host's generator is still writing the description. */
  generating?: boolean;
}

const handle: { edit: ReturnType<typeof useEditTitleBody> | undefined } = {
  edit: undefined,
};

function Host({
  save = async () => undefined,
  attach = false,
  draftKey = KEY,
  reread,
  fresh,
  noun = "issue",
  generated,
  generating,
}: HostProps) {
  const edit = useEditTitleBody({
    onSave: (value) => save(value),
    fresh,
    attach: attach ? { draftKey, kind: "issue", reread } : undefined,
  });
  handle.edit = edit;
  const generate =
    generated === undefined
      ? undefined
      : () => edit.form.setFieldValue("body", generated);
  return (
    <EditTitleBodyDialog
      form={edit.form}
      open={edit.open}
      onOpenChange={edit.setOpen}
      title="Edit issue"
      discardNoun={noun ?? undefined}
      description="Updates the issue."
      onGenerate={generate}
      generating={generating}
      bodyActions={
        generate && (
          <button type="button" onClick={generate}>
            Generate
          </button>
        )
      }
    />
  );
}

function mount(props: HostProps = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const ui = (p: HostProps) => (
    <QueryClientProvider client={client}>
      <Host {...p} />
      <ConfirmDialogHost />
    </QueryClientProvider>
  );
  const view = render(ui(props));
  return { rerender: (p: HostProps) => view.rerender(ui(p)) };
}

const open = (seed = { title: "Seven", body: "Before" }) =>
  act(() => handle.edit?.openEdit(seed));

function deferred<T>() {
  let resolve: (v: T) => void = () => undefined;
  let reject: (e: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(toast.error).mockClear();
  handle.edit = undefined;
});

afterAll(() => expect(unmockedCommands).toEqual([]));

const dialog = () =>
  screen.queryByRole("dialog", { name: "Edit issue", hidden: true });
const promptDialog = () =>
  screen.queryByRole("dialog", { name: "Discard your changes?" });
const inDialog = (role: string, name: string | RegExp) =>
  within(dialog() as HTMLElement).getByRole(role, { name, hidden: true });
const titleBox = () => inDialog("textbox", "Title") as HTMLInputElement;
const desc = () => inDialog("textbox", "Description") as HTMLTextAreaElement;
// A running save's spinner prefixes its label ("Loading").
const saveButton = () => inDialog("button", /^(Loading)?Save$/);

type User = ReturnType<typeof userEvent.setup>;

async function pressEscape(user: User) {
  act(() => titleBox().focus());
  await user.keyboard("{Escape}");
}

const ROUTES: {
  name: string;
  backdrop?: boolean;
  close: (user: User) => Promise<void>;
}[] = [
  { name: "Escape", close: pressEscape },
  {
    name: "the corner X",
    close: (user) => user.click(inDialog("button", "Close")),
  },
  {
    name: "a backdrop click",
    backdrop: true,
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
    close: (user) => user.click(inDialog("button", "Cancel")),
  },
];

describe("the four close routes", () => {
  // Control: delete the mark beside openEdit's reset; the untouched
  // non-empty seed then asks.
  it.each(ROUTES)(
    "$name: an untouched seed closes, an edit asks",
    async ({ close, backdrop }) => {
      const user = userEvent.setup();
      mount();
      await open();
      await close(user);
      await waitFor(() => expect(dialog()).toBeNull());
      expect(promptDialog()).toBeNull();

      await open();
      await user.type(titleBox(), " more");
      await close(user);
      const prompt = await screen.findByRole("dialog", {
        name: "Discard your changes?",
      });
      expect(
        within(prompt).getByText(
          "The issue keeps its current title and description.",
        ),
      ).toBeTruthy();
      await user.click(
        within(prompt).getByRole("button", { name: "Keep editing" }),
      );
      await waitFor(() => expect(promptDialog()).toBeNull());
      expect(titleBox().value).toBe("Seven more");
      if (!backdrop)
        await waitFor(() =>
          expect(dialog()?.contains(document.activeElement)).toBe(true),
        );
      await close(user);
      await user.click(
        within(
          await screen.findByRole("dialog", { name: "Discard your changes?" }),
        ).getByRole("button", { name: "Discard changes" }),
      );
      await waitFor(() => expect(dialog()).toBeNull());
      await open();
      expect(titleBox().value).toBe("Seven");
    },
  );

  it("whitespace typed in the title closes without asking", async () => {
    const user = userEvent.setup();
    mount();
    await open();
    await user.type(titleBox(), "   ");
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
  });
});

describe("the prompt's line", () => {
  it.each([
    ["issue", "The issue keeps its current title and description."],
    [
      "pull request",
      "The pull request keeps its current title and description.",
    ],
    [
      "merge request",
      "The merge request keeps its current title and description.",
    ],
    [null, "The title and description stay as they were."],
  ] as const)("names the item (%s)", async (noun, line) => {
    const user = userEvent.setup();
    mount({ noun });
    await open();
    await user.type(titleBox(), " more");
    await pressEscape(user);
    const prompt = await screen.findByRole("dialog", {
      name: "Discard your changes?",
    });
    expect(within(prompt).getByText(line)).toBeTruthy();
  });
});

describe("text an app write put in the form", () => {
  it("a description only the host's Generate wrote asks", async () => {
    const user = userEvent.setup();
    mount({ generated: "Generated description" });
    await open();
    await user.click(inDialog("button", "Generate"));
    expect(desc().value).toBe("Generated description");
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard your changes?" });
  });

  // Control: drop the follow's re-mark; this close asks.
  it("a field that followed the item and was never typed in closes without asking; a later edit asks", async () => {
    const user = userEvent.setup();
    const view = mount({ fresh: { title: "Seven", body: "Before" } });
    await open();
    view.rerender({ fresh: { title: "Seven", body: "After" } });
    await waitFor(() => expect(desc().value).toBe("After"));
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();

    await open({ title: "Seven", body: "After" });
    await user.type(titleBox(), " more");
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard your changes?" });
  });

  // Control: drop the re-mark from `writeUntouched`; this close asks.
  it("a host's writeUntouched closes without asking; a later edit asks", async () => {
    const user = userEvent.setup();
    mount();
    await open();
    act(() => handle.edit?.writeUntouched("body", "Stripped"));
    expect(desc().value).toBe("Stripped");
    await pressEscape(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();

    await open();
    act(() => handle.edit?.writeUntouched("body", "Stripped"));
    await user.type(desc(), " more");
    await pressEscape(user);
    await screen.findByRole("dialog", { name: "Discard your changes?" });
  });
});

type ImageSave = (
  value: { title: string; body: string },
  refs: AttachmentRefs | undefined,
) => Promise<unknown>;

/** A remote host with images: its save posts them, so a save can partly land. */
function ImageHost({
  save,
  fresh,
}: {
  save: ImageSave;
  fresh: { title: string; body: string };
}) {
  const edit = useEditTitleBody({
    onSave: (value, begin) => save(value, begin?.(value.body)),
    fresh,
    attach: { draftKey: KEY, kind: "issue" },
  });
  const owner = useAttachmentOwner("issue-edit", true);
  const images = useDraftAttachments({
    draftKey: KEY,
    owner,
    gateReason: null,
    holdReason: null,
    writeDraft: (key, update) => {
      if (edit.ownsDraft(key))
        edit.form.setFieldValue("body", (prev) => update(prev));
    },
  });
  handle.edit = edit;
  return (
    <EditTitleBodyDialog
      form={edit.form}
      open={edit.open}
      onOpenChange={edit.setOpen}
      title="Edit issue"
      discardNoun="issue"
      description="Updates the issue."
      attachments={images}
    />
  );
}

describe("a partial save's re-seed", () => {
  // Control: re-mark the follow from the followed record alone (both of its
  // seeded fields); the untouched Cancel then asks.
  it("stays the baseline through a title follow, so an untouched Cancel closes without asking", async () => {
    const user = userEvent.setup();
    vi.mocked(attachmentStage).mockImplementation(async (session) => ({
      session: session ?? "0".repeat(29) + "a01",
      name: "image-1.png",
      mime: "image/png",
      size: 2,
      width: 1,
      height: 1,
    }));
    URL.createObjectURL = vi.fn(() => "blob:partial");
    URL.revokeObjectURL = vi.fn();
    const save = vi.fn<ImageSave>(async () => ({
      failedAttachments: ["image-1.png"],
      body: "Stored",
    }));
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const ui = (fresh: { title: string; body: string }) => (
      <QueryClientProvider client={client}>
        <ImageHost save={save} fresh={fresh} />
        <ConfirmDialogHost />
      </QueryClientProvider>
    );
    const view = render(ui({ title: "Seven", body: "Before" }));
    await open();
    fireEvent.paste(desc(), {
      clipboardData: {
        files: [
          new File([new Uint8Array([1, 2])], "shot.png", { type: "image/png" }),
        ],
        types: ["Files"],
        getData: () => "",
      },
    });
    await waitFor(() => expect(desc().value).toContain("](image-1.png)"));
    await user.click(saveButton());
    await waitFor(() => expect(desc().value).toMatch(/^Stored/));
    expect(desc().value).toContain("](image-1.png)");

    view.rerender(ui({ title: "Retitled", body: "Before" }));
    await waitFor(() => expect(titleBox().value).toBe("Retitled"));
    await user.click(inDialog("button", "Cancel"));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
  });

  function imageSetup(save: ImageSave) {
    vi.mocked(attachmentStage).mockImplementation(async (session) => ({
      session: session ?? "0".repeat(29) + "a01",
      name: "image-1.png",
      mime: "image/png",
      size: 2,
      width: 1,
      height: 1,
    }));
    URL.createObjectURL = vi.fn(() => "blob:partial");
    URL.revokeObjectURL = vi.fn();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const ui = (fresh: { title: string; body: string }) => (
      <QueryClientProvider client={client}>
        <ImageHost save={save} fresh={fresh} />
        <ConfirmDialogHost />
      </QueryClientProvider>
    );
    const pasteImage = async () => {
      fireEvent.paste(desc(), {
        clipboardData: {
          files: [
            new File([new Uint8Array([1, 2])], "shot.png", {
              type: "image/png",
            }),
          ],
          types: ["Files"],
          getData: () => "",
        },
      });
      await waitFor(() => expect(desc().value).toContain("](image-1.png)"));
    };
    return { ui, pasteImage };
  }

  // Control: mark the submitted title at the re-seed (`title: value.title`);
  // the untouched Cancel then asks.
  it("keeps a title follow that landed while the save ran", async () => {
    const user = userEvent.setup();
    const pending = deferred<unknown>();
    const save = vi.fn<ImageSave>(() => pending.promise);
    const { ui, pasteImage } = imageSetup(save);
    const view = render(ui({ title: "Seven", body: "Before" }));
    await open();
    await pasteImage();
    await user.click(saveButton());
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));

    view.rerender(ui({ title: "Retitled", body: "Before" }));
    await waitFor(() => expect(titleBox().value).toBe("Retitled"));
    await act(async () =>
      pending.resolve({ failedAttachments: ["image-1.png"], body: "Stored" }),
    );
    await waitFor(() => expect(desc().value).toMatch(/^Stored/));
    expect(titleBox().value).toBe("Retitled");
    await user.click(inDialog("button", "Cancel"));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
  });

  // Control: keep the current title mark at the re-seed
  // (`{ ...markedRef.current, body: reseeded }`); the untouched Cancel then asks.
  it("marks a title the save persisted", async () => {
    const user = userEvent.setup();
    const save = vi.fn<ImageSave>(async () => ({
      failedAttachments: ["image-1.png"],
      body: "Stored",
    }));
    const { ui, pasteImage } = imageSetup(save);
    render(ui({ title: "Seven", body: "Before" }));
    await open();
    await user.type(titleBox(), " typed");
    await pasteImage();
    await user.click(saveButton());
    await waitFor(() => expect(desc().value).toMatch(/^Stored/));
    expect(titleBox().value).toBe("Seven typed");
    await user.click(inDialog("button", "Cancel"));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();
  });
});

describe("a save still running", () => {
  // Control: drop `!ownSaveResumes() &&` from the hook's dirty check; the
  // first close here asks.
  it("closes without asking, reopens with the text, and asks once the save failed in view", async () => {
    const user = userEvent.setup();
    const pending = deferred<unknown>();
    const save = vi.fn<Save>(() => pending.promise);
    mount({ save, attach: true });
    await open();
    await user.type(titleBox(), " typed");
    await user.click(saveButton());
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    await user.click(inDialog("button", "Cancel"));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(promptDialog()).toBeNull();

    await open({ title: "Stale", body: "Stale" });
    expect(titleBox().value).toBe("Seven typed");
    await act(async () => pending.reject(new Error("edit refused")));
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    await user.click(inDialog("button", "Cancel"));
    await screen.findByRole("dialog", { name: "Discard your changes?" });
  });

  // Control: drop `&& !ownSaveRunning` from the dialog's generate chord;
  // first failure: the description reads "Drafted".
  it("holds the text and Generate's chord while its own save runs", async () => {
    const user = userEvent.setup();
    const save = vi.fn<Save>(() => new Promise(() => undefined));
    mount({ save, attach: true, generated: "Drafted" });
    await open();
    await user.type(titleBox(), " typed");
    await user.click(saveButton());
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    act(() => titleBox().focus());
    await user.keyboard("{Control>}g{/Control}");
    expect(desc()).toHaveValue("Before");
    await user.type(titleBox(), " more");
    expect(titleBox().value).toBe("Seven typed");
  });

  it("honours a draft key that moved after the open", async () => {
    const user = userEvent.setup();
    const save = vi.fn<Save>(() => new Promise(() => undefined));
    const view = mount({ save, attach: true });
    await open();
    await user.type(titleBox(), " typed");
    await user.click(saveButton());
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    // The next open would no longer resume this draft, so the close loses it.
    view.rerender({ save, attach: true, draftKey: OTHER_KEY });
    await user.click(inDialog("button", "Cancel"));
    await screen.findByRole("dialog", { name: "Discard your changes?" });
  });

  // Control: drop the dialog's `sendingBody`; the second prompt keeps the plain line.
  it("a local host (no attach) asks while its save runs, saying it still saves", async () => {
    const user = userEvent.setup();
    const save = vi.fn<Save>(() => new Promise(() => undefined));
    const saving =
      "Your changes are already being saved and will be saved anyway.";
    mount({ save });
    await open();
    await user.type(titleBox(), " typed");
    await user.click(inDialog("button", "Cancel"));
    const idle = await screen.findByRole("dialog", {
      name: "Discard your changes?",
    });
    expect(idle).not.toHaveTextContent(saving);
    await user.click(
      within(idle).getByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() => expect(promptDialog()).toBeNull());
    await user.click(saveButton());
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    await user.click(inDialog("button", "Cancel"));
    const asked = await screen.findByRole("dialog", {
      name: "Discard your changes?",
    });
    expect(asked).toHaveTextContent(saving);
  });

  // Control: drop the dialog's `sendingBody`; the moved-key prompt keeps the plain line.
  it("a keyed draft's save says it still saves, with no failure promise", async () => {
    const user = userEvent.setup();
    const save = vi.fn<Save>(() => new Promise(() => undefined));
    const view = mount({ save, attach: true });
    await open();
    await user.type(titleBox(), " typed");
    await user.click(saveButton());
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    view.rerender({ save, attach: true, draftKey: OTHER_KEY });
    await user.click(inDialog("button", "Cancel"));
    const asked = await screen.findByRole("dialog", {
      name: "Discard your changes?",
    });
    expect(asked).toHaveTextContent(
      "Your changes are already being saved and will be saved anyway.",
    );
    expect(asked).not.toHaveTextContent("won't come back");
  });

  // Control: key the dialog's `sendingBody` on `form.state.isSubmitting`; the
  // prompt during the re-read says the save continues.
  it("drops the saving line once the save failed, while its re-read still runs", async () => {
    const user = userEvent.setup();
    const pending = deferred<unknown>();
    const save = vi.fn<Save>(() => pending.promise);
    const reread = vi.fn(() => new Promise<unknown>(() => undefined));
    mount({ save, attach: true, reread });
    await open();
    await user.type(titleBox(), " typed");
    await user.click(saveButton());
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    await act(async () =>
      pending.reject({ kind: "timeout", message: "may have landed" }),
    );
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(reread).toHaveBeenCalledTimes(1));
    await user.click(inDialog("button", "Cancel"));
    const asked = await screen.findByRole("dialog", {
      name: "Discard your changes?",
    });
    expect(asked).toHaveTextContent(
      "The issue keeps its current title and description.",
    );
    expect(asked).not.toHaveTextContent("already being saved");
  });
});

describe("Preview of a description the AI is still writing", () => {
  const FENCE = "```";
  const body = `Intro.\n\n${FENCE}mermaid\nflowchart LR\n  A --> B\n${FENCE}\n`;
  const preview = () =>
    (dialog() as HTMLElement).querySelector(".markdown-body") as HTMLElement;

  // Control: drop `streaming={generating}` from the body field; first
  // failure: the diagram's note shows while the run still writes.
  it("holds a diagram fence as code until the run settles", async () => {
    const user = userEvent.setup();
    const view = mount({ generating: true });
    open({ title: "Seven", body });
    await user.click(inDialog("button", "Preview"));
    expect(preview().querySelector("pre[data-mermaid-source]")).not.toBeNull();
    expect(preview().querySelector("[data-mermaid-note]")).toBeNull();
    // No palette tokens in this document: a finished text settles at once as
    // a diagram that couldn't be drawn, which is the hold's end made visible.
    view.rerender({ generating: false });
    await waitFor(() =>
      expect(preview().querySelector("[data-mermaid-note]")).not.toBeNull(),
    );
  });
});
