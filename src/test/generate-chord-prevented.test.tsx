import { readFileSync } from "node:fs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useState } from "react";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { CodeEditor } from "@/components/code-editor";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useGenerateChord } from "@/lib/hotkeys/useGenerateChord";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { unmockedCommands } from "./setup";

// A generate chord a control inside the surface already handled stays that
// control's; a code editor yields Generate's own chord.
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

let hotkeyOverrides: Record<string, string | null> = {};

beforeEach(() => {
  hotkeyOverrides = {};
  vi.mocked(loadSettings).mockImplementation(async () => ({
    ...structuredClone(DEFAULT_SETTINGS),
    hotkeys: hotkeyOverrides,
  }));
});

afterAll(() => expect(unmockedCommands).toEqual([]));

// The modifier flags of user-event's own Control chord, so the platform
// modifier is never spelled here.
const mod: KeyboardEventInit = {};
beforeAll(async () => {
  let chord: KeyboardEvent | undefined;
  const record = (e: KeyboardEvent) => {
    if (e.key === "k") chord = e;
  };
  window.addEventListener("keydown", record);
  await userEvent.setup().keyboard("{Control>}k{/Control}");
  window.removeEventListener("keydown", record);
  if (chord === undefined) throw new Error("no chord recorded");
  for (const flag of Object.getOwnPropertyNames(KeyboardEvent.prototype))
    if (flag.endsWith("Key"))
      Object.assign(mod, { [flag]: chord[flag as keyof KeyboardEvent] });
});

function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** A Generate surface. With `script`, it hosts a script box the way the Task
 *  dialog does: the box yields the hook's `chord` while Generate can run. */
function Surface({
  run,
  enabled = true,
  generating = false,
  script,
  children,
}: {
  run?: () => void;
  enabled?: boolean;
  generating?: boolean;
  script?: boolean;
  children?: ReactNode;
}) {
  const chord = useGenerateChord({ enabled, run });
  return (
    <div onKeyDown={chord.onKeyDown}>
      <span>{`binding: ${chord.binding ?? "none"}`}</span>
      {children}
      {script && (
        <div style={{ height: 200 }}>
          <CodeEditor
            value="echo one"
            onChange={() => undefined}
            yieldChord={enabled || generating ? chord.chord : null}
          />
        </div>
      )}
    </div>
  );
}

async function mount(
  overrides: Record<string, string | null>,
  surface: ReactNode,
  binding: string,
) {
  hotkeyOverrides = overrides;
  render(<Providers>{surface}</Providers>);
  await screen.findByText(`binding: ${binding}`);
}

const ctrl = (target: Element, key: string, code: string) =>
  fireEvent.keyDown(target, { key, code, ...mod });

const content = () => {
  const el = document.querySelector(".cm-content");
  if (!el) throw new Error("no editor content");
  return el;
};
const searchOpen = () => document.querySelector(".cm-search") !== null;

