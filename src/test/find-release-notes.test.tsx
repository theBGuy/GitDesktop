// Find in page inside the real New release and Edit release dialogs: the bar over
// the notes in Write and Preview, what Enter and Escape do around it, a
// generation streaming under it, and a reopen. jsdom has no layout: geometry,
// painting and smooth scrolling are checked in the running app.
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
  onTestFinished,
  vi,
} from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { FIND_BAR_GAP } from "@/components/long-form-size";
import { FIND_MIRROR_ATTR, revealRange } from "@/features/find/find-dom";
import {
  getSnapshot,
  resetFindStoreForTests,
  setPainterForTests,
} from "@/features/find/find-store";
import { CreateReleaseDialog } from "@/features/tags/CreateReleaseDialog";
import { TagDetailView } from "@/features/tags/TagDetailView";
import { createAiClient } from "@/lib/ai/client";
import {
  forgeReleaseCreate,
  forgeReleaseEdit,
  forgeReleaseList,
  forgeReleaseView,
  forgeStatus,
  ghReleaseGenerateNotes,
  gitListTags,
} from "@/lib/git/api";
import type { ForgeStatus, ReleaseDetails } from "@/lib/git/types";
import { useHotkeysListener } from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: async (path: string) => path,
}));
vi.mock("@/features/find/highlight-registry", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/find/highlight-registry")
  >()),
  highlightsSupported: () => true,
}));
// The real reveal, with its calls on record.
vi.mock("@/features/find/find-dom", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/features/find/find-dom")>();
  return { ...real, revealRange: vi.fn(real.revealRange) };
});
vi.mock("@/lib/ai/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/client")>()),
  createAiClient: vi.fn(),
}));
// The side reads never answer; the release read, the writes and the generators
// are driven.
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitStatus: vi.fn(() => new Promise(() => undefined)),
  gitWorkingLineStats: vi.fn(() => new Promise(() => undefined)),
  gitBranches: vi.fn(() => new Promise(() => undefined)),
  gitRemoteBranches: vi.fn(() => new Promise(() => undefined)),
  gitRecentCommits: vi.fn(async () => [{ subject: "recent work" }]),
  gitListTags: vi.fn(async () => []),
  readRepoInstructions: vi.fn(async () => null),
  forgeRepoWriteAccess: vi.fn(() => new Promise(() => undefined)),
  forgeStatus: vi.fn(),
  forgeReleaseView: vi.fn(),
  forgeReleaseList: vi.fn(),
  forgeReleaseEdit: vi.fn(),
  forgeReleaseCreate: vi.fn(),
  ghReleaseGenerateNotes: vi.fn(),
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
const TAG = "v1.0.0";
const NOTES = "Sync **zebra** first\nthen a zebra, then more";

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

const RELEASE: ReleaseDetails = {
  tagName: TAG,
  name: "First",
  body: "The published zebra notes.",
  author: "me",
  publishedAt: "2026-11-01T00:00:00Z",
  isDraft: false,
  isPrerelease: false,
  targetCommitish: "main",
  url: `https://github.com/o/r/releases/tag/${TAG}`,
  assets: [],
};

const control = { setOpen: (_open: boolean) => undefined as void };

function NewRelease({ initialTag }: { initialTag?: string }) {
  const [open, setOpen] = useState(true);
  control.setOpen = setOpen;
  return (
    <CreateReleaseDialog
      repoPath={REPO}
      open={open}
      onOpenChange={setOpen}
      initialTag={initialTag}
    />
  );
}

function App({ edit, initialTag }: { edit: boolean; initialTag?: string }) {
  useHotkeysListener();
  return edit ? (
    <TagDetailView repoPath={REPO} tag={TAG} />
  ) : (
    <NewRelease initialTag={initialTag} />
  );
}

