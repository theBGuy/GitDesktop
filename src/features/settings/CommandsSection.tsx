import { PencilSimpleIcon, PlusIcon, XIcon } from "@phosphor-icons/react";
import { useSelector } from "@tanstack/react-store";
import { useRef, useState } from "react";
import {
  ignoreHeldEnter,
  useConfirmSwapFocus,
} from "@/components/confirm-swap-focus";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  type DiscardPrompt,
  useDiscardGuard,
} from "@/components/use-discard-guard";
import { BUILTIN_COMMANDS } from "@/lib/ai/slash";
import { withForm } from "@/lib/form";
import { hasChordModifier } from "@/lib/hotkeys/binding";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import type { CustomCommand } from "@/lib/settings/api";
import { settingsFormOpts } from "./settings-form";

/** The dialog's typed fields; each counts toward a discard prompt. */
const DRAFT_FIELDS = ["name", "description", "prompt"] as const;

const DISCARD_PROMPTS: Record<"new" | "edit", DiscardPrompt> = {
  new: { kind: "draft" },
  edit: { kind: "changes", body: "The command stays as it was." },
};

const BUILTIN_NAMES = new Set(
  BUILTIN_COMMANDS.map((c) => c.name.toLowerCase()),
);
const NAME_RE = /^[a-zA-Z0-9][\w-]*$/;

/** The editable fields of a stored command, each a string: the settings file
 *  is untrusted, so a missing or non-string field opens empty. */
function commandDraft(stored: CustomCommand | null): Omit<CustomCommand, "id"> {
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    name: text(stored?.name),
    description: text(stored?.description),
    prompt: text(stored?.prompt),
  };
}

/** Normalizes a typed name to the allowed charset (lowercased, spaces→-). */
function normalizeName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^\w-]/g, "");
}

/** Add/edit dialog for one custom command; mounted with a key so each open
 *  starts from fresh local state. */
