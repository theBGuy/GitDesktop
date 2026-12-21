// Edit release: every user close asks before dropping a changed title or
// notes, the text is read-only while this session's save runs, and the
// prompt's body says only what is true in the state it is asked in. After a tag
// switch, the closing edit and delete dialogs write nothing onto the next tag.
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
import { TagDetailView } from "@/features/tags/TagDetailView";
import {
  forgeReleaseDelete,
  forgeReleaseEdit,
  forgeReleaseList,
  forgeReleaseSyncUpdaterNotes,
  forgeReleaseView,
  forgeStatus,
  gitDeleteLocalTag,
} from "@/lib/git/api";
import type { ForgeStatus, ReleaseDetails } from "@/lib/git/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// The origin tag delete is reached only through its spy: publish-hold-routes
// lets no file outside the api package import a push callee by name.
const deleteTagOnOriginSpy = vi.hoisted(() => vi.fn());

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
// The view's side reads never answer; the release read and its edit are driven.
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitListTags: vi.fn(() => new Promise(() => undefined)),
  gitStatus: vi.fn(() => new Promise(() => undefined)),
  gitBranches: vi.fn(() => new Promise(() => undefined)),
  forgeRepoWriteAccess: vi.fn(() => new Promise(() => undefined)),
  forgeStatus: vi.fn(),
  forgeReleaseView: vi.fn(),
  forgeReleaseList: vi.fn(),
  forgeReleaseEdit: vi.fn(),
  forgeReleaseDelete: vi.fn(),
  gitDeleteLocalTag: vi.fn(),
  gitDeleteTagOnOrigin: deleteTagOnOriginSpy,
  forgeReleaseSyncUpdaterNotes: vi.fn(),
}));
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

// jsdom has no layout: the editors scroll themselves into view on focus.
Element.prototype.scrollIntoView = vi.fn();

const REPO = "C:/repo";
const TAG = "v1.0.0";
const OTHER_TAG = "v2.0.0";
const DECIDED = "The release keeps its current title and notes.";
const FALLBACK = "What you've changed here will be lost.";
const SAVING = "Your changes are already being saved and will be saved anyway.";
const realAsk = useConfirm.getState().ask;

const github = {
  provider: "github",
  installed: true,
  authenticated: true,
  repo: "o/r",
  host: "github.com",
  login: "me",
  capabilities: {},
  implemented: { releases: true, releaseEdit: true, releaseCreate: true },
} as unknown as ForgeStatus;