function mount(edit: boolean, initialTag?: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <App edit={edit} initialTag={initialTag} />
      <ConfirmDialogHost />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

const DIALOGS = [
  {
    name: "New release",
    title: "Title (optional)",
    submit: /Publish release$/,
    prompt: "Discard this draft?",
    write: () => vi.mocked(forgeReleaseCreate),
    open: async () => mount(false, TAG),
  },
  {
    name: "Edit release",
    title: "Title",
    submit: /Save$/,
    prompt: "Discard your changes?",
    write: () => vi.mocked(forgeReleaseEdit),
    open: async () => {
      const user = mount(true);
      const edit = await screen.findByRole("button", { name: "Edit" });
      await waitFor(() =>
        expect(edit).not.toHaveAttribute("aria-disabled", "true"),
      );
      await user.click(edit);
      return user;
    },
  },
];
type DialogCase = (typeof DIALOGS)[number];
const [NEW, EDIT] = DIALOGS;

const dialog = () => {
  const el = document.querySelector<HTMLElement>(
    '[data-slot="dialog-content"]',
  );
  if (el === null) throw new Error("no dialog");
  return el;
};
const hasDialog = () =>
  document.querySelector('[data-slot="dialog-content"]') !== null;
const inDialog = () => within(dialog());
const button = (name: string | RegExp) =>
  inDialog().getByRole("button", { name, hidden: true });
const titleBox = (d: DialogCase) =>
  d === NEW
    ? inDialog().getByRole<HTMLInputElement>("textbox", { name: d.title })
    : inDialog().getByPlaceholderText<HTMLInputElement>(d.title);
const notesBox = () => {
  const el = dialog().querySelector("textarea");
  if (el === null) throw new Error("no notes");
  return el;
};
const bar = () => screen.queryByRole("search", { hidden: true });
const findField = () =>
  screen.getByRole<HTMLInputElement>("textbox", { name: "Find" });
const count = () => within(bar() as HTMLElement).getByRole("status");
const selected = () =>
  notesBox().value.slice(notesBox().selectionStart, notesBox().selectionEnd);
const prompts = () => screen.queryAllByRole("dialog", { name: /^Discard/ });
const nextFrame = () =>
  act(() => new Promise((r) => requestAnimationFrame(() => r(null))));
const FIND_CHORD = "{Control>}f{/Control}";

const setNotes = (text: string) =>
  fireEvent.change(notesBox(), { target: { value: text } });

/** Opens the dialog on changed notes with find open on `query` from its title. */
async function openWithBar(d: DialogCase, query = "zebra", notes = NOTES) {
  const user = await d.open();
  setNotes(notes);
  act(() => titleBox(d).focus());
  await user.keyboard(FIND_CHORD);
  expect(findField()).toHaveFocus();
  await user.clear(findField());
  await user.type(findField(), query);
  await nextFrame();
  return user;
}

beforeEach(() => {
  vi.clearAllMocks();
  useConfirm.setState({ request: null, requestHold: null });
  useUiStore.setState({ repoPath: REPO, selectedTag: { tag: TAG } });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue(github);
  vi.mocked(forgeReleaseView).mockResolvedValue(RELEASE);
  vi.mocked(forgeReleaseList).mockResolvedValue([
    {
      tagName: TAG,
      name: RELEASE.name,
      isDraft: false,
      isPrerelease: false,
      isLatest: true,
      publishedAt: RELEASE.publishedAt,
    },
  ]);
  vi.mocked(forgeReleaseCreate).mockReset();
  vi.mocked(forgeReleaseEdit).mockReset();
  vi.mocked(ghReleaseGenerateNotes).mockReset();
  Element.prototype.scrollIntoView = vi.fn();
  setPainterForTests(() => ({
    paint: () => undefined,
    clear: () => undefined,
  }));
});

afterEach(() => {
  useConfirm.getState().answer(false);
  resetFindStoreForTests();
  setPainterForTests(null);
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe.each(DIALOGS)("find in the notes of $name", (d) => {
  it("opens above the fields, counts the notes alone, steps, and selects the match on close", async () => {
    const user = await d.open();
    fireEvent.change(titleBox(d), { target: { value: "zebra title" } });
    setNotes(NOTES);
    act(() => button("Cancel").focus());
    await user.keyboard(FIND_CHORD);
    expect(findField()).toHaveFocus();
    await user.type(findField(), "zebra");
    await nextFrame();
    expect(count()).toHaveTextContent("1 of 2");
    const scroller = titleBox(d).closest(".overflow-y-auto") as HTMLElement;
    expect(scroller).toContainElement(notesBox());
    expect(scroller).not.toContainElement(findField());
    expect(scroller).toHaveClass(FIND_BAR_GAP);
    await user.keyboard("{Enter}");
    expect(count()).toHaveTextContent("2 of 2");
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
    expect(scroller).not.toHaveClass(FIND_BAR_GAP);
    expect(notesBox()).toHaveFocus();
    expect(selected()).toBe("zebra");
    expect(notesBox().selectionStart).toBe(NOTES.lastIndexOf("zebra"));
    expect(prompts()).toHaveLength(0);
  });

  it("the close button selects the match too", async () => {
    const user = await openWithBar(d);
    await user.click(button("Close find"));
    expect(bar()).toBeNull();
    expect(notesBox()).toHaveFocus();
    expect(selected()).toBe("zebra");
  });

  it("opens nothing over empty notes", async () => {
    const user = await d.open();
    setNotes("  \n");
    act(() => titleBox(d).focus());
    await user.keyboard(FIND_CHORD);
    expect(bar()).toBeNull();
    expect(titleBox(d)).toHaveFocus();
  });

  it("nothing pressed in the bar submits the form", async () => {
    d.write().mockReturnValue(new Promise(() => undefined) as never);
    const user = await openWithBar(d);
    const submits = vi.fn((e: Event) => e.preventDefault());
    const form = titleBox(d).closest("form") as HTMLFormElement;
    form.addEventListener("submit", submits, true);
    for (const keys of [
      "{Enter}",
      "{Shift>}{Enter}{/Shift}",
      "{Control>}{Enter}{/Control}",
    ]) {
      act(() => findField().focus());
      await user.keyboard(keys);
      expect(bar()).not.toBeNull();
    }
    for (const name of [
      "Match case",
      "Match whole word",
      "Previous match",
      "Next match",
    ]) {
      await user.click(button(name));
      act(() => button(name).focus());
      await user.keyboard("{Enter} ");
    }
    await user.click(button("Close find"));
    expect(bar()).toBeNull();
    expect(submits).not.toHaveBeenCalled();
    expect(d.write()).not.toHaveBeenCalled();
    // Control: Enter in the title submits, so the presses above could have.
    form.removeEventListener("submit", submits, true);
    act(() => titleBox(d).focus());
    await user.keyboard("{Enter}");
    await waitFor(() => expect(d.write()).toHaveBeenCalledTimes(1));
  });

  it.each([
    ["Title, with no match", "absent", false],
    ["Title, in Preview", "zebra", true],
  ])(
    "an Enter held on Close find never submits from %s; a fresh one does",
    async (_, query, preview) => {
      d.write().mockReturnValue(new Promise(() => undefined) as never);
      const user = await openWithBar(d, query);
      if (preview) {
        await user.click(button("Preview"));
        await nextFrame();
        expect(count()).toHaveTextContent("1 of 2");
      }
      const submits = vi.fn();
      const form = titleBox(d).closest("form") as HTMLFormElement;
      form.addEventListener("submit", submits, true);
      act(() => button("Close find").focus());
      await user.keyboard("{Enter>5/}");
      expect(bar()).toBeNull();
      expect(titleBox(d)).toHaveFocus();
      expect(submits).not.toHaveBeenCalled();
      expect(d.write()).not.toHaveBeenCalled();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(d.write()).toHaveBeenCalledTimes(1));
    },
  );

  it("an Enter held on Close find leaves the selected match alone; a fresh one types over it", async () => {
    const user = await openWithBar(d);
    act(() => button("Close find").focus());
    await user.keyboard("{Enter>5/}");
    expect(bar()).toBeNull();
    expect(notesBox()).toHaveFocus();
    expect(notesBox()).toHaveValue(NOTES);
    expect(selected()).toBe("zebra");
    await user.keyboard("{Enter}");
    expect(notesBox()).toHaveValue(NOTES.replace("zebra", "\n"));
    expect(d.write()).not.toHaveBeenCalled();
  });

  it("keeps an Enter with any modifier in the find field from the form, and only that", async () => {
    const user = await openWithBar(d);
    const prevented: boolean[] = [];
    const listen = (e: KeyboardEvent) => {
      if (e.key === "Enter") prevented.push(e.defaultPrevented);
    };
    window.addEventListener("keydown", listen);
    onTestFinished(() => window.removeEventListener("keydown", listen));
    const chords = [
      "{Alt>}{Enter}{/Alt}",
      "{Control>}{Enter}{/Control}",
      "{Meta>}{Enter}{/Meta}",
      "{Shift>}{Enter}{/Shift}",
      "{Control>}{Shift>}{Enter}{/Shift}{/Control}",
      "{AltGraph>}{Enter}{/AltGraph}",
    ];
    const pressAllOn = async (el: HTMLElement) => {
      prevented.length = 0;
      act(() => el.focus());
      for (const chord of chords) await user.keyboard(chord);
      return [...prevented];
    };
    expect(await pressAllOn(findField())).toEqual(chords.map(() => true));
    // A button's Enter is its click.
    const next = button("Next match");
    expect(await pressAllOn(next)).toEqual(chords.map(() => false));
    const before = count().textContent;
    await user.keyboard("{Enter}");
    expect(count().textContent).not.toBe(before);
    // The input method's own Enter stays with it.
    expect(fireEvent.keyDown(findField(), { key: "Enter", keyCode: 229 })).toBe(
      true,
    );
    expect(bar()).not.toBeNull();
  });

  it.each<[string, () => HTMLElement]>([
    ["Cancel", () => button("Cancel")],
    ["the submit button", () => button(d.submit)],
    ["the corner X", () => button("Close")],
    ["the popup itself", dialog],
    ["the title", () => titleBox(d)],
    ["the notes", notesBox],
    ["a toolbar button", () => button(/^Bold/)],
    ["the Preview tab", () => button("Preview")],
  ])(
    "Escape from %s closes only the bar and moves no focus; the next press asks",
    async (_, target) => {
      const user = await openWithBar(d);
      const from = target();
      act(() => from.focus());
      expect(from).toHaveFocus();
      notesBox().setSelectionRange(3, 3);
      const ask = vi.spyOn(useConfirm.getState(), "ask");
      await user.keyboard("{Escape}");
      expect(bar()).toBeNull();
      expect(hasDialog()).toBe(true);
      expect(ask).not.toHaveBeenCalled();
      expect(from).toHaveFocus();
      expect(notesBox().selectionStart).toBe(3);
      expect(notesBox().selectionEnd).toBe(3);
      ask.mockRestore();
      await user.keyboard("{Escape}");
      await screen.findByRole("dialog", { name: d.prompt });
    },
  );

  it.each<[string, () => HTMLElement]>([
    ["the find field", findField],
    ["the notes", notesBox],
    ["Cancel", () => button("Cancel")],
  ])(
    "an Escape held in %s closes the bar alone; a fresh one asks",
    async (_, target) => {
      const user = await openWithBar(d);
      act(() => target().focus());
      const ask = vi.spyOn(useConfirm.getState(), "ask");
      await user.keyboard("{Escape>5/}");
      expect(bar()).toBeNull();
      expect(hasDialog()).toBe(true);
      expect(ask).not.toHaveBeenCalled();
      ask.mockRestore();
      await user.keyboard("{Escape}");
      await screen.findByRole("dialog", { name: d.prompt });
    },
  );

  it("with no bar open, a held Escape closes an unedited dialog", async () => {
    const user = await d.open();
    act(() => titleBox(d).focus());
    await user.keyboard("{Escape>5/}");
    await waitFor(() => expect(hasDialog()).toBe(false));
    expect(prompts()).toHaveLength(0);
  });

  it("Escape in the prompt above the dialog leaves the bar open", async () => {
    const user = await openWithBar(d);
    await user.click(button("Cancel"));
    const prompt = await screen.findByRole("dialog", { name: d.prompt });
    await waitFor(() =>
      expect(prompt).toContainElement(document.activeElement as HTMLElement),
    );
    await user.keyboard("{Escape}");
    await waitFor(() => expect(prompts()).toHaveLength(0));
    expect(bar()).not.toBeNull();
  });

  it("counts the shown pane across Write and Preview, and never unmounts the textarea", async () => {
    const user = await openWithBar(d, "**");
    const box = notesBox();
    expect(count()).toHaveTextContent("1 of 2");
    await user.click(button("Preview"));
    await nextFrame();
    expect(bar()).not.toBeNull();
    expect(count()).toHaveTextContent("No matches");
    expect(notesBox()).toBe(box);
    expect(box.closest("[hidden]")).not.toBeNull();
    // Both words are in the rendering, one of them bold.
    fireEvent.change(findField(), { target: { value: "zebra" } });
    expect(count()).toHaveTextContent("1 of 2");
    // Nothing to select in a rendering: the opener takes focus back.
    act(() => findField().focus());
    await user.keyboard("{Escape}");
    expect(titleBox(d)).toHaveFocus();
    expect(selected()).toBe("");
    await user.click(button("Write"));
    expect(notesBox()).toBe(box);
    expect(box.closest("[hidden]")).toBeNull();
    await user.keyboard(FIND_CHORD);
    fireEvent.change(findField(), { target: { value: "**" } });
    expect(count()).toHaveTextContent("1 of 2");
  });

  it("a close in Preview whose opener is hidden lands on the pane", async () => {
    const user = await d.open();
    setNotes(NOTES);
    act(() => notesBox().focus());
    await user.keyboard(FIND_CHORD);
    await user.type(findField(), "zebra");
    await user.click(button("Preview"));
    await nextFrame();
    act(() => findField().focus());
    const pane = titleBox(d).closest(".overflow-y-auto")?.parentElement;
    expect(pane).toContainElement(bar());
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
    expect(pane).toHaveFocus();
  });

  it("works while the write runs: the match is selected, typing changes nothing", async () => {
    d.write().mockReturnValue(new Promise(() => undefined) as never);
    const user = await openWithBar(d);
    await user.click(button(d.submit));
    await waitFor(() => expect(d.write()).toHaveBeenCalledTimes(1));
    expect(notesBox()).toHaveAttribute("readonly");
    act(() => findField().focus());
    await user.keyboard("{Escape}");
    expect(notesBox()).toHaveFocus();
    expect(selected()).toBe("zebra");
    await user.keyboard("typed");
    expect(notesBox()).toHaveValue(NOTES);
  });
});

describe("Escape in the tag fields of a New release", () => {
  const TYPED = "v2.0.0";
  const OLDER = "v0.9.0";
  const tagBox = () =>
    inDialog().getByRole<HTMLInputElement>("combobox", {
      name: "Tag",
      hidden: true,
    });
  const previousBox = () =>
    inDialog().getByPlaceholderText<HTMLInputElement>("Automatic");
  const list = () => screen.queryByRole("listbox");
  type User = ReturnType<typeof mount>;

  /** The empty dialog, in a repository with two tags. */
  async function openEmpty() {
    vi.mocked(gitListTags).mockResolvedValue(
      [TAG, OLDER].map((name) => ({ name })) as never,
    );
    onTestFinished(() => void vi.mocked(gitListTags).mockResolvedValue([]));
    const user = mount(false);
    await waitFor(() => expect(previousBox()).toBeInTheDocument());
    return user;
  }

  /** The dialog with a new tag, an older previous tag and notes filled in. */
  async function openFilled() {
    const user = await openEmpty();
    for (const [field, text] of [
      [tagBox, TYPED],
      [previousBox, OLDER],
    ] as const) {
      await user.clear(field());
      await user.type(field(), text);
      expect(list()).not.toBeNull();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(list()).toBeNull());
      expect(field()).toHaveValue(text);
    }
    setNotes(NOTES);
    return user;
  }

  async function findFrom(user: User, from: HTMLElement, query: string) {
    act(() => from.focus());
    await user.keyboard(FIND_CHORD);
    expect(findField()).toHaveFocus();
    await user.type(findField(), query);
    await nextFrame();
  }

  const FIELDS: [string, () => HTMLInputElement, string][] = [
    ["Tag", tagBox, TYPED],
    ["Previous tag", previousBox, OLDER],
  ];

  describe.each(FIELDS)("%s", (_, field, text) => {
    it("closes only the bar and keeps the text", async () => {
      const user = await openFilled();
      await findFrom(user, titleBox(NEW), "zebra");
      act(() => field().focus());
      await user.keyboard("{Escape}");
      expect(bar()).toBeNull();
      expect(field()).toHaveValue(text);
      expect(field()).toHaveFocus();
      expect(prompts()).toHaveLength(0);
    });

    it("with no bar open, keeps the text and reaches the dialog, which asks", async () => {
      const user = await openFilled();
      act(() => field().focus());
      await user.keyboard("{Escape}");
      await screen.findByRole("dialog", { name: NEW.prompt });
      expect(field()).toHaveValue(text);
    });

    it("with its list open, closes the list first, then the bar", async () => {
      const user = await openFilled();
      await findFrom(user, titleBox(NEW), "zebra");
      await user.click(field());
      expect(list()).not.toBeNull();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(list()).toBeNull());
      expect(bar()).not.toBeNull();
      expect(field()).toHaveValue(text);
      await user.keyboard("{Escape}");
      expect(bar()).toBeNull();
      expect(field()).toHaveValue(text);
      expect(prompts()).toHaveLength(0);
    });

    it("held in the find field with no match, returns focus to it and keeps its text", async () => {
      const user = await openFilled();
      await findFrom(user, field(), "absent");
      expect(count()).toHaveTextContent("No matches");
      const ask = vi.spyOn(useConfirm.getState(), "ask");
      await user.keyboard("{Escape>5/}");
      expect(bar()).toBeNull();
      expect(field()).toHaveFocus();
      expect(field()).toHaveValue(text);
      expect(hasDialog()).toBe(true);
      expect(ask).not.toHaveBeenCalled();
      ask.mockRestore();
    });

    it("still empties by deleting, and takes a tag picked from its list", async () => {
      const user = await openFilled();
      await user.clear(field());
      expect(field()).toHaveValue("");
      await user.click(field());
      await user.click(await screen.findByRole("option", { name: TAG }));
      expect(field()).toHaveValue(TAG);
    });
  });

  // Only the title and the notes count as a draft.
  it("with only a tag typed, closes the list first, then the dialog without asking", async () => {
    const user = await openEmpty();
    const ask = vi.spyOn(useConfirm.getState(), "ask");
    await user.type(tagBox(), TYPED);
    expect(list()).not.toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(list()).toBeNull());
    expect(tagBox()).toHaveValue(TYPED);
    expect(hasDialog()).toBe(true);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(hasDialog()).toBe(false));
    expect(ask).not.toHaveBeenCalled();
    ask.mockRestore();
  });
});

