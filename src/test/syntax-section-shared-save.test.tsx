// Settings > Syntax, "This repository": each change writes .gitdesktop/syntax.json at once, so
// typed text stays until that write is through, and a late answer touches only its own form.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { open as openFilePicker } from "@tauri-apps/plugin-dialog";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { diffLang } from "@/features/diff/diff-lang";
import { SyntaxSection } from "@/features/settings/SyntaxSection";
import { settingsFormOpts } from "@/features/settings/settings-form";
import { useAppForm } from "@/lib/form";
import { readRepoSyntax, readTextFile, writeRepoSyntax } from "@/lib/git/api";
import { useUiStore } from "@/lib/stores/ui";
import { useSaveSharedSyntax } from "@/lib/syntax/queries";
import {
  EMPTY_SYNTAX,
  loadSharedSyntax,
  mergeSyntax,
  type SyntaxConfig,
  saveSharedSyntax,
} from "@/lib/syntax/store";
import { toastError } from "@/lib/toast";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  readRepoSyntax: vi.fn(),
  readTextFile: vi.fn(),
  writeRepoSyntax: vi.fn(),
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));

// The language picker lists every grammar, which jsdom takes long over on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

const REFUSED = new Error("The file is a link out of the repository.");
/** Each repository's file, by the repository's path. */
let disk: Record<string, string>;
/** The answers of the writes that still run, oldest first. */
let running: { land: () => void; refuse: () => void }[];
let draft: () => typeof settingsFormOpts.defaultValues;
/** Puts a personal config into the Settings draft, as if it had been saved so. */
let fillDraft: (config: SyntaxConfig) => void;

beforeEach(() => {
  disk = {};
  running = [];
  for (const mock of [toastError, toast.success, openFilePicker, readTextFile])
    vi.mocked(mock).mockReset();
  vi.mocked(readRepoSyntax).mockImplementation(
    async (repo) => disk[repo] ?? null,
  );
  vi.mocked(writeRepoSyntax)
    .mockReset()
    .mockImplementation(
      (repo, contents) =>
        new Promise<void>((resolve, reject) => {
          running.push({
            land: () => {
              disk[repo] = contents;
              resolve();
            },
            refuse: () => reject(REFUSED),
          });
        }),
    );
  useUiStore.setState({ repoPath: "/repo", repoName: "repo" });
});

function Host() {
  const form = useAppForm(settingsFormOpts);
  draft = () => form.state.values;
  fillDraft = ({ syntaxMap, customLanguages }) => {
    form.setFieldValue("syntaxMap", syntaxMap);
    form.setFieldValue("customLanguages", customLanguages);
  };
  return <SyntaxSection form={form} />;
}

async function show(
  scope: "Just me" | "This repository",
  client = new QueryClient(),
) {
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={client}>
      <Host />
    </QueryClientProvider>,
  );
  await user.click(screen.getByRole("button", { name: scope }));
  return user;
}

const answer = (how: "land" | "refuse") =>
  act(async () => {
    running.shift()?.[how]();
    // The answer, the re-read after it and react-query's batched notices.
    await new Promise((r) => setTimeout(r, 20));
  });

type User = ReturnType<typeof userEvent.setup>;
async function typeLanguage(user: User, name: string) {
  await user.click(screen.getByRole("button", { name: "Add custom language" }));
  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByLabelText("Name"), name);
  await user.type(within(dialog).getByLabelText("Keywords"), "fn let");
}
const saveButton = () => screen.getByRole("button", { name: /Add language$/ });
const nameField = () => screen.getByLabelText("Name");

async function pickLanguage(user: User, picker: HTMLElement, id: string) {
  await user.click(picker);
  fireEvent.change(await screen.findByPlaceholderText("Search languages…"), {
    target: { value: id },
  });
  await user.click(
    screen.getAllByRole("button", {
      name: new RegExp(`^${id}\\s*${id}$`, "i"),
    })[0],
  );
}
async function typeMapping(user: User) {
  await user.type(screen.getByLabelText("File extension"), "dbj");
  const picker = screen.getByRole("button", { name: "Pick a language" });
  await pickLanguage(user, picker, "javascript");
}
const onDisk = (repo = "/repo") => JSON.parse(disk[repo]) as SyntaxConfig;
const NIP = {
  id: "nip",
  name: "Nip",
  keywords: "fn",
  lineComment: "",
  blockCommentStart: "",
  blockCommentEnd: "",
  stringDelimiters: "",
  caseInsensitive: false,
};
/** The file as another program or an earlier session left it. */
const leaveOnDisk = (config: Partial<SyntaxConfig>, repo = "/repo") => {
  disk[repo] = JSON.stringify({
    syntaxMap: {},
    customLanguages: [],
    ...config,
  });
};
const extension = () => screen.getByLabelText("File extension");
const addButton = () => screen.getByRole("button", { name: "Add" });

describe("a custom language for the repository", () => {
  it("stays in its dialog when the save is refused, and closes once one lands", async () => {
    const user = await show("This repository");
    await typeLanguage(user, "Nip");
    await user.click(saveButton());
    await answer("refuse");

    expect(vi.mocked(toastError).mock.calls).toEqual([[REFUSED]]);
    expect(nameField()).toHaveValue("Nip");
    expect(screen.getByLabelText("Keywords")).toHaveValue("fn let");

    await user.click(saveButton());
    await answer("land");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Edit Nip" })).toBeVisible();
  });

  it("holds Save with its focus while the write runs, and writes once", async () => {
    const user = await show("This repository");
    await typeLanguage(user, "Nip");
    const save = saveButton();
    await user.click(save);

    expect(saveButton()).toBe(save);
    expect(save).toHaveFocus();
    expect(save).toHaveAttribute("aria-disabled", "true");
    expect(save).toHaveAccessibleDescription("Saving…");
    expect(within(save).getByRole("status")).toBeInTheDocument();
    await user.keyboard("{Enter}");
    fireEvent.click(save);
    expect(writeRepoSyntax).toHaveBeenCalledTimes(1);

    await answer("refuse");
    expect(save).toHaveFocus();
    expect(save).not.toHaveAttribute("aria-disabled", "true");
    // An Enter still down from the press is no second try.
    expect(fireEvent.keyDown(save, { key: "Enter", repeat: true })).toBe(false);
  });

  it("leaves a dialog opened after Escape alone when the first save lands", async () => {
    const user = await show("This repository");
    await typeLanguage(user, "Nip");
    await user.click(saveButton());
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();

    await typeLanguage(user, "Second");
    // Save is held while a write runs.
    await user.click(saveButton());
    expect(writeRepoSyntax).toHaveBeenCalledTimes(1);
    await answer("land");
    expect(nameField()).toHaveValue("Second");

    await user.click(saveButton());
    await answer("land");
    expect(screen.queryByRole("dialog")).toBeNull();
    const names = onDisk().customLanguages.map((l) => l.name);
    expect(names).toEqual(["Nip", "Second"]);
  });

  it("leaves the dialog alone when another repository shows by then", async () => {
    const user = await show("This repository");
    await typeLanguage(user, "Nip");
    await user.click(saveButton());
    act(() =>
      useUiStore.setState((s) => ({
        repoPath: "/other",
        repoVisit: s.repoVisit + 1,
      })),
    );
    await answer("land");
    expect(nameField()).toHaveValue("Nip");
  });
});