const release = (over: Partial<ReleaseDetails> = {}): ReleaseDetails => ({
  tagName: TAG,
  name: "First",
  body: "Old notes",
  author: "me",
  publishedAt: "2026-11-01T00:00:00Z",
  isDraft: false,
  isPrerelease: false,
  targetCommitish: "main",
  url: `https://github.com/o/r/releases/tag/${TAG}`,
  assets: [],
  ...over,
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mount(rel: ReleaseDetails = release()) {
  // Any other tag reads its own release, so a switch can edit there too.
  vi.mocked(forgeReleaseView).mockImplementation(async (_repo, tag) =>
    tag === TAG ? rel : release({ tagName: tag, name: "Other" }),
  );
  vi.mocked(forgeReleaseList).mockResolvedValue([
    {
      tagName: TAG,
      name: rel.name,
      isDraft: rel.isDraft,
      isPrerelease: rel.isPrerelease,
      isLatest: !rel.isDraft,
      publishedAt: rel.publishedAt,
    },
    {
      tagName: OTHER_TAG,
      name: "Other",
      isDraft: false,
      isPrerelease: false,
      isLatest: false,
      publishedAt: rel.publishedAt,
    },
  ]);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const ui = (tag: string) => (
    <QueryClientProvider client={client}>
      <TagDetailView repoPath={REPO} tag={tag} />
      <ConfirmDialogHost />
    </QueryClientProvider>
  );
  const view = render(ui(TAG));
  return {
    user: userEvent.setup(),
    switchTag: (tag: string) => view.rerender(ui(tag)),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue(github);
  vi.mocked(forgeReleaseEdit).mockReset();
  vi.mocked(forgeReleaseEdit).mockResolvedValue(undefined);
  vi.mocked(forgeReleaseSyncUpdaterNotes).mockReset();
  // A delete stays in flight unless a case settles it.
  for (const del of [
    forgeReleaseDelete,
    gitDeleteLocalTag,
    deleteTagOnOriginSpy,
  ])
    vi.mocked(del)
      .mockReset()
      .mockImplementation(() => new Promise(() => undefined));
  useUiStore.setState({ repoPath: REPO, selectedTag: { tag: TAG } });
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

const editDialog = () => screen.queryByRole("dialog", { name: "Edit release" });
const notesBox = () =>
  screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Release notes" });
const titleBox = () => screen.getByPlaceholderText<HTMLInputElement>("Title");
const prompts = () => screen.queryAllByRole("dialog", { name: /^Discard/ });
const flush = () => act(() => new Promise((r) => setTimeout(r, 20)));

/** A key meant for the prompt reaches it only once it holds focus. */
async function promptTakesFocus() {
  const prompt = await screen.findByRole("dialog", {
    name: "Discard your changes?",
  });
  await waitFor(() =>
    expect(prompt).toContainElement(document.activeElement as HTMLElement),
  );
  return prompt;
}

async function openEdit(user: ReturnType<typeof userEvent.setup>) {
  const edit = await screen.findByRole("button", { name: "Edit" });
  await waitFor(() =>
    expect(edit).not.toHaveAttribute("aria-disabled", "true"),
  );
  await user.click(edit);
  return screen.findByRole("dialog", { name: "Edit release" });
}

async function setNotes(
  user: ReturnType<typeof userEvent.setup>,
  text: string,
) {
  await user.clear(notesBox());
  await user.type(notesBox(), text);
}

async function escapeFromNotes(user: ReturnType<typeof userEvent.setup>) {
  await user.click(notesBox());
  await user.keyboard("{Escape}");
}

async function answer(prompt: HTMLElement, name: string) {
  await userEvent.click(within(prompt).getByRole("button", { name }));
  await waitFor(() => expect(prompts()).toHaveLength(0));
}

/** Presses Save and waits for the edit to be sent. */
async function save(user: ReturnType<typeof userEvent.setup>, calls = 1) {
  const button = screen.getByRole("button", { name: /^Save$/ });
  await waitFor(() =>
    expect(button).not.toHaveAttribute("aria-disabled", "true"),
  );
  await user.click(button);
  await waitFor(() => expect(forgeReleaseEdit).toHaveBeenCalledTimes(calls));
}

describe("Edit release discard guard", () => {
  it("a: Escape over changed notes asks; Keep editing keeps them; Discard closes and reseeds", async () => {
    const { user } = mount();
    await openEdit(user);
    await setNotes(user, "New notes");
    await escapeFromNotes(user);
    const prompt = await promptTakesFocus();
    expect(prompt).toHaveTextContent(DECIDED);
    await answer(prompt, "Keep editing");
    expect(editDialog()).not.toBeNull();
    expect(notesBox()).toHaveValue("New notes");
    await waitFor(() => expect(document.activeElement).toBe(notesBox()));
    await user.keyboard("{Escape}");
    await answer(await promptTakesFocus(), "Discard changes");
    await waitFor(() => expect(editDialog()).toBeNull());
    await openEdit(user);
    expect(titleBox()).toHaveValue("First");
    expect(notesBox()).toHaveValue("Old notes");
  });

  it("b: Cancel and the corner X ask over a changed title", async () => {
    const { user } = mount();
    const dialog = await openEdit(user);
    await user.type(titleBox(), " two");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await answer(await promptTakesFocus(), "Keep editing");
    expect(titleBox()).toHaveValue("First two");
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await promptTakesFocus();
  });

  it("c: picks alone and an untouched editor close with no prompt", async () => {
    const { user } = mount();
    const dialog = await openEdit(user);
    await user.click(
      within(dialog).getByRole("switch", { name: "Pre-release" }),
    );
    await user.keyboard("{Escape}");
    await waitFor(() => expect(editDialog()).toBeNull());
    await flush();
    expect(prompts()).toHaveLength(0);

    const again = await openEdit(user);
    await user.click(within(again).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(editDialog()).toBeNull());
    await flush();
    expect(prompts()).toHaveLength(0);
  });

  it("d: during its own save the text is read-only and a close says it will be saved", async () => {
    const { user } = mount();
    const edit = deferred<void>();
    vi.mocked(forgeReleaseEdit).mockReturnValue(edit.promise);
    await openEdit(user);
    await setNotes(user, "New notes");
    await save(user);
    await user.type(notesBox(), "X");
    await user.type(titleBox(), "X");
    expect(notesBox()).toHaveValue("New notes");
    expect(titleBox()).toHaveValue("First");
    await escapeFromNotes(user);
    const prompt = await promptTakesFocus();
    expect(prompt).toHaveTextContent(SAVING);
    await answer(prompt, "Keep editing");
    await act(async () => edit.resolve());
    await waitFor(() => expect(editDialog()).toBeNull());
    expect(prompts()).toHaveLength(0);
  });

  it("d: Discard during its own save closes, and the save still lands", async () => {
    const { user } = mount();
    const edit = deferred<void>();
    vi.mocked(forgeReleaseEdit).mockReturnValue(edit.promise);
    await openEdit(user);
    await setNotes(user, "New notes");
    await save(user);
    await escapeFromNotes(user);
    const prompt = await promptTakesFocus();
    expect(prompt).toHaveTextContent(SAVING);
    await answer(prompt, "Discard changes");
    await waitFor(() => expect(editDialog()).toBeNull());
    await act(async () => edit.resolve());
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Release updated"),
    );
  });

  it("e: after a failed save the prompt stops promising; a new session restores it", async () => {
    const { user } = mount();
    vi.mocked(forgeReleaseEdit).mockRejectedValue(new Error("boom"));
    await openEdit(user);
    await setNotes(user, "New notes");
    await save(user);
    await flush();
    await user.type(notesBox(), "!");
    expect(notesBox()).toHaveValue("New notes!");
    await user.keyboard("{Escape}");
    const prompt = await promptTakesFocus();
    expect(prompt).toHaveTextContent(FALLBACK);
    expect(prompt).not.toHaveTextContent(DECIDED);
    expect(prompt).not.toHaveTextContent(SAVING);
    await answer(prompt, "Discard changes");
    await waitFor(() => expect(editDialog()).toBeNull());
    await openEdit(user);
    await setNotes(user, "Other notes");
    await escapeFromNotes(user);
    expect(await promptTakesFocus()).toHaveTextContent(DECIDED);
  });

  it("h: while another session's save runs, the prompt stops promising", async () => {
    const { user } = mount();
    const edit = deferred<void>();
    vi.mocked(forgeReleaseEdit).mockReturnValue(edit.promise);
    await openEdit(user);
    await setNotes(user, "New notes");
    await save(user);
    await escapeFromNotes(user);
    const saving = await promptTakesFocus();
    expect(saving).toHaveTextContent(SAVING);
    await answer(saving, "Discard changes");
    await waitFor(() => expect(editDialog()).toBeNull());
    await openEdit(user);
    await setNotes(user, "Other notes");
    await escapeFromNotes(user);
    const prompt = await promptTakesFocus();
    expect(prompt).toHaveTextContent(FALLBACK);
    expect(prompt).not.toHaveTextContent(DECIDED);
    expect(prompt).not.toHaveTextContent(SAVING);
    await answer(prompt, "Keep editing");
    await act(async () => edit.resolve());
    await flush();
    expect(editDialog()).not.toBeNull();
    await escapeFromNotes(user);
    expect(await promptTakesFocus()).toHaveTextContent(DECIDED);
  });

  // Control: set `setEditFailed(submitted)` back to unconditional; first
  // failure: the other tag's prompt lacks the fallback sentence.
  it("e2: a dismissed save failing late leaves the shown session's failure in place", async () => {
    const { user, switchTag } = mount();
    const first = deferred<void>();
    vi.mocked(forgeReleaseEdit)
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error("boom"));
    await openEdit(user);
    await setNotes(user, "New notes");
    await save(user);
    switchTag(OTHER_TAG);
    await waitFor(() => expect(editDialog()).toBeNull());
    await openEdit(user);
    expect(titleBox()).toHaveValue("Other");
    await setNotes(user, "Other notes");
    await save(user, 2);
    await flush();
    await act(async () => first.reject(new Error("late")));
    await flush();
    await user.type(notesBox(), "!");
    expect(notesBox()).toHaveValue("Other notes!");
    await user.click(
      within(editDialog() as HTMLElement).getByRole("button", {
        name: "Cancel",
      }),
    );
    const prompt = await promptTakesFocus();
    expect(prompt).toHaveTextContent(FALLBACK);
    expect(prompt).not.toHaveTextContent(DECIDED);
  });

  // Controls: drop the guard's `if (saveLatched) return;`; first failure: the
  // dialog is gone after Escape in phase one. Call `disarm()` as soon as the
  // edit lands; first failure: Escape in phase two opens a prompt.
  it("f: an armed two-phase save refuses Escape, the corner X and a backdrop press with no prompt through both phases", async () => {
    const manifest = {
      name: "latest.json",
      size: 1,
      downloadCount: 0,
      url: "",
    };
    const { user } = mount(release({ assets: [manifest] }));
    const edit = deferred<void>();
    vi.mocked(forgeReleaseEdit).mockReturnValue(edit.promise);
    const upload = deferred<void>();
    vi.mocked(forgeReleaseSyncUpdaterNotes).mockReturnValue(upload.promise);
    const dialog = await openEdit(user);
    await setNotes(user, "New notes");
    await save(user);
    await waitFor(() =>
      expect(
        within(dialog).getByRole("button", { name: "Cancel" }),
      ).toBeDisabled(),
    );
    const refusesEveryClose = async () => {
      await escapeFromNotes(user);
      await flush();
      expect(prompts()).toHaveLength(0);
      expect(editDialog()).not.toBeNull();
      await user.click(within(dialog).getByRole("button", { name: "Close" }));
      await flush();
      expect(prompts()).toHaveLength(0);
      expect(editDialog()).not.toBeNull();
      const backdrop = document.querySelector<HTMLElement>(
        '[data-slot="dialog-overlay"]',
      );
      if (backdrop === null) throw new Error("no backdrop");
      await user.click(backdrop);
      await flush();
      expect(prompts()).toHaveLength(0);
      expect(editDialog()).not.toBeNull();
    };
    await refusesEveryClose();

    // Phase two: the edit landed and the manifest upload runs.
    await act(async () => edit.resolve());
    await waitFor(() =>
      expect(forgeReleaseSyncUpdaterNotes).toHaveBeenCalledTimes(1),
    );
    await refusesEveryClose();

    await act(async () => upload.resolve());
    await waitFor(() => expect(editDialog()).toBeNull());
    expect(prompts()).toHaveLength(0);
  });

  // Pin: cannot go red in jsdom. Dropping `editOwnSave` from `savePending`
  // stays green: query-core 5.108.4 marks the edit pending at the press and
  // the cache read sees it in that render.
  it("i: an armed save refuses Escape straight after the press", async () => {
    const manifest = {
      name: "latest.json",
      size: 1,
      downloadCount: 0,
      url: "",
    };
    const { user } = mount(release({ assets: [manifest] }));
    vi.mocked(forgeReleaseEdit).mockReturnValue(deferred<void>().promise);
    await openEdit(user);
    await setNotes(user, "New notes");
    const button = screen.getByRole("button", { name: /^Save$/ });
    await waitFor(() =>
      expect(button).not.toHaveAttribute("aria-disabled", "true"),
    );
    act(() => {
      fireEvent.click(button);
    });
    act(() => {
      fireEvent.keyDown(notesBox(), { key: "Escape" });
    });
    await flush();
    expect(prompts()).toHaveLength(0);
    expect(editDialog()).not.toBeNull();
  });

  // Pin: cannot go red in jsdom. Dropping the submit's own `savePending`
  // refusal stays green: query-core 5.108.4 marks the edit pending at the
  // press and the cache read sees it in that render.
  it("j: a second Save press before the edit settles sends it once", async () => {
    const { user } = mount();
    const edit = deferred<void>();
    vi.mocked(forgeReleaseEdit).mockReturnValue(edit.promise);
    await openEdit(user);
    await setNotes(user, "New notes");
    const button = screen.getByRole("button", { name: /^Save$/ });
    await waitFor(() =>
      expect(button).not.toHaveAttribute("aria-disabled", "true"),
    );
    act(() => {
      fireEvent.click(button);
    });
    act(() => {
      fireEvent.click(button);
    });
    await flush();
    await act(async () => edit.resolve());
    await flush();
    expect(forgeReleaseEdit).toHaveBeenCalledTimes(1);
  });

  it("g: a tag switch takes the dialog and its prompt away", async () => {
    const { user, switchTag } = mount();
    await openEdit(user);
    await setNotes(user, "New notes");
    await escapeFromNotes(user);
    await promptTakesFocus();
    switchTag("v2.0.0");
    await waitFor(() => expect(prompts()).toHaveLength(0));
    expect(editDialog()).toBeNull();
  });
});

describe("a tag switch under an open dialog", () => {
  const heading = (name: string) => screen.findByRole("heading", { name });
  const closed = () =>
    waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  /** Both tags read already, so a switch paints the next one at once. */
  async function mountRead(first: string, other: string) {
    const view = mount();
    await heading(first);
    view.switchTag(OTHER_TAG);
    await heading(other);
    view.switchTag(TAG);
    await heading(first);
    return view;
  }
  async function openConfirm(
    user: ReturnType<typeof userEvent.setup>,
    opener: string,
  ) {
    const button = await screen.findByRole("button", { name: opener });
    await waitFor(() =>
      expect(button).not.toHaveAttribute("aria-disabled", "true"),
    );
    await user.click(button);
    const dialog = await screen.findByRole("dialog");
    return within(dialog).getByRole("button", { name: "Delete" });
  }

  it("a Save pressed while the edit dialog animates out writes nothing", async () => {
    const { user, switchTag } = await mountRead("First", "Other");
    const dialog = await openEdit(user);
    await setNotes(user, "New notes");
    const form = dialog.querySelector("form") as HTMLFormElement;
    switchTag(OTHER_TAG);
    expect(form.isConnected, "the closing dialog is still up").toBe(true);
    fireEvent.submit(form);
    await flush();
    expect(forgeReleaseEdit).not.toHaveBeenCalled();
  });

  it("a Save pressed again after a failed one still writes", async () => {
    vi.mocked(forgeReleaseEdit).mockRejectedValueOnce(new Error("boom"));
    const { user } = mount();
    await openEdit(user);
    await setNotes(user, "New notes");
    await save(user);
    await save(user, 2);
    expect(vi.mocked(forgeReleaseEdit).mock.calls.map((c) => c[1])).toEqual([
      TAG,
      TAG,
    ]);
  });

  it("a Delete pressed while the release's confirm animates out deletes nothing", async () => {
    const { user, switchTag } = await mountRead("First", "Other");
    const confirm = await openConfirm(user, "Delete");
    switchTag(OTHER_TAG);
    expect(confirm.isConnected, "the closing dialog is still up").toBe(true);
    fireEvent.click(confirm);
    await flush();
    expect(forgeReleaseDelete).not.toHaveBeenCalled();
  });

  it("the release's confirm deletes the release it was opened on, a failed first try included", async () => {
    vi.mocked(forgeReleaseDelete).mockRejectedValueOnce(new Error("boom"));
    const { user, switchTag } = mount();
    await user.click(await openConfirm(user, "Delete"));
    await closed();
    await user.click(await openConfirm(user, "Delete"));
    await waitFor(() =>
      expect(vi.mocked(forgeReleaseDelete).mock.calls).toEqual([
        [REPO, TAG, false],
        [REPO, TAG, false],
      ]),
    );
    switchTag(OTHER_TAG);
    await heading("Other");
    await closed();
    await user.click(await openConfirm(user, "Delete"));
    await waitFor(() =>
      expect(forgeReleaseDelete).toHaveBeenLastCalledWith(
        REPO,
        OTHER_TAG,
        false,
      ),
    );
  });

  describe("on tags with no release", () => {
    /** Neither tag has a release, so both show the plain tag view. */
    function noReleases() {
      vi.mocked(forgeReleaseView).mockRejectedValue(new Error("not found"));
      vi.mocked(forgeReleaseList).mockResolvedValue([]);
    }

    it("a Delete pressed while the tag's confirm animates out deletes nothing", async () => {
      const view = mount();
      noReleases();
      const { user, switchTag } = view;
      await heading(TAG);
      switchTag(OTHER_TAG);
      await heading(OTHER_TAG);
      switchTag(TAG);
      await heading(TAG);
      const confirm = await openConfirm(user, "Delete tag");
      switchTag(OTHER_TAG);
      expect(confirm.isConnected, "the closing dialog is still up").toBe(true);
      fireEvent.click(confirm);
      await flush();
      expect(gitDeleteLocalTag).not.toHaveBeenCalled();
      expect(deleteTagOnOriginSpy).not.toHaveBeenCalled();
    });

    it("the tag's confirm deletes the tag it was opened on, a failed first try included", async () => {
      vi.mocked(gitDeleteLocalTag).mockRejectedValueOnce(new Error("boom"));
      const { user, switchTag } = mount();
      noReleases();
      await user.click(await openConfirm(user, "Delete tag"));
      await closed();
      await user.click(await openConfirm(user, "Delete tag"));
      await waitFor(() =>
        expect(vi.mocked(gitDeleteLocalTag).mock.calls).toEqual([
          [REPO, TAG],
          [REPO, TAG],
        ]),
      );
      switchTag(OTHER_TAG);
      await heading(OTHER_TAG);
      await closed();
      const confirm = await openConfirm(user, "Delete tag");
      await user.click(
        screen.getByRole("checkbox", { name: /Also delete it from/ }),
      );
      await user.click(confirm);
      await waitFor(() =>
        expect(deleteTagOnOriginSpy).toHaveBeenCalledWith(REPO, OTHER_TAG),
      );
    });
  });
});