// New release has no such case: notes to search are an edit there, and the
// guard vetoes a repeat over one.
describe("an unedited Edit release", () => {
  it.each<[string, () => HTMLElement]>([
    ["the find field", findField],
    ["the notes", notesBox],
    ["Cancel", () => button("Cancel")],
  ])(
    "an Escape held in %s closes the bar alone; a fresh one closes the dialog",
    async (_, target) => {
      const user = await EDIT.open();
      act(() => titleBox(EDIT).focus());
      await user.keyboard(FIND_CHORD);
      await user.type(findField(), "zebra");
      await nextFrame();
      expect(count()).toHaveTextContent("1 of 1");
      act(() => target().focus());
      await user.keyboard("{Escape>5/}");
      expect(bar()).toBeNull();
      // Gives a close the time to unmount the popup.
      await act(() => new Promise((r) => setTimeout(r, 50)));
      expect(hasDialog()).toBe(true);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(hasDialog()).toBe(false));
      expect(prompts()).toHaveLength(0);
    },
  );
});

describe("the page beneath", () => {
  it("stays out of it: only the dialog's bar opens, and nothing is logged", async () => {
    const error = vi.spyOn(console, "error");
    onTestFinished(() => error.mockRestore());
    const user = await openWithBar(EDIT);
    expect(screen.getAllByRole("search", { hidden: true })).toHaveLength(1);
    expect(dialog()).toContainElement(bar());
    // The page's own notes hold the word once, the draft twice.
    expect(count()).toHaveTextContent("1 of 2");
    expect(error).not.toHaveBeenCalled();
    setNotes(RELEASE.body);
    fireEvent.change(titleBox(EDIT), { target: { value: "First" } });
    await user.click(button("Cancel"));
    await waitFor(() => expect(hasDialog()).toBe(false));
    await user.keyboard(FIND_CHORD);
    expect(bar()).not.toBeNull();
    expect(count()).toHaveTextContent("1 of 1");
  });
});