describe("the language dialog while its own save runs", () => {
  const LINE_COMMENT = JSON.stringify({ comments: { lineComment: "//" } });
  const lineComment = () => screen.getByLabelText("Line");
  const importButtons = () =>
    screen.getAllByRole("button", { name: "Choose file…" });

  it("changes nothing, keeps the focus on Save, and unlocks on a refusal", async () => {
    leaveOnDisk({
      customLanguages: [{ ...NIP, tmGrammar: { scopeName: "source.nip" } }],
    });
    const user = await show("This repository");
    await user.click(await screen.findByRole("button", { name: "Edit Nip" }));
    const form = within(await screen.findByRole("dialog"));
    const texts = form.getAllByRole("textbox");
    expect(texts).toHaveLength(6);
    await user.type(form.getByLabelText("Keywords"), " let");
    const before = texts.map((el) => (el as HTMLInputElement).value);
    const save = form.getByRole("button", { name: "Save language" });
    await user.click(save);
    expect(writeRepoSyntax).toHaveBeenCalledTimes(1);
    expect(save).toHaveFocus();
    await user.keyboard("x");

    const held = [
      ...importButtons(),
      form.getByRole("button", { name: "Remove grammar" }),
      form.getByRole("switch"),
    ];
    expect(held).toHaveLength(4);
    for (const el of texts) await user.type(el, "x");
    for (const el of held) {
      expect(el).toHaveAttribute("aria-disabled", "true");
      expect(el).toHaveAccessibleDescription("Saving…");
      fireEvent.click(el);
    }
    expect(texts.map((el) => (el as HTMLInputElement).value)).toEqual(before);
    expect(openFilePicker).not.toHaveBeenCalled();
    expect(form.getByRole("switch")).not.toBeChecked();
    expect(form.getByText(/Full TextMate grammar loaded/)).toBeInTheDocument();

    await answer("refuse");
    expect(texts.map((el) => (el as HTMLInputElement).value)).toEqual(before);
    for (const el of texts) {
      await user.type(el, "x");
      expect((el as HTMLInputElement).value).toMatch(/x$/);
    }
    await user.click(form.getByRole("switch"));
    expect(form.getByRole("switch")).toBeChecked();
    await user.click(form.getByRole("button", { name: "Remove grammar" }));
    expect(form.queryByText(/Full TextMate grammar loaded/)).toBeNull();
    for (const el of importButtons()) await user.click(el);
    expect(openFilePicker).toHaveBeenCalledTimes(2);
  });

  it("still closes on Cancel", async () => {
    const user = await show("This repository");
    await typeLanguage(user, "Nip");
    await user.click(saveButton());
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("drops an import that was started before Save", async () => {
    const user = await show("This repository");
    await typeLanguage(user, "Nip");
    let read: (text: string) => void = () => undefined;
    vi.mocked(openFilePicker).mockResolvedValue("C:/nip.json");
    vi.mocked(readTextFile).mockImplementation(
      () =>
        new Promise((resolve) => {
          read = resolve;
        }),
    );
    await user.click(importButtons()[0]);
    await user.click(saveButton());
    await act(async () => read(LINE_COMMENT));
    expect(lineComment()).toHaveValue("");
    expect(importButtons()).toHaveLength(2);
    expect(toast.success).not.toHaveBeenCalled();

    await answer("refuse");
    expect(lineComment()).toHaveValue("");
    await user.click(importButtons()[0]);
    await act(async () => read(LINE_COMMENT));
    expect(lineComment()).toHaveValue("//");
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it("stays open to edits while only another write runs", async () => {
    const user = await show("This repository");
    await typeMapping(user);
    await user.click(addButton());
    await typeLanguage(user, "Nip");
    expect(nameField()).toHaveValue("Nip");
    expect(saveButton()).toHaveAttribute("aria-disabled", "true");
    await user.click(screen.getByRole("switch"));
    expect(screen.getByRole("switch")).toBeChecked();
    for (const el of importButtons()) await user.click(el);
    expect(openFilePicker).toHaveBeenCalledTimes(2);
  });
});

describe("an extension mapping for the repository", () => {
  it("keeps its fields when the save is refused, and empties them once one lands", async () => {
    const user = await show("This repository");
    await typeMapping(user);
    const add = addButton();
    await user.click(add);
    expect(add).toHaveFocus();
    expect(add).toHaveAccessibleDescription("Saving…");
    expect(within(add).getByRole("status")).toBeInTheDocument();
    fireEvent.click(add);
    fireEvent.keyDown(extension(), { key: "Enter" });
    expect(writeRepoSyntax).toHaveBeenCalledTimes(1);
    await answer("refuse");

    expect(vi.mocked(toastError).mock.calls).toEqual([[REFUSED]]);
    expect(extension()).toHaveValue("dbj");
    expect(
      screen.queryByRole("button", { name: "Pick a language" }),
    ).toBeNull();

    await user.click(add);
    await answer("land");
    expect(extension()).toHaveValue("");
    // Add is off over empty fields, so its focus moves to the first of them.
    expect(extension()).toHaveFocus();
    expect(
      screen.getByRole("button", { name: "Remove .dbj mapping" }),
    ).toBeVisible();
  });

  it("leaves fields that changed meanwhile as they are", async () => {
    const user = await show("This repository");
    await typeMapping(user);
    await user.click(addButton());
    await user.type(extension(), "x");
    await answer("land");
    expect(extension()).toHaveValue("dbjx");
  });

  it("leaves the fields as they are under the other scope", async () => {
    const user = await show("This repository");
    await typeMapping(user);
    await user.click(addButton());
    await user.click(screen.getByRole("button", { name: "Just me" }));
    await answer("land");
    expect(extension()).toHaveValue("dbj");
  });
});

describe("two changes to the repository's file at once", () => {
  it("keeps an Add and what a row's picker set", async () => {
    leaveOnDisk({ syntaxMap: { nim: "python" } });
    const user = await show("This repository");
    const row = await screen.findByRole("button", { name: /python/i });
    await typeMapping(user);
    await user.click(addButton());
    await pickLanguage(user, row, "ruby");
    expect(writeRepoSyntax).toHaveBeenCalledTimes(1);
    await answer("land");
    expect(writeRepoSyntax).toHaveBeenCalledTimes(2);
    await answer("land");
    expect(onDisk().syntaxMap).toEqual({ nim: "ruby", dbj: "javascript" });
  });

  it("keeps an Add and what a remove button took away", async () => {
    leaveOnDisk({
      syntaxMap: { nim: "python", nip: "nip" },
      customLanguages: [NIP],
    });
    const user = await show("This repository");
    await screen.findByRole("button", { name: "Edit Nip" });
    await typeMapping(user);
    await user.click(addButton());
    await user.click(
      screen.getByRole("button", { name: "Remove .nim mapping" }),
    );
    await user.click(screen.getByRole("button", { name: "Remove Nip" }));
    for (let i = 0; i < 3; i += 1) await answer("land");
    expect(onDisk()).toEqual({
      syntaxMap: { dbj: "javascript" },
      customLanguages: [],
    });
  });

  it("writes the second from the file as it is when the first is refused", async () => {
    leaveOnDisk({ syntaxMap: { nim: "python", old: "python" } });
    const user = await show("This repository");
    await screen.findByRole("button", { name: "Remove .nim mapping" });
    await typeMapping(user);
    await user.click(addButton());
    await user.click(
      screen.getByRole("button", { name: "Remove .nim mapping" }),
    );
    // Another program changes the file meanwhile.
    leaveOnDisk({ syntaxMap: { nim: "python", other: "go" } });
    await answer("refuse");
    await answer("land");
    expect(onDisk().syntaxMap).toEqual({ other: "go" });
    expect(vi.mocked(toastError).mock.calls).toEqual([[REFUSED]]);
    expect(extension()).toHaveValue("dbj");
  });

  it("keeps both new languages when the page was left and opened again", async () => {
    const client = new QueryClient();
    let user = await show("This repository", client);
    await typeLanguage(user, "Nip");
    await user.click(saveButton());
    cleanup();
    user = await show("This repository", client);
    await typeLanguage(user, "Nip");
    await user.click(saveButton());
    expect(writeRepoSyntax).toHaveBeenCalledTimes(1);
    await answer("land");
    await answer("land");
    expect(onDisk().customLanguages.map((l) => l.id)).toEqual(["nip", "nip-2"]);
  });

  it("writes the one that waits to its own repository when the page moves to another", async () => {
    leaveOnDisk({ syntaxMap: { nim: "python" } });
    leaveOnDisk({ syntaxMap: { other: "go" } }, "/other");
    const client = new QueryClient();
    const mount = () =>
      renderHook(({ repo }) => useSaveSharedSyntax(repo), {
        initialProps: { repo: "/repo" },
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      });
    const [first, second] = [mount(), mount()];
    const map = (ext: string) => (c: SyntaxConfig) => ({
      ...c,
      syntaxMap: { ...c.syntaxMap, [ext]: "go" },
    });
    await act(async () => {
      void first.result.current.mutateAsync(map("a"));
      void second.result.current.mutateAsync(map("b"));
    });
    for (const page of [first, second]) page.rerender({ repo: "/other" });
    await answer("land");
    await answer("land");
    expect(onDisk().syntaxMap).toEqual({ nim: "python", a: "go", b: "go" });
    expect(onDisk("/other").syntaxMap).toEqual({ other: "go" });
  });
});

const NOT_JSON =
  "GitDesktop didn't change .gitdesktop/syntax.json: it isn't valid JSON. Fix the file, then try again.";
const NOT_VALID =
  "GitDesktop didn't change .gitdesktop/syntax.json: a mapping or a language in it isn't valid. Fix the file, then try again.";
const NO_SETTINGS =
  "GitDesktop didn't change .gitdesktop/syntax.json: it doesn't hold syntax settings. Fix the file, then try again.";

it.each([
  [
    "with conflict markers",
    `<<<<<<< HEAD
{ "syntaxMap": { "nim": "python" } }
=======
{ "syntaxMap": { "nim": "ruby" } }
>>>>>>> other
`,
    NOT_JSON,
  ],
  ["that holds no object", "[]\n", NO_SETTINGS],
])(
  "a file %s is never replaced, and what was typed stays",
  async (_, text, sentence) => {
    disk["/repo"] = text;
    const user = await show("This repository");
    const refused = (times: number) =>
      waitFor(() =>
        expect(
          vi.mocked(toastError).mock.calls.map(([e]) => (e as Error).message),
        ).toEqual(Array(times).fill(sentence)),
      );
    await typeLanguage(user, "Nip");
    await user.click(saveButton());
    // Lands a write if there is one.
    await answer("land");
    expect(disk["/repo"]).toBe(text);
    await refused(1);
    expect(nameField()).toHaveValue("Nip");
    expect(screen.getByLabelText("Keywords")).toHaveValue("fn let");
    await user.keyboard("{Escape}");

    await typeMapping(user);
    await user.click(addButton());
    await refused(2);
    expect(extension()).toHaveValue("dbj");
    expect(
      screen.queryByRole("button", { name: "Pick a language" }),
    ).toBeNull();

    expect(writeRepoSyntax).not.toHaveBeenCalled();
    expect(disk).toEqual({ "/repo": text });
  },
);

// Built at runtime: an editor shows no byte-order mark.
const MARK = String.fromCharCode(0xfeff);

describe("a file with a wrong type in it", () => {
  const nip = (change: object) => ({
    customLanguages: [{ ...NIP, ...change }],
  });

  it.each([
    ["a list of mappings", { syntaxMap: ["python"] }],
    ["text for the mappings", { syntaxMap: "nim" }],
    ["customLanguages", { customLanguages: { nip: NIP } }],
    ["text for customLanguages", { customLanguages: "nip" }],
    ["a language's id", nip({ id: 5 })],
    ["a list in place of a language", { customLanguages: [["nip"]] }],
  ])("shows as empty and is never replaced: %s", async (_, config) => {
    for (const mark of ["", MARK]) {
      const text = mark + JSON.stringify(config);
      disk["/repo"] = text;
      const loaded = await loadSharedSyntax("/repo");
      // What every diff reads.
      expect(mergeSyntax(loaded, EMPTY_SYNTAX)).toEqual(EMPTY_SYNTAX);
      await expect(saveSharedSyntax("/repo", (c) => c)).rejects.toThrow(
        NOT_VALID,
      );
      expect(writeRepoSyntax).not.toHaveBeenCalled();
      expect(disk["/repo"]).toBe(text);
    }
    await show("This repository");
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(screen.getByText("No mappings yet. Add one below.")).toBeVisible();
  });

  const right = { ...NIP, id: "right", name: "Right" };
  const { name: _name, ...nameless } = NIP;
  it.each<[string, object, SyntaxConfig]>([
    [
      "a mapping between two right ones",
      { syntaxMap: { nim: "python", abc: 5, x: "go" } },
      { syntaxMap: { nim: "python", x: "go" }, customLanguages: [] },
    ],
    [
      "a language between two right ones",
      { customLanguages: [NIP, null, right] },
      { syntaxMap: {}, customLanguages: [NIP, right] },
    ],
    [
      "a language's id beside a right one",
      {
        syntaxMap: { nim: "python" },
        customLanguages: [{ ...NIP, id: 5 }, right],
      },
      { syntaxMap: { nim: "python" }, customLanguages: [right] },
    ],
    [
      "a language's name beside a right one",
      {
        syntaxMap: { nip: "nip" },
        customLanguages: [right, { ...NIP, name: { en: "Nip" } }],
      },
      {
        syntaxMap: { nip: "nip" },
        customLanguages: [right, nameless as typeof NIP],
      },
    ],
    [
      "the mappings beside a right language",
      { syntaxMap: ["python"], customLanguages: [NIP] },
      { syntaxMap: {}, customLanguages: [NIP] },
    ],
    [
      "customLanguages beside a right mapping",
      { syntaxMap: { nim: "python" }, customLanguages: "nip" },
      { syntaxMap: { nim: "python" }, customLanguages: [] },
    ],
  ])(
    "costs only that, and holds a save until repaired: %s",
    async (_, config, kept) => {
      const text = JSON.stringify(config);
      disk["/repo"] = text;
      // What every diff reads.
      const inForce = mergeSyntax(
        await loadSharedSyntax("/repo"),
        EMPTY_SYNTAX,
      );
      expect(inForce).toEqual(kept);
      for (const [ext, lang] of Object.entries(kept.syntaxMap))
        expect(diffLang(`f.${ext}`, inForce.syntaxMap)).toBe(lang);

      const user = await show("This repository");
      await typeMapping(user);
      await user.click(addButton());
      // Lands a write if there is one.
      await answer("land");
      expect(vi.mocked(toastError).mock.calls).toEqual([
        [new Error(NOT_VALID)],
      ]);
      expect(writeRepoSyntax).not.toHaveBeenCalled();
      expect(disk["/repo"]).toBe(text);

      disk["/repo"] = JSON.stringify(kept);
      await user.click(addButton());
      await answer("land");
      expect(onDisk()).toEqual({
        ...kept,
        syntaxMap: { ...kept.syntaxMap, dbj: "javascript" },
      });
    },
  );

  /** NIP as text, `depth` levels deep, itself the first. */
  const nested = (depth: number) =>
    `${JSON.stringify(NIP).slice(0, -1)},"tmGrammar":${"[".repeat(depth - 1)}${"]".repeat(depth - 1)}}`;

  it("costs only a language nested too deeply to serialize, and holds a save", async () => {
    const text = `{"syntaxMap":{"nim":"python"},"customLanguages":[${nested(20_000)},${JSON.stringify(right)}]}`;
    disk["/repo"] = text;
    const loaded = await loadSharedSyntax("/repo");
    // By id first: a failure over the deep language itself couldn't be printed.
    expect(loaded.customLanguages.map(({ id }) => id)).toEqual(["right"]);
    expect(JSON.parse(JSON.stringify(loaded))).toEqual({
      syntaxMap: { nim: "python" },
      customLanguages: [right],
    });
    await expect(
      saveSharedSyntax("/repo", (c) => ({ ...c, syntaxMap: {} })),
    ).rejects.toThrow(NOT_VALID);
    expect(writeRepoSyntax).not.toHaveBeenCalled();
    expect(disk["/repo"]).toBe(text);
  });

  it.each([
    [100, 1],
    [101, 0],
  ])("reads a language of %i levels as %i", async (depth, count) => {
    disk["/repo"] = `{"customLanguages":[${nested(depth)}]}`;
    const { customLanguages } = await loadSharedSyntax("/repo");
    expect(customLanguages).toHaveLength(count);
  });

  /** What comes of adding `lang`, or else a mapping, to the file. */
  const add = async (lang?: typeof NIP) => {
    const saved = saveSharedSyntax("/repo", (c) =>
      lang
        ? { ...c, customLanguages: [...c.customLanguages, lang] }
        : { ...c, syntaxMap: { ...c.syntaxMap, x: "go" } },
    ).then(
      () => "saved",
      (e: Error) => e.message,
    );
    // The write starts after the read; then it lands, if there is one.
    await new Promise((r) => setTimeout(r));
    await answer("land");
    return saved;
  };

  it.each([101, 20_000])(
    "never writes a language of %i levels, which the next read would leave out",
    async (depth) => {
      const text = JSON.stringify({ customLanguages: [right] });
      disk["/repo"] = text;
      expect(await add(JSON.parse(nested(depth)))).toBe(
        "GitDesktop didn't change .gitdesktop/syntax.json: this language's grammar is nested too deeply to use.",
      );
      expect(writeRepoSyntax).not.toHaveBeenCalled();
      expect(disk["/repo"]).toBe(text);
    },
  );

  it("writes a language of 100 levels, and still saves after it", async () => {
    const lang = JSON.parse(nested(100));
    expect(await add(lang)).toBe("saved");
    expect((await loadSharedSyntax("/repo")).customLanguages).toEqual([lang]);
    expect(await add()).toBe("saved");
    expect(onDisk()).toEqual({
      syntaxMap: { x: "go" },
      customLanguages: [lang],
    });
  });

  it.each([
    ["keywords", nip({ keywords: 5 })],
    ["a comment", nip({ lineComment: 5 })],
    ["the string delimiters", nip({ stringDelimiters: null })],
    ["a name that is missing", nip({ name: undefined })],
    ["an unset mapping", { syntaxMap: { nim: null } }],
    [
      "a mapping of false or 0",
      { syntaxMap: { nim: "python", a: false, b: 0 } },
    ],
  ])("still loads and saves where no reader fails: %s", async (_, config) => {
    disk["/repo"] = JSON.stringify({ ...EMPTY_SYNTAX, ...config });
    const file = onDisk();
    expect(await loadSharedSyntax("/repo")).toEqual(file);
    const saved = saveSharedSyntax("/repo", (c) => ({
      ...c,
      syntaxMap: { ...c.syntaxMap, x: "go" },
    }));
    await waitFor(() => expect(running).toHaveLength(1));
    await answer("land");
    await saved;
    const syntaxMap = { ...file.syntaxMap, x: "go" };
    expect(onDisk()).toEqual({ ...file, syntaxMap });
  });

  it("opens a language without a name for an edit", async () => {
    const { name: _name, ...nameless } = NIP;
    disk["/repo"] = JSON.stringify({ customLanguages: [nameless] });
    const user = await show("This repository");
    await user.click(await screen.findByRole("button", { name: /^Edit/ }));
    await user.type(nameField(), "Nip");
    await user.click(screen.getByRole("button", { name: "Save language" }));
    await answer("land");
    expect(onDisk().customLanguages).toEqual([NIP]);
  });
});

describe("languages that share an id, or have none", () => {
  const twin = { ...NIP, name: "Old Nip", keywords: "let" };
  const { id: _id, ...unnamed } = { ...NIP, name: "Python" };
  /** With a mapping that names the first id a twin would get. */
  const fileFor = (prefix: string) =>
    ({
      syntaxMap: { nip: "nip", x: `${prefix}-nip` },
      customLanguages: [twin, { ...NIP, name: "Middle" }, unnamed, NIP],
    }) as unknown as SyntaxConfig;
  const FILE = fileFor("custom");
  const ids = (config: SyntaxConfig) =>
    config.customLanguages.map((l) => [l.name, l.id]);
  const ownFor = (prefix: string) => [
    ["Old Nip", `${prefix}-nip-2`],
    ["Middle", `${prefix}-nip-3`],
    ["Python", `${prefix}-python`],
    ["Nip", "nip"],
  ];
  const OWN = ownFor("custom");

  it("get one of their own, the same at every read, and the last keeps the shared one", async () => {
    leaveOnDisk(FILE);
    for (let i = 0; i < 2; i += 1) {
      const loaded = await loadSharedSyntax("/repo");
      expect(ids(loaded)).toEqual(OWN);
      expect(loaded.syntaxMap).toEqual(FILE.syntaxMap);
      // What a diff draws a .nip file with, and that .x still names no language.
      const { customLanguages } = mergeSyntax(loaded, EMPTY_SYNTAX);
      expect(customLanguages.find((l) => l.id === "nip")).toEqual(NIP);
      expect(customLanguages.some((l) => l.id === "custom-nip")).toBe(false);
    }
  });

  it.each([
    ["no id and no name", [{ keywords: "fn" }], ["custom"]],
    ["an empty id", [{ id: "", name: "C#" }], ["custom-c"]],
    ["null for an id", [{ id: null, name: "Émile 2" }], ["custom-mile-2"]],
    [
      "no id, twice, with one name",
      [{ name: "A" }, { name: "A" }],
      ["custom-a", "custom-a-2"],
    ],
    [
      "the id that another would get",
      [{ id: "a" }, { id: "a" }, { id: "custom-a" }],
      ["custom-a-2", "a", "custom-a"],
    ],
  ])("makes an id for a language with %s", async (_, customLanguages, own) => {
    disk["/repo"] = JSON.stringify({ customLanguages });
    const loaded = await loadSharedSyntax("/repo");
    expect(loaded.customLanguages.map((l) => l.id)).toEqual(own);
  });

  /** The page's own list, for the scope that a test runs in. */
  const SCOPES = [
    ["This repository", "custom", () => onDisk()],
    ["Just me", "personal", () => draft()],
  ] as const;
  async function showLanguages(
    scope: (typeof SCOPES)[number][0],
    prefix: string,
  ) {
    leaveOnDisk(FILE);
    const user = await show(scope);
    if (scope === "Just me") act(() => fillDraft(fileFor(prefix)));
    await screen.findByRole("button", { name: "Edit Old Nip" });
    for (const [, id] of ownFor(prefix))
      expect(screen.getByText(id)).toBeVisible();
    return user;
  }

  it.each(SCOPES)(
    "under %s, an edit changes one alone",
    async (scope, prefix, now) => {
      const user = await showLanguages(scope, prefix);
      await user.click(screen.getByRole("button", { name: "Edit Old Nip" }));
      await user.type(await screen.findByLabelText("Keywords"), " var");
      await user.click(screen.getByRole("button", { name: "Save language" }));
      await answer("land");
      expect(screen.queryByRole("dialog")).toBeNull();
      const { syntaxMap, customLanguages } = now();
      expect(syntaxMap).toEqual(fileFor(prefix).syntaxMap);
      expect(ids(now())).toEqual(ownFor(prefix));
      expect(customLanguages.map((l) => l.keywords)).toEqual([
        "let var",
        "fn",
        "fn",
        "fn",
      ]);
    },
  );

  it.each(SCOPES)(
    "under %s, an edit doubles none that had no id",
    async (scope, prefix, now) => {
      const user = await showLanguages(scope, prefix);
      const own = ownFor(prefix);
      await user.click(screen.getByRole("button", { name: "Edit Python" }));
      await user.type(await screen.findByLabelText("Keywords"), " def");
      await user.click(screen.getByRole("button", { name: "Save language" }));
      await answer("land");
      expect(ids(now())).toEqual(own);
      expect(now().customLanguages[2].keywords).toBe("fn def");
    },
  );

  it.each(SCOPES)(
    "under %s, a removal takes one alone, with its own mappings",
    async (scope, prefix, now) => {
      const user = await showLanguages(scope, prefix);
      const own = ownFor(prefix);
      await user.click(screen.getByRole("button", { name: "Remove Middle" }));
      await answer("land");
      expect(ids(now())).toEqual([own[0], own[2], own[3]]);
      expect(now().syntaxMap).toEqual(fileFor(prefix).syntaxMap);

      await user.click(screen.getByRole("button", { name: "Remove Nip" }));
      await answer("land");
      expect(ids(now())).toEqual([own[0], own[2]]);
      expect(now().syntaxMap).toEqual({ x: `${prefix}-nip` });
    },
  );

  // Both branches of a merge added a language with the id that the page showed alone.
  const THEIRS = { ...NIP, name: "Theirs", keywords: "their" };
  const MERGED = [
    ["Nip", "custom-nip"],
    ["Theirs", "nip"],
  ];
  it("edits the language it showed after a merge brings another with its id", async () => {
    leaveOnDisk({ customLanguages: [NIP] });
    const user = await show("This repository");
    await user.click(await screen.findByRole("button", { name: "Edit Nip" }));
    await user.type(await screen.findByLabelText("Keywords"), " var");
    leaveOnDisk({ customLanguages: [NIP, THEIRS] });
    await user.click(screen.getByRole("button", { name: "Save language" }));
    await answer("land");
    expect(ids(onDisk())).toEqual(MERGED);
    expect(onDisk().customLanguages.map((l) => l.keywords)).toEqual([
      "fn var",
      "their",
    ]);
  });

  it("removes the language it showed after such a merge, and leaves the mapping", async () => {
    const syntaxMap = { nip: "nip" };
    leaveOnDisk({ syntaxMap, customLanguages: [NIP] });
    const user = await show("This repository");
    const remove = await screen.findByRole("button", { name: "Remove Nip" });
    leaveOnDisk({ syntaxMap, customLanguages: [NIP, THEIRS] });
    await user.click(remove);
    await answer("land");
    expect(onDisk()).toEqual({ syntaxMap, customLanguages: [THEIRS] });
  });

  it.each([
    ["Remove", []],
    ["Edit", [{ ...NIP, id: "nip-2", keywords: "fn def" }]],
  ])(
    "%s leaves the other one alone once a pull took out the one it was pressed for",
    async (action, added) => {
      const syntaxMap = { nip: "nip" };
      leaveOnDisk({ syntaxMap, customLanguages: [twin, NIP] });
      const user = await show("This repository");
      const button = await screen.findByRole("button", {
        name: `${action} Nip`,
      });
      // The other one has the id now.
      leaveOnDisk({ syntaxMap, customLanguages: [twin] });
      await user.click(button);
      if (action === "Edit") {
        await user.type(await screen.findByLabelText("Keywords"), " def");
        await user.click(screen.getByRole("button", { name: "Save language" }));
      }
      await answer("land");
      const customLanguages = [twin, ...added];
      expect(onDisk()).toEqual({ syntaxMap, customLanguages });
    },
  );

  it.each([
    ["Remove", []],
    ["Edit", ["fn def"]],
  ])(
    "%s takes one that a pull made the same as another on the page",
    async (action, changed) => {
      const other = { ...NIP, id: "other", name: "Other" };
      leaveOnDisk({ customLanguages: [NIP, other] });
      const user = await show("This repository");
      const button = await screen.findByRole("button", {
        name: `${action} Nip`,
      });
      leaveOnDisk({ customLanguages: [{ ...other, id: "nip" }, other] });
      await user.click(button);
      if (action === "Edit") {
        await user.type(await screen.findByLabelText("Keywords"), " def");
        await user.click(screen.getByRole("button", { name: "Save language" }));
      }
      await answer("land");
      expect(onDisk().customLanguages).toEqual([
        ...changed.map((keywords) => ({ ...other, id: "nip", keywords })),
        other,
      ]);
    },
  );

  it("takes out the mapping of a language that is gone, while no other has its id", async () => {
    const syntaxMap = { nip: "nip", x: "go" };
    leaveOnDisk({ syntaxMap, customLanguages: [NIP] });
    const user = await show("This repository");
    const remove = await screen.findByRole("button", { name: "Remove Nip" });
    leaveOnDisk({ syntaxMap });
    await user.click(remove);
    await answer("land");
    expect(onDisk()).toEqual({ syntaxMap: { x: "go" }, customLanguages: [] });
  });

  it("writes no file for a removal once a pull took the file out", async () => {
    leaveOnDisk({ customLanguages: [NIP] });
    const user = await show("This repository");
    const remove = await screen.findByRole("button", { name: "Remove Nip" });
    disk = {};
    await user.click(remove);
    await answer("land");
    expect(writeRepoSyntax).not.toHaveBeenCalled();
    await waitFor(() => expect(remove).not.toBeInTheDocument());
    expect(toastError).not.toHaveBeenCalled();
  });

  const pickCustom = async (user: User, picker: HTMLElement, name: RegExp) => {
    await user.click(picker);
    await user.click(await screen.findByRole("button", { name }));
  };
  it.each([
    ["gives it another id", [{ ...NIP, id: "own" }]],
    [
      "gives its id to another one",
      [
        { ...NIP, id: "own" },
        { ...THEIRS, id: "custom-nip" },
      ],
    ],
  ])(
    "maps an extension to the language it showed, though a pull %s",
    async (_, pulled) => {
      const { id: _none, ...bare } = NIP;
      const syntaxMap = { x: "go" };
      const customLanguages = [bare] as unknown as (typeof NIP)[];
      leaveOnDisk({ syntaxMap, customLanguages });
      const user = await show("This repository");
      await screen.findByText("custom-nip");
      await user.type(extension(), "dbj");
      const picker = screen.getByRole("button", { name: "Pick a language" });
      await pickCustom(user, picker, /^Nip\s*custom-nip$/);
      leaveOnDisk({ syntaxMap, customLanguages: pulled });
      await user.click(addButton());
      await answer("land");
      expect(onDisk()).toEqual({
        syntaxMap: { x: "go", dbj: "own" },
        customLanguages: pulled,
      });
    },
  );

  it("copies a personal language beside an equal one that the page shows", async () => {
    const mine = { ...NIP, id: "mine" };
    leaveOnDisk({ customLanguages: [NIP] });
    const user = await show("This repository");
    act(() => fillDraft({ syntaxMap: {}, customLanguages: [mine] }));
    await user.type(extension(), "dbj");
    const picker = screen.getByRole("button", { name: "Pick a language" });
    await pickCustom(user, picker, /^Nip\s*mine$/);
    await user.click(addButton());
    await answer("land");
    expect(onDisk()).toEqual({
      syntaxMap: { dbj: "mine" },
      customLanguages: [NIP, mine],
    });
  });

  it("copies a personal language under an id free in both scopes once a pull gave its id away", async () => {
    const mine = { ...NIP, id: "mine" };
    const third = { ...NIP, id: "mine-2", name: "Third" };
    leaveOnDisk({ customLanguages: [THEIRS] });
    const user = await show("This repository");
    act(() => fillDraft({ syntaxMap: {}, customLanguages: [mine, third] }));
    await user.type(extension(), "dbj");
    const picker = screen.getByRole("button", { name: "Pick a language" });
    await pickCustom(user, picker, /^Nip\s*mine$/);
    const pulled = { ...THEIRS, id: "mine" };
    leaveOnDisk({ customLanguages: [pulled] });
    await user.click(addButton());
    await answer("land");
    expect(onDisk()).toEqual({
      syntaxMap: { dbj: "mine-3" },
      customLanguages: [pulled, { ...mine, id: "mine-3" }],
    });
  });

  it.each([
    ["first", 0, { nip: "nip" }, "nip"],
    ["last, with the mapping", 1, {}, "custom-nip"],
  ])(
    "removes, of two that are the same but for their ids, the %s",
    async (_, nth, syntaxMap, id) => {
      leaveOnDisk({ syntaxMap: { nip: "nip" }, customLanguages: [NIP, NIP] });
      const user = await show("This repository");
      const removes = await screen.findAllByRole("button", {
        name: "Remove Nip",
      });
      await user.click(removes[nth]);
      await answer("land");
      expect(onDisk()).toEqual({
        syntaxMap,
        customLanguages: [{ ...NIP, id }],
      });
    },
  );

  it.each([
    ["Edit", ["fn def", "fn"]],
    ["Remove", ["fn"]],
  ])(
    "%s takes the first of two that were alike, though a pull changed it since",
    async (action, keywords) => {
      const copy = { ...NIP, id: "nip-2" };
      const pulled = { ...NIP, icon: "nip.svg" };
      leaveOnDisk({ customLanguages: [NIP, copy] });
      const user = await show("This repository");
      const buttons = await screen.findAllByRole("button", {
        name: `${action} Nip`,
      });
      if (action === "Remove") leaveOnDisk({ customLanguages: [pulled, copy] });
      await user.click(buttons[0]);
      if (action === "Edit") {
        await user.type(await screen.findByLabelText("Keywords"), " def");
        leaveOnDisk({ customLanguages: [pulled, copy] });
        await user.click(screen.getByRole("button", { name: "Save language" }));
      }
      await answer("land");
      const { customLanguages } = onDisk();
      expect(customLanguages.map((l) => l.keywords)).toEqual(keywords);
      expect(customLanguages.at(-1)).toEqual(copy);
    },
  );

  it("removes one of two that are alike once, however often it is pressed", async () => {
    const copy = { ...NIP, id: "nip-2" };
    const syntaxMap = { x: "nip", y: "nip-2" };
    leaveOnDisk({ syntaxMap, customLanguages: [NIP, copy] });
    const user = await show("This repository");
    const [remove] = await screen.findAllByRole("button", {
      name: "Remove Nip",
    });
    await user.click(remove);
    await user.click(remove);
    await answer("land");
    await answer("land");
    expect(onDisk()).toEqual({
      syntaxMap: { y: "nip-2" },
      customLanguages: [copy],
    });
  });

  it("knows a language again that a merge wrote with its keys in another order", async () => {
    const shown = {
      ...NIP,
      tmGrammar: { scopeName: "source.nip", patterns: [] },
      builtins: { toString: "string conversion" },
    };
    leaveOnDisk({ customLanguages: [shown] });
    const user = await show("This repository");
    const remove = await screen.findByRole("button", { name: "Remove Nip" });
    const { id, name, ...fields } = shown;
    const tmGrammar = { patterns: [], scopeName: "source.nip" };
    leaveOnDisk({
      customLanguages: [{ ...fields, tmGrammar, name, id }, THEIRS],
    });
    await user.click(remove);
    await answer("land");
    expect(onDisk().customLanguages).toEqual([THEIRS]);
  });

  it("removes two in a row, pressed before the first is written", async () => {
    const user = await showLanguages("This repository", "custom");
    for (const name of ["Remove Old Nip", "Remove Middle"])
      await user.click(screen.getByRole("button", { name }));
    await answer("land");
    await answer("land");
    expect(ids(onDisk())).toEqual([OWN[2], OWN[3]]);
  });

  it("leaves the personal list as it is while nobody changes it", async () => {
    await showLanguages("Just me", "personal");
    expect(draft().customLanguages).toEqual(FILE.customLanguages);
  });

  it("makes a personal language's id with another prefix than the file's", async () => {
    const theirs = { ...NIP, id: "custom-nip", name: "Theirs" };
    leaveOnDisk({ customLanguages: [theirs] });
    const user = await show("Just me");
    act(() => fillDraft({ syntaxMap: {}, customLanguages: [twin, NIP] }));
    await user.click(
      await screen.findByRole("button", { name: "Edit Old Nip" }),
    );
    await user.type(await screen.findByLabelText("Keywords"), " var");
    await user.click(screen.getByRole("button", { name: "Save language" }));
    expect(ids(draft())).toEqual([
      ["Old Nip", "personal-nip"],
      ["Nip", "nip"],
    ]);
    const inForce = mergeSyntax(await loadSharedSyntax("/repo"), draft());
    expect(inForce.customLanguages).toContainEqual(theirs);
  });

  it("takes a personal language whose name isn't text for one without a name", async () => {
    const user = await show("Just me");
    const languages = [{ ...NIP, name: 5 }] as unknown as (typeof NIP)[];
    act(() => fillDraft({ syntaxMap: {}, customLanguages: languages }));
    expect(
      await screen.findByRole("button", { name: "Remove nip" }),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Edit nip" }));
    await user.type(await screen.findByLabelText("Name"), "Nip");
    await user.click(screen.getByRole("button", { name: "Save language" }));
    expect(draft().customLanguages).toEqual([NIP]);
  });

  it("leaves personal languages as they are when a mapping goes", async () => {
    const user = await show("Just me");
    const languages = [
      { ...NIP, id: 5 },
      { ...NIP, name: 5 },
    ] as unknown as (typeof NIP)[];
    act(() =>
      fillDraft({ syntaxMap: { x: "ada" }, customLanguages: languages }),
    );
    await user.click(
      await screen.findByRole("button", { name: "Remove .x mapping" }),
    );
    expect(draft().syntaxMap).toEqual({});
    expect(draft().customLanguages).toEqual(languages);
  });

  it.each([
    ["no name", undefined],
    ["a blank name", "  "],
  ])("shows the id of a language with %s", async (_, name) => {
    leaveOnDisk({ customLanguages: [{ ...NIP, name } as typeof NIP] });
    await show("This repository");
    const edit = await screen.findByRole("button", { name: "Edit nip" });
    expect(screen.getByRole("button", { name: "Remove nip" })).toBeVisible();
    expect(edit.parentElement?.parentElement?.firstChild).toHaveTextContent(
      "nip",
    );
  });
});

describe("what a newer GitDesktop wrote into the file", () => {
  const FILE = {
    version: 2,
    customLanguages: [{ icon: "nip.svg", ...NIP, nesting: { "{": "}" } }],
    syntaxMap: { nip: "nip" },
    themes: ["dark"],
  };
  const [language] = FILE.customLanguages;

  it("stays through a new mapping, in its place", async () => {
    disk["/repo"] = JSON.stringify(FILE);
    const user = await show("This repository");
    await screen.findByRole("button", { name: "Edit Nip" });
    await typeMapping(user);
    await user.click(addButton());
    await answer("land");
    expect(onDisk()).toEqual({
      ...FILE,
      syntaxMap: { nip: "nip", dbj: "javascript" },
    });
    expect(Object.keys(onDisk())).toEqual(Object.keys(FILE));
  });

  const { icon: _icon, ...plain } = language;
  it.each<[string, object]>([
    ["added", { ...language, folding: true }],
    ["changed", { ...language, icon: "new.svg" }],
    ["removed", plain],
    ["changed one that this version knows", { ...language, lineComment: "#" }],
  ])(
    "stays as a colleague %s a field while the language was edited",
    async (_, later) => {
      disk["/repo"] = JSON.stringify(FILE);
      const user = await show("This repository");
      await user.click(await screen.findByRole("button", { name: "Edit Nip" }));
      await user.type(await screen.findByLabelText("Keywords"), " let");
      disk["/repo"] = JSON.stringify({ ...FILE, customLanguages: [later] });
      await user.click(screen.getByRole("button", { name: "Save language" }));
      await answer("land");
      expect(onDisk()).toEqual({
        ...FILE,
        customLanguages: [{ ...later, keywords: "fn let" }],
      });
    },
  );

  it("is a name too, though the dialog trims the one it is given", async () => {
    leaveOnDisk({ customLanguages: [{ ...NIP, name: " Nip " }] });
    const user = await show("This repository");
    await user.click(await screen.findByRole("button", { name: "Edit Nip" }));
    await user.type(await screen.findByLabelText("Keywords"), " let");
    leaveOnDisk({ customLanguages: [{ ...NIP, name: "Team Nip" }] });
    await user.click(screen.getByRole("button", { name: "Save language" }));
    await answer("land");
    expect(onDisk().customLanguages).toEqual([
      { ...NIP, name: "Team Nip", keywords: "fn let" },
    ]);
  });

  it("goes with a language that was removed", async () => {
    disk["/repo"] = JSON.stringify(FILE);
    const user = await show("This repository");
    await user.click(await screen.findByRole("button", { name: "Remove Nip" }));
    await answer("land");
    expect(onDisk()).toEqual({ ...FILE, customLanguages: [], syntaxMap: {} });
  });

  it("doesn't bring back a grammar that was taken out", async () => {
    const tmGrammar = { scopeName: "source.nip" };
    leaveOnDisk({ customLanguages: [{ ...NIP, tmGrammar }] });
    const user = await show("This repository");
    await user.click(await screen.findByRole("button", { name: "Edit Nip" }));
    await user.click(
      await screen.findByRole("button", { name: "Remove grammar" }),
    );
    await user.click(screen.getByRole("button", { name: "Save language" }));
    await answer("land");
    expect(onDisk().customLanguages).toEqual([NIP]);
  });
});

describe("a file that opens with a byte-order mark", () => {
  const NIM = { syntaxMap: { nim: "python" }, customLanguages: [] };
  const rows: [string, string, SyntaxConfig][] = [
    ["its config", MARK + JSON.stringify(NIM), NIM],
    ["an empty config when it holds nothing else", MARK, EMPTY_SYNTAX],
    ["an empty config when a blank line follows", `${MARK}\n`, EMPTY_SYNTAX],
  ];

  it.each(rows)("loads as %s", async (_, text, config) => {
    disk["/repo"] = text;
    expect(await loadSharedSyntax("/repo")).toEqual(config);
  });

  it.each(rows)("saves over %s, without it", async (_, text, config) => {
    disk["/repo"] = text;
    const saved = saveSharedSyntax("/repo", (current) => ({
      ...current,
      syntaxMap: { ...current.syntaxMap, dbj: "javascript" },
    }));
    // The write starts once the file was read, or not at all.
    await Promise.race([saved, waitFor(() => expect(running).toHaveLength(1))]);
    await answer("land");
    await saved;
    const next = {
      ...config,
      syntaxMap: { ...config.syntaxMap, dbj: "javascript" },
    };
    expect(disk["/repo"]).toBe(`${JSON.stringify(next, null, 2)}\n`);
  });
});

it("a held Enter doesn't open the language dialog again", async () => {
  leaveOnDisk({ customLanguages: [NIP] });
  await show("This repository");
  const openers = [
    await screen.findByRole("button", { name: "Edit Nip" }),
    screen.getByRole("button", { name: "Add custom language" }),
  ];
  for (const opener of openers) {
    const held = { key: "Enter", repeat: true };
    expect(fireEvent.keyDown(opener, held)).toBe(false);
    expect(fireEvent.keyDown(opener, { key: "Enter" })).toBe(true);
  }
});

it("Just me takes both into the draft at once and writes no file", async () => {
  const user = await show("Just me");
  await typeLanguage(user, "Nip");
  fireEvent.click(saveButton());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(draft().customLanguages.map((l) => l.name)).toEqual(["Nip"]);
  await typeMapping(user);
  fireEvent.click(addButton());
  expect(extension()).toHaveValue("");
  expect(draft().syntaxMap).toEqual({ dbj: "javascript" });
  expect(writeRepoSyntax).not.toHaveBeenCalled();
});