describe("a generate chord a control already handled", () => {
  it("a chip's Delete stays the chip's", async () => {
    const run = vi.fn();
    const removed = vi.fn();
    await mount(
      { "generate-commit-message": "mod+delete" },
      <Surface run={run}>
        <button
          type="button"
          onKeyDown={(e) => {
            if (e.key !== "Delete") return;
            e.preventDefault();
            removed();
          }}
        >
          Chip
        </button>
        <input aria-label="Field" />
      </Surface>,
      "mod+delete",
    );
    ctrl(screen.getByRole("button", { name: "Chip" }), "Delete", "Delete");
    expect(removed).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
    // Positive control: the same chord from a field generates.
    ctrl(screen.getByRole("textbox", { name: "Field" }), "Delete", "Delete");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("an option's prevented Enter never generates", async () => {
    const run = vi.fn();
    await mount(
      { "generate-commit-message": "mod+enter" },
      <Surface run={run}>
        <div role="option" aria-selected="false" tabIndex={0}>
          Done
        </div>
      </Surface>,
      "mod+enter",
    );
    const option = screen.getByRole("option", { name: "Done" });
    // A library option's own listener: the event arrives already prevented.
    option.addEventListener("keydown", (e) => {
      if (e.key === "Enter") e.preventDefault();
    });
    ctrl(option, "Enter", "Enter");
    expect(run).not.toHaveBeenCalled();
  });

  it("a held button lets the chord through", async () => {
    const run = vi.fn();
    await mount(
      {},
      <Surface run={run}>
        <DisabledReasonButton disabled reason="Offline">
          Held
        </DisabledReasonButton>
      </Surface>,
      "mod+g",
    );
    const held = screen.getByRole("button", { name: "Held" });
    expect(held).toHaveAttribute("aria-disabled", "true");
    ctrl(held, "g", "KeyG");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("a held row whose list takes the chord never generates", async () => {
    const run = vi.fn();
    const moved = vi.fn();
    await mount(
      { "generate-commit-message": "mod+down" },
      <Surface run={run}>
        <div
          role="listbox"
          aria-label="Rows"
          tabIndex={-1}
          onKeyDown={(e) => {
            if (e.key !== "ArrowDown") return;
            e.preventDefault();
            moved();
          }}
        >
          <button type="button" aria-disabled="true">
            Held row
          </button>
        </div>
      </Surface>,
      "mod+down",
    );
    ctrl(
      screen.getByRole("button", { name: "Held row" }),
      "ArrowDown",
      "ArrowDown",
    );
    expect(moved).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("a Base UI checkbox's own keys", () => {
  it("Ctrl+Space on a focused checkbox never generates", async () => {
    const run = vi.fn();
    await mount(
      { "generate-commit-message": "mod+space" },
      <Surface run={run}>
        <Checkbox aria-label="Also rename" readOnly />
        <button type="button">Plain</button>
      </Surface>,
      "mod+space",
    );
    ctrl(screen.getByRole("checkbox", { name: "Also rename" }), " ", "Space");
    expect(run).not.toHaveBeenCalled();
    // Positive control: the same chord from a plain button generates.
    ctrl(screen.getByRole("button", { name: "Plain" }), " ", "Space");
    expect(run).toHaveBeenCalledTimes(1);
  });
});

/** A dialog whose form asks `takesFromField` for each keydown, with a nested
 *  modal holding its own field. */
function FieldDialog({ seen }: { seen: boolean[] }) {
  const chord = useGenerateChord({ enabled: true, run: () => undefined });
  return (
    <Dialog open>
      <DialogContent onKeyDown={chord.onKeyDown}>
        <DialogTitle>Outer</DialogTitle>
        <span>{`binding: ${chord.binding ?? "none"}`}</span>
        <form onKeyDown={(e) => seen.push(chord.takesFromField(e))}>
          <input aria-label="Outer field" />
          <Dialog open>
            <DialogContent>
              <DialogTitle>Nested</DialogTitle>
              <input aria-label="Nested field" />
            </DialogContent>
          </Dialog>
        </form>
      </DialogContent>
    </Dialog>
  );
}

describe("takesFromField", () => {
  it("answers for this dialog's field, never a nested modal's", async () => {
    const seen: boolean[] = [];
    await mount({}, <FieldDialog seen={seen} />, "mod+g");
    const field = (name: string) =>
      screen.getByRole("textbox", { name, hidden: true });
    ctrl(field("Nested field"), "g", "KeyG");
    ctrl(field("Outer field"), "g", "KeyG");
    expect(seen).toEqual([false, true]);
  });

  it.each([
    ["f8", { key: "F8", code: "F8" }, true],
    ["shift+f10", { key: "F10", code: "F10", shiftKey: true }, false],
  ])("a field gives up %s: %o", async (binding, init, taken) => {
    const seen: boolean[] = [];
    await mount(
      { "generate-commit-message": binding },
      <FieldDialog seen={seen} />,
      binding,
    );
    const field = screen.getByRole("textbox", {
      name: "Outer field",
      hidden: true,
    });
    // fireEvent answers false when a handler prevented the default.
    expect(fireEvent.keyDown(field, init)).toBe(!taken);
    expect(seen).toEqual([taken]);
  });
});

/** The Task dialog's shape: Generate runs while Describe is filled and no
 *  generation runs, and a started generation stays pending. */
function PendingSurface({ run }: { run: () => void }) {
  const [generating, setGenerating] = useState(false);
  return (
    <Surface
      run={() => {
        run();
        setGenerating(true);
      }}
      enabled={!generating}
      generating={generating}
      script
    />
  );
}

describe("a script box under a generator", () => {
  it("a bare-key binding is never claimed from the box, so it still types", async () => {
    const run = vi.fn();
    await mount(
      { "generate-commit-message": "g" },
      <Surface run={run} script />,
      "g",
    );
    expect(content()).not.toHaveAttribute("data-yields-chord");
    // jsdom has no isContentEditable; the webview reports the editor's
    // contenteditable content as a text field.
    Object.defineProperty(content(), "isContentEditable", { value: true });
    // fireEvent answers false when a handler prevented the default.
    expect(fireEvent.keyDown(content(), { key: "g", code: "KeyG" })).toBe(true);
    expect(run).not.toHaveBeenCalled();
  });

  it("a function key generates from the box, ahead of the editor's own use", async () => {
    const run = vi.fn();
    await mount(
      { "generate-commit-message": "f3" },
      <Surface run={run} script />,
      "f3",
    );
    expect(content()).toHaveAttribute("data-yields-chord", "f3");
    Object.defineProperty(content(), "isContentEditable", { value: true });
    // keyCode: CodeMirror looks its own F3 (find next) up by it.
    fireEvent.keyDown(content(), { key: "F3", code: "F3", keyCode: 114 });
    expect(run).toHaveBeenCalledTimes(1);
    expect(searchOpen()).toBe(false);
  });

  it("an editing combo binding is never claimed from the box", async () => {
    await mount(
      { "generate-commit-message": "mod+z" },
      <Surface run={() => undefined} script />,
      "mod+z",
    );
    expect(content()).not.toHaveAttribute("data-yields-chord");
  });

  it("while a generation runs, Ctrl+G and its repeats do nothing", async () => {
    const run = vi.fn();
    await mount({}, <PendingSurface run={run} />, "mod+g");
    ctrl(content(), "g", "KeyG");
    expect(run).toHaveBeenCalledTimes(1);
    ctrl(content(), "g", "KeyG");
    fireEvent.keyDown(content(), {
      key: "g",
      code: "KeyG",
      ...mod,
      repeat: true,
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(searchOpen()).toBe(false);
  });

  it("Ctrl+G generates and leaves search closed", async () => {
    const run = vi.fn();
    await mount({}, <Surface run={run} script />, "mod+g");
    ctrl(content(), "g", "KeyG");
    expect(run).toHaveBeenCalledTimes(1);
    expect(searchOpen()).toBe(false);
    // Ctrl+F still opens search: only Generate's chord is yielded.
    ctrl(content(), "f", "KeyF");
    await waitFor(() => expect(searchOpen()).toBe(true));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("with Generate rebound onto find, that chord is yielded and Ctrl+G finds", async () => {
    const run = vi.fn();
    await mount(
      { "generate-commit-message": "mod+f" },
      <Surface run={run} script />,
      "mod+f",
    );
    // CodeMirror binds Mod-f to open search; yielded, it only generates.
    ctrl(content(), "f", "KeyF");
    expect(run).toHaveBeenCalledTimes(1);
    expect(searchOpen()).toBe(false);
    ctrl(content(), "g", "KeyG");
    await waitFor(() => expect(searchOpen()).toBe(true));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("with no generator, Ctrl+G is find next", async () => {
    await mount({}, <Surface script />, "mod+g");
    ctrl(content(), "g", "KeyG");
    await waitFor(() => expect(searchOpen()).toBe(true));
  });

  it("while Generate can't run (Describe empty), Ctrl+G is find next", async () => {
    const run = vi.fn();
    await mount({}, <Surface run={run} enabled={false} script />, "mod+g");
    ctrl(content(), "g", "KeyG");
    await waitFor(() => expect(searchOpen()).toBe(true));
    expect(run).not.toHaveBeenCalled();
  });
});

// The Task dialog's script box isn't driven here (its dialog needs the scripts
// store, AI settings and a lazy editor), so its props are pinned on source: the
// box yields Generate's chord while Generate can run or is running. The pin
// catches accidental omissions, not a commented-out or renamed prop inside the
// tag; the dialog's own keyboard tests own its existing handlers.
const TASK_DIALOG = "src/features/scripts/TaskDialog.tsx";
const YIELD_PROP =
  /yieldChord=\{\s*generateEnabled \|\| scriptGen\.generating\s*\?\s*generateChord\.chord\s*:\s*null\s*\}/;
const ENABLED_PROP = /useGenerateChord\(\{\s*enabled: generateEnabled,/;
const CONTENT_WIRED =
  /<DialogContent\b[^<]*?onKeyDown=\{generateChord\.onKeyDown\}/;

function taskDialogPinProblems(source: string): string[] {
  const problems: string[] = [];
  if (!YIELD_PROP.test(source))
    problems.push(
      "the script box doesn't yield while Generate can or does run",
    );
  if (!ENABLED_PROP.test(source))
    problems.push("Generate's enabled isn't the same generateEnabled");
  if (!CONTENT_WIRED.test(source))
    problems.push("DialogContent doesn't wire generateChord.onKeyDown");
  return problems;
}

describe("the Task dialog's script box", () => {
  const source = readFileSync(TASK_DIALOG, "utf8");

  it("yields Generate's chord while Generate can or does run", () => {
    expect(taskDialogPinProblems(source)).toEqual([]);
  });

  it("pin controls go red", () => {
    const drop = source.replace(YIELD_PROP, "");
    const always = source.replace(
      YIELD_PROP,
      "yieldChord={generateChord.chord}",
    );
    // The pre-fix gate: a held chord's repeats reached find next mid-run.
    const enabledOnly = source.replace(
      YIELD_PROP,
      "yieldChord={generateEnabled ? generateChord.chord : null}",
    );
    expect(taskDialogPinProblems(enabledOnly)).toEqual([
      "the script box doesn't yield while Generate can or does run",
    ]);
    const split = source.replace(
      ENABLED_PROP,
      "useGenerateChord({ enabled: true,",
    );
    expect(drop).not.toBe(source);
    expect(taskDialogPinProblems(drop)).toEqual([
      "the script box doesn't yield while Generate can or does run",
    ]);
    expect(taskDialogPinProblems(always)).toEqual([
      "the script box doesn't yield while Generate can or does run",
    ]);
    expect(taskDialogPinProblems(split)).toEqual([
      "Generate's enabled isn't the same generateEnabled",
    ]);
    const unwired = source.replace(
      "onKeyDown={generateChord.onKeyDown}",
      "data-x={generateChord.onKeyDown}",
    );
    expect(unwired).not.toBe(source);
    expect(taskDialogPinProblems(unwired)).toEqual([
      "DialogContent doesn't wire generateChord.onKeyDown",
    ]);
  });
});