/** A stream the test feeds a chunk at a time. */
function feedStream() {
  let wake: () => void = () => undefined;
  const queue: (string | null)[] = [];
  vi.mocked(createAiClient).mockResolvedValue({
    stream: () =>
      (async function* () {
        for (;;) {
          while (queue.length === 0)
            await new Promise<void>((r) => {
              wake = r;
            });
          const next = queue.shift();
          if (next == null) return;
          yield next;
        }
      })(),
    testConnection: async () => ({ ok: true }),
  } as never);
  const push = async (chunk: string | null) => {
    await act(async () => {
      queue.push(chunk);
      wake();
      await new Promise((r) => setTimeout(r, 0));
    });
    await nextFrame();
  };
  return { chunk: (text: string) => push(text), end: () => push(null) };
}

describe("a generation under the open bar", () => {
  async function startAi() {
    vi.mocked(ghReleaseGenerateNotes).mockResolvedValue({
      name: "",
      body: "source",
    });
    const stream = feedStream();
    const user = await openWithBar(NEW);
    await user.keyboard("{Enter}");
    expect(count()).toHaveTextContent("2 of 2");
    await waitFor(() => expect(forgeStatus).toHaveBeenCalled());
    await user.keyboard("{Control>}g{/Control}");
    await waitFor(() => expect(createAiClient).toHaveBeenCalled());
    await nextFrame();
    expect(notesBox()).toHaveValue("");
    return { user, stream };
  }

  it("the count follows, focus stays in the find field, nothing scrolls, and a close selects the match", async () => {
    const { user, stream } = await startAi();
    expect(bar()).not.toBeNull();
    expect(count()).toHaveTextContent("No matches");
    vi.mocked(revealRange).mockClear();
    const select = vi.spyOn(notesBox(), "setSelectionRange");
    await stream.chunk("A zebra");
    expect(count()).toHaveTextContent("1 of 1");
    await stream.chunk(" and a zebra");
    expect(count()).toHaveTextContent("1 of 2");
    expect(revealRange).not.toHaveBeenCalled();
    // Control: a step reveals.
    await user.keyboard("{Enter}");
    expect(revealRange).toHaveBeenCalled();
    vi.mocked(revealRange).mockClear();
    await stream.chunk(" or zebra");
    expect(count()).toHaveTextContent("2 of 3");
    expect(findField()).toHaveFocus();
    expect(select).not.toHaveBeenCalled();
    expect(revealRange).not.toHaveBeenCalled();
    expect(notesBox()).not.toHaveAttribute("readonly");

    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
    expect(notesBox()).toHaveFocus();
    expect(selected()).toBe("zebra");
    expect(notesBox().selectionStart).toBe("A zebra and a ".length);
    await stream.chunk(" at last");
    await stream.end();
    expect(notesBox()).toHaveValue("A zebra and a zebra or zebra at last");
    expect(notesBox()).toHaveFocus();
  });

  it("a run kept across a close reopens on its notes with the bar closed", async () => {
    const { stream } = await startAi();
    await stream.chunk("A zebra");
    act(() => control.setOpen(false));
    await waitFor(() => expect(hasDialog()).toBe(false));
    await stream.chunk(" more");
    await stream.end();
    act(() => control.setOpen(true));
    await waitFor(() => expect(hasDialog()).toBe(true));
    expect(notesBox()).toHaveValue("A zebra more");
    expect(bar()).toBeNull();
    expect(getSnapshot().openOn).toBeNull();
  });

  it("From GitHub flips to Preview: the bar stays and counts the rendering", async () => {
    vi.mocked(ghReleaseGenerateNotes).mockResolvedValue({
      name: "",
      body: "One **zebra** <!-- zebra -->",
    });
    const user = await openWithBar(NEW);
    await user.click(button("Generate notes"));
    await user.click(
      await screen.findByRole("menuitem", { name: /From GitHub/ }),
    );
    await waitFor(() =>
      expect(button("Preview")).toHaveAttribute("aria-pressed", "true"),
    );
    await nextFrame();
    expect(bar()).not.toBeNull();
    expect(count()).toHaveTextContent("1 of 1");
  });
});