function CommandDialog({
  initial,
  takenNames,
  onSave,
  onClose,
  finalFocus,
}: {
  initial: CustomCommand | null;
  /** Lowercased names already used by OTHER custom commands. */
  takenNames: Set<string>;
  onSave: (cmd: CustomCommand) => void;
  onClose: () => void;
  /** Where focus lands on close; null keeps Base UI's own return. */
  finalFocus?: () => HTMLElement | null;
}) {
  // What this mount seeded the draft with: a close asks only once a trimmed
  // field differs from it, so whitespace-only typing closes at once.
  const [seed] = useState(() => commandDraft(initial));
  const [draft, setDraft] = useState(seed);
  const set = <K extends keyof Omit<CustomCommand, "id">>(
    key: K,
    value: CustomCommand[K],
  ) => setDraft((d) => ({ ...d, [key]: value }));

  const name = normalizeName(draft.name);
  const prompt = draft.prompt.trim();
  const invalidName = draft.name.trim().length > 0 && !NAME_RE.test(name);
  const duplicate = name.length > 0 && takenNames.has(name);
  const overridesBuiltin = name.length > 0 && BUILTIN_NAMES.has(name);
  const canSave = name.length > 0 && prompt.length > 0 && !duplicate;

  // Mounted only while open, so mount is the open edge and unmount withdraws a
  // live prompt; Save closes through the host and never asks.
  const guard = useDiscardGuard({
    open: true,
    isDirty: () => DRAFT_FIELDS.some((k) => draft[k].trim() !== seed[k].trim()),
    prompt: DISCARD_PROMPTS[initial ? "edit" : "new"],
    onOpenChange: (o) => {
      if (!o) onClose();
    },
  });

  function save() {
    if (!canSave) return;
    onSave({ id: initial?.id ?? crypto.randomUUID(), ...draft, name, prompt });
  }

  return (
    <Dialog open onOpenChange={guard.onOpenChange}>
      <DialogContent className="sm:max-w-2xl" finalFocus={finalFocus}>
        <DialogHeader>
          <DialogTitle className="pr-8">
            {initial ? "Edit command" : "New slash command"}
          </DialogTitle>
          <DialogDescription>
            A reusable prompt you trigger by typing{" "}
            <code className="font-mono">/name</code> in the agent composer.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          <div className="grid grid-cols-[10rem_1fr] gap-3">
            <div className="space-y-2">
              <Label htmlFor="cc-name">Name</Label>
              <div className="flex items-center gap-1">
                <span className="text-muted-foreground">/</span>
                <Input
                  id="cc-name"
                  autoFocus
                  value={draft.name}
                  onChange={(e) => set("name", e.target.value)}
                  placeholder="ship"
                  className="font-mono"
                  aria-invalid={invalidName || duplicate}
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="cc-desc">Description</Label>
              <Input
                id="cc-desc"
                value={draft.description}
                onChange={(e) => set("description", e.target.value)}
                placeholder="Prep the branch for review"
              />
            </div>
          </div>
          {duplicate && (
            <p className="text-xs text-destructive">
              Another command is already called “/{name}”.
            </p>
          )}
          {!duplicate && overridesBuiltin && (
            <p className="text-xs text-warning">
              This overrides the built-in “/{name}” command.
            </p>
          )}

          <div className="space-y-2">
            <Label htmlFor="cc-prompt">Prompt</Label>
            <Textarea
              id="cc-prompt"
              value={draft.prompt}
              onChange={(e) => set("prompt", e.target.value)}
              placeholder={
                "Review the staged changes, then open a PR.\n\n$ARGUMENTS"
              }
              className="min-h-40 font-mono"
            />
            <p className="text-xs text-muted-foreground">
              Use <code className="font-mono">$ARGUMENTS</code> for everything
              typed after the command, or <code className="font-mono">$1</code>,{" "}
              <code className="font-mono">$2</code>… for individual words. With
              no placeholder, extra text is appended to the prompt.
            </p>
          </div>
        </div>

        <DialogFooter>
          {!canSave && !duplicate && (
            <p className="mr-auto self-center text-xs text-muted-foreground">
              A name and prompt are required.
            </p>
          )}
          <Button variant="outline" onClick={guard.requestClose}>
            Cancel
          </Button>
          <Button onClick={save} disabled={!canSave}>
            {initial ? "Save command" : "Add command"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export const CommandsSection = withForm({
  ...settingsFormOpts,
  render: function CommandsSectionRender({ form }) {
    const commands = useSelector(form.store, (s) => s.values.customCommands);
    const [editing, setEditing] = useState<CustomCommand | "new" | null>(null);
    const [activeIndex, setActiveIndex] = useState(-1);
    const listRef = useRef<HTMLDivElement>(null);
    const addRef = useRef<HTMLButtonElement>(null);
    // A removed row hands focus to the next row itself (Enter there edits),
    // else the previous one, else Add command; never to another Remove.
    const swapFocus = useConfirmSwapFocus();

    const list = commands ?? [];

    // Removing rows shrinks `list` but not `activeIndex`, so clamp the stale
    // value (keeping -1 = "nothing active yet") to keep a row focusable.
    const safeActive =
      activeIndex >= list.length ? list.length - 1 : activeIndex;

    const onKeyDown = listKeyboardNav<CustomCommand>({
      items: list,
      activeIndex: safeActive,
      onActivate: (_c, to) => setActiveIndex(to),
      rowKey: (c) => c.id,
      rowAttr: "data-cc-row",
    });

    function setCommands(next: CustomCommand[]) {
      form.setFieldValue("customCommands", next);
    }

    function saveCommand(cmd: CustomCommand) {
      const exists = list.some((c) => c.id === cmd.id);
      setCommands(
        exists ? list.map((c) => (c.id === cmd.id ? cmd : c)) : [...list, cmd],
      );
      setEditing(null);
    }

    function removeCommand(id: string) {
      setCommands(list.filter((c) => c.id !== id));
    }

    // The edit dialog unmounts outright, so this runs with the props of its last
    // render. Only a row that is the tab stop: Base UI sends a non-tabbable
    // target on to its first tabbable child, an arbitrary control in the row.
    function closeFocusTarget(
      target: CustomCommand | "new",
    ): HTMLElement | null {
      if (target === "new") return addRef.current;
      const listEl = listRef.current;
      const row = listEl?.querySelector<HTMLElement>(
        `[data-cc-row="${CSS.escape(target.id)}"]`,
      );
      if (row?.tabIndex === 0) return row;
      const stop = listEl?.querySelector<HTMLElement>(
        '[data-cc-row][tabindex="0"]',
      );
      return stop ?? null;
    }

    const takenNames = (excludeId?: string) =>
      new Set(
        list
          .filter((c) => c.id !== excludeId)
          .map((c) => c.name.trim().toLowerCase())
          .filter(Boolean),
      );

    return (
      <section data-confirm-section className="space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-medium">Slash commands</h2>
            <p className="text-xs text-muted-foreground">
              Reusable prompts for the agent composer — type{" "}
              <code className="font-mono">/</code> to pick one. They appear
              alongside the built-ins and the selected agent's own commands and{" "}
              <strong className="font-medium">skills</strong> — project and
              global, including the shared{" "}
              <code className="rounded bg-muted px-1 py-0.5">
                .agents/skills
              </code>{" "}
              store.
            </p>
          </div>
          <Button
            ref={addRef}
            data-confirm-fallback
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={() => setEditing("new")}
            onKeyDown={ignoreHeldEnter}
          >
            <PlusIcon data-icon="inline-start" /> Add command
          </Button>
        </div>

        {list.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No custom commands yet. Add one, or define{" "}
            <code className="rounded bg-muted px-1 py-0.5">
              .claude/commands/*.md
            </code>{" "}
            in a repo to share them with your team.
          </p>
        ) : (
          // A roving-focus list — arrow keys move between rows, Enter edits.
          <div ref={listRef} className="space-y-2" onKeyDown={onKeyDown}>
            {list.map((cmd, i) => (
              <div
                key={cmd.id}
                data-cc-row={cmd.id}
                data-confirm-row
                data-confirm-swap
                aria-label={`/${cmd.name}${cmd.description ? `, ${cmd.description}` : ""}. Press Enter to edit.`}
                tabIndex={
                  i === safeActive || (safeActive === -1 && i === 0) ? 0 : -1
                }
                onFocus={() => setActiveIndex(i)}
                onKeyDown={(e) => {
                  if (hasChordModifier(e)) return;
                  // Only the row itself edits on Enter — not when a child
                  // control (the Edit/Remove buttons) is focused. An
                  // auto-repeated Enter is still held from elsewhere.
                  if (e.key === "Enter" && e.target === e.currentTarget) {
                    e.preventDefault();
                    if (!e.repeat) setEditing(cmd);
                  }
                }}
                className="flex items-center gap-2 rounded border px-3 py-2 outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <code className="shrink-0 font-mono text-xs font-medium">
                  /{cmd.name}
                </code>
                {cmd.description && (
                  <span className="truncate text-xs text-muted-foreground">
                    {cmd.description}
                  </span>
                )}
                <div className="ml-auto flex shrink-0 items-center gap-1">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Edit /${cmd.name}`}
                    onClick={() => setEditing(cmd)}
                  >
                    <PencilSimpleIcon />
                  </Button>
                  <Button
                    ref={swapFocus(cmd.id)}
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Remove /${cmd.name}`}
                    onClick={() => removeCommand(cmd.id)}
                  >
                    <XIcon />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}

        {editing !== null && (
          <CommandDialog
            key={editing === "new" ? "new" : editing.id}
            initial={editing === "new" ? null : editing}
            takenNames={takenNames(editing === "new" ? undefined : editing.id)}
            onSave={saveCommand}
            onClose={() => setEditing(null)}
            finalFocus={() => closeFocusTarget(editing)}
          />
        )}
      </section>
    );
  },
});