describe("a reopened New release", () => {
  it("starts with the bar closed, also inside its exit animation", async () => {
    await openWithBar(NEW);
    let release: () => void = () => undefined;
    const finished = new Promise<void>((r) => {
      release = r;
    });
    const spy = vi
      .spyOn(Element.prototype, "getAnimations")
      .mockReturnValue([{ finished } as unknown as Animation]);
    onTestFinished(() => spy.mockRestore());
    const popup = dialog();
    act(() => control.setOpen(false));
    expect(bar()).toBeNull();
    act(() => control.setOpen(true));
    // Control: the same popup, so nothing was reset by an unmount.
    expect(dialog()).toBe(popup);
    expect(bar()).toBeNull();
    expect(getSnapshot().openOn).toBeNull();
    await act(async () => {
      spy.mockRestore();
      release();
      await finished;
    });
  });
});

describe("the notes' copy", () => {
  it("is hidden from assistive tech and session capture, and shares the notes' font", async () => {
    await NEW.open();
    const mirror = notesBox().previousElementSibling;
    expect(mirror).toHaveAttribute(FIND_MIRROR_ATTR);
    expect(mirror).toHaveAttribute("aria-hidden", "true");
    expect(mirror).toHaveClass("ph-no-capture", "font-mono");
    expect(notesBox()).toHaveClass("font-mono");
  });
});
