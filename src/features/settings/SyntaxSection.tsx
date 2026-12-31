import {
  PencilSimpleIcon,
  PlusIcon,
  UploadSimpleIcon,
  XIcon,
} from "@phosphor-icons/react";
import { hashKey } from "@tanstack/react-query";
import { useSelector } from "@tanstack/react-store";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useRef, useState } from "react";
import { toast } from "sonner";
import {
  ignoreHeldEnter,
  landFocus,
  markSwapStop,
  useConfirmSwapFocus,
} from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { LabeledGroup } from "@/components/form/labeled-group";
import { HeldSwitch } from "@/components/held-switch";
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
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { LanguagePicker } from "@/features/diff/LanguagePicker";
import {
  type ImportedGrammar,
  type ImportResult,
  importGrammar,
} from "@/features/diff/lang-import";
import { supportedLanguages, toLangId } from "@/features/diff/syntax";
import { withForm } from "@/lib/form";
import { readTextFile } from "@/lib/git/api";
import type { CustomLanguage } from "@/lib/settings/api";
import { useUiStore } from "@/lib/stores/ui";
import { useSaveSharedSyntax, useSharedSyntax } from "@/lib/syntax/queries";
import {
  EMPTY_SYNTAX,
  type SyntaxChange,
  type SyntaxConfig,
  withOwnIds,
} from "@/lib/syntax/store";
import { toastError } from "@/lib/toast";
import { useLatestRef } from "@/lib/use-latest-ref";
import { cn } from "@/lib/utils";
import { settingsFormOpts } from "./settings-form";

const EMPTY_LANG: CustomLanguage = {
  id: "",
  name: "",
  keywords: "",
  lineComment: "",
  blockCommentStart: "",
  blockCommentEnd: "",
  stringDelimiters: "\"'`",
  caseInsensitive: false,
};

/** One opening of the language dialog, over the languages that the page showed then. Its
 *  identity tells two openings apart, so a save that answers late closes only the dialog
 *  it was started from. */
type LanguageEdit = { lang: CustomLanguage | null; page: CustomLanguage[] };

/** A language's name, empty where it has none: a shared file may leave it out, and the
 *  personal list comes unchecked, so there it can be of another type. */
const textName = ({ name }: CustomLanguage) =>
  typeof name === "string" ? name : "";

/** What a language is called on the page: its id where it has no name. */
const nameOf = (lang: CustomLanguage) => textName(lang).trim() || lang.id;

/** The personal config from the Settings draft. */
const personalSyntax = (
  syntaxMap: SyntaxConfig["syntaxMap"] | undefined,
  customLanguages: CustomLanguage[] | undefined,
) =>
  withOwnIds(
    { syntaxMap: syntaxMap ?? {}, customLanguages: customLanguages ?? [] },
    "personal",
  );

function uniqueId(base: string, taken: string[]): string {
  const root = base || "lang";
  const set = new Set(taken);
  if (!set.has(root)) return root;
  let n = 2;
  while (set.has(`${root}-${n}`)) n += 1;
  return `${root}-${n}`;
}

// Each change is made to the config as it is by then, which another change may
// have moved on from what the page showed.

/** The same for two languages that differ in nothing but the id or the order of keys. */
const holds = ({ id: _id, ...fields }: CustomLanguage) => hashKey([fields]);

const hasLanguage = (languages: CustomLanguage[], one: CustomLanguage) =>
  languages.some((lang) => lang.id === one.id && holds(lang) === holds(one));

/** The language that the `page` showed as `shown`, if it is still there. By what it holds
 *  before its id: once a merge brings another one with that id, the two don't keep the ids
 *  they had. Where two on the page held the same, only the id tells which it was. The id
 *  alone never leads to another one of the page: a pull that takes `shown` out can leave
 *  it to that one, which then isn't under its own id any more. */
function findShown(
  languages: CustomLanguage[],
  shown: CustomLanguage,
  page: CustomLanguage[],
) {
  const same = (lang: CustomLanguage) => holds(lang) === holds(shown);
  const byId = languages.find((lang) => lang.id === shown.id);
  if (byId && same(byId)) return byId;
  const alike = page.filter(same).length > 1 ? undefined : languages.find(same);
  if (alike || !byId) return alike;
  const isOther = page
    .filter((lang) => holds(lang) === holds(byId))
    .some((lang) => !hasLanguage(languages, lang));
  return isOther ? undefined : byId;
}

const withFreeId = (lang: CustomLanguage, others: CustomLanguage[]) => ({
  ...lang,
  id: uniqueId(
    lang.id || toLangId(lang.name),
    others.map((c) => c.id),
  ),
});

/** Maps `ext` to `langId`, a built-in language or one that the picker `offered`. One that
 *  the `page` doesn't show is from the other scope, so an equal one under another id isn't
 *  it. The config gets the language too when it doesn't hold it, so a shared file carries
 *  every language its mappings name. */
const mappingSet = (
  ext: string,
  langId: string,
  page: CustomLanguage[],
  offered: CustomLanguage[],
): SyntaxChange => {
  const chosen = offered.find((c) => c.id === langId);
  return ({ syntaxMap, customLanguages }) => {
    const map = (id: string) => ({ ...syntaxMap, [ext]: id });
    if (!chosen) return { syntaxMap: map(langId), customLanguages };
    if (page.includes(chosen)) {
      const held = findShown(customLanguages, chosen, page);
      if (held) return { syntaxMap: map(held.id), customLanguages };
    } else if (hasLanguage(customLanguages, chosen))
      return { syntaxMap: map(langId), customLanguages };
    // Clear of the other scope's ids too: a personal language hides one of the file's.
    const others = offered.filter((c) => c !== chosen);
    const added = withFreeId(chosen, [...customLanguages, ...others]);
    return {
      syntaxMap: map(added.id),
      customLanguages: [...customLanguages, added],
    };
  };
};

const mappingRemoved =
  (ext: string): SyntaxChange =>
  (current) => {
    const syntaxMap = { ...current.syntaxMap };
    delete syntaxMap[ext];
    return { ...current, syntaxMap };
  };

/** Of the language that the dialog `opened` with, only the fields change that were
 *  edited. A new one, or one that is gone, gets a free id here. */
const languageSaved =
  (lang: CustomLanguage, { lang: opened, page }: LanguageEdit): SyntaxChange =>
  (current) => {
    const { customLanguages } = current;
    const old = opened && findShown(customLanguages, opened, page);
    if (old) {
      const before = new Map(Object.entries(opened));
      const edits = Object.fromEntries(
        Object.entries(lang).filter(([key, v]) => v !== before.get(key)),
      );
      return {
        ...current,
        customLanguages: customLanguages.map((c) =>
          c === old ? { ...c, ...edits } : c,
        ),
      };
    }
    return {
      ...current,
      customLanguages: [...customLanguages, withFreeId(lang, customLanguages)],
    };
  };

/** Takes the mappings to the language with it. Once it is gone, those to its id can be
 *  another's, and stay then. */
const languageRemoved =
  (shown: CustomLanguage, page: CustomLanguage[]): SyntaxChange =>
  (current) => {
    const { syntaxMap, customLanguages } = current;
    const old = findShown(customLanguages, shown, page);
    const id = old?.id ?? shown.id;
    if (!old && customLanguages.some((c) => c.id === id)) return current;
    return {
      syntaxMap: Object.fromEntries(
        Object.entries(syntaxMap).filter(([, v]) => v !== id),
      ),
      customLanguages: customLanguages.filter((c) => c !== old),
    };
  };

/** One labelled import slot in the custom-language dialog. */
function ImportSlot({
  kind,
  hint,
  fileName,
  saving,
  onChoose,
}: {
  kind: string;
  hint: string;
  fileName?: string;
  /** The dialog's own save runs, so nothing may change its draft. */
  saving: boolean;
  onChoose: () => void;
}) {
  return (
    <div className="flex flex-col gap-1.5 rounded border bg-muted/30 p-2.5">
      <p className="truncate font-mono text-[11px]" title={fileName ?? kind}>
        {fileName ? `✓ ${fileName}` : kind}
      </p>
      <p className="text-[11px] text-muted-foreground">{hint}</p>
      <DisabledReasonButton
        type="button"
        variant="outline"
        size="sm"
        wrapperClassName="mt-0.5 w-full"
        className="w-full"
        disabled={saving}
        reason="Saving…"
        onClick={onChoose}
      >
        <UploadSimpleIcon /> {fileName ? "Replace…" : "Choose file…"}
      </DisabledReasonButton>
    </div>
  );
}

/** Add/edit dialog for one custom grammar; mounted with a key so each open
 *  starts from fresh local state. Can import comments/strings/keywords from a
 *  VSCode language-configuration.json or *.tmLanguage.json. */
function CustomLanguageDialog({
  initial,
  held,
  saving,
  onSave,
  onClose,
}: {
  initial: CustomLanguage | null;
  /** A write of the repository's file runs, this dialog's or another. */
  held: boolean;
  /** The running write is this dialog's own. It saves the draft as it was, so nothing
   *  in the form changes until it answers. */
  saving: boolean;
  onSave: (lang: CustomLanguage) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<CustomLanguage>(
    initial ? { ...initial, name: textName(initial) } : EMPTY_LANG,
  );
  const savingNow = useLatestRef(saving);
  // Filenames imported into each slot, for inline confirmation.
  const [imported, setImported] = useState<{ lc?: string; tm?: string }>({});
  const set = <K extends keyof CustomLanguage>(
    key: K,
    value: CustomLanguage[K],
  ) => setDraft((d) => ({ ...d, [key]: value }));

  const name = draft.name.trim();
  const builtinClash =
    !initial && supportedLanguages().includes(toLangId(name));

  // Pick one VSCode file, extract what we can, and merge it into the draft
  // (each import only fills the fields it found, so the slots accumulate).
  async function importFile() {
    try {
      const picked = await openDialog({
        multiple: false,
        filters: [{ name: "VSCode language config", extensions: ["json"] }],
      });
      if (typeof picked !== "string") return;
      const result: ImportResult | null = importGrammar(
        await readTextFile(picked),
      );
      if (!result) {
        toast.error("Couldn't read a grammar from that file");
        return;
      }
      // Started before Save: the draft that is being saved stays as it is.
      if (savingNow.current) return;
      setDraft((d) => ({
        ...d,
        ...result.fields,
        ...(result.grammar ? { tmGrammar: result.grammar } : {}),
      }));
      const fileName = picked.split(/[\\/]/).pop() ?? picked;
      const slot = result.kind === "tmLanguage" ? "tm" : "lc";
      setImported((p) => ({ ...p, [slot]: fileName }));
      if (result.grammar) {
        toast.success(`Loaded TextMate grammar from ${fileName}`);
      } else {
        const filled: ImportedGrammar = result.fields;
        toast.success(
          `Imported ${Object.keys(filled).join(", ")} from ${fileName}`,
        );
      }
    } catch (e) {
      toastError(e);
    }
  }

  function save() {
    // A name nobody edited stays as it is, spaces around it included.
    const edited = draft.name !== initial?.name;
    if (name) onSave({ ...draft, name: edited ? name : draft.name });
  }

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      <DialogContent className="sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle className="pr-8">
            {initial ? "Edit custom language" : "New custom language"}
          </DialogTitle>
          <DialogDescription>
            A lightweight grammar for diff highlighting — keywords, comments,
            strings, and numbers. Import from a VSCode file or fill it in by
            hand.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          <div className="space-y-2 rounded border border-dashed p-3">
            <p className="text-xs font-medium">
              Import from VSCode language files
            </p>
            <p className="text-[11px] text-muted-foreground">
              Each fills the fields below — import either, or both to combine.
              Edit anything afterward.
            </p>
            <div className="grid grid-cols-2 gap-2">
              <ImportSlot
                kind="language-configuration.json"
                hint="comments & strings"
                fileName={imported.lc}
                saving={saving}
                onChoose={importFile}
              />
              <ImportSlot
                kind=".tmLanguage.json"
                hint="keywords, comments & strings"
                fileName={imported.tm}
                saving={saving}
                onChoose={importFile}
              />
            </div>
          </div>

          {draft.tmGrammar && (
            <div className="flex items-center justify-between gap-3 rounded border border-success/30 bg-success/10 px-3 py-2 text-xs">
              <span className="text-success">
                ✓ Full TextMate grammar loaded — rendered with Shiki (VSCode
                fidelity). The fields below are ignored while it's loaded.
              </span>
              <DisabledReasonButton
                type="button"
                variant="ghost"
                size="sm"
                wrapperClassName="shrink-0"
                disabled={saving}
                reason="Saving…"
                onClick={() => set("tmGrammar", undefined)}
              >
                Remove grammar
              </DisabledReasonButton>
            </div>
          )}

          <div
            className={cn(
              "grid gap-x-8 gap-y-5 sm:grid-cols-2",
              draft.tmGrammar && "opacity-50",
            )}
          >
            {/* Left: identity + the long keyword list */}
            <div className="flex flex-col gap-5">
              <div className="space-y-2">
                <Label htmlFor="cl-name">Name</Label>
                <Input
                  id="cl-name"
                  readOnly={saving}
                  autoFocus
                  value={draft.name}
                  onChange={(e) => set("name", e.target.value)}
                  placeholder="Nip"
                />
                {builtinClash && (
                  <p className="text-xs text-warning">
                    A built-in language is already called “{toLangId(name)}”.
                    Saving will override it everywhere.
                  </p>
                )}
              </div>
              <div className="flex min-h-0 flex-1 flex-col gap-2">
                <Label htmlFor="cl-keywords">Keywords</Label>
                <Textarea
                  id="cl-keywords"
                  readOnly={saving}
                  value={draft.keywords}
                  onChange={(e) => set("keywords", e.target.value)}
                  placeholder="fn let const if else return match while …"
                  className="min-h-32 flex-1 font-mono"
                />
                <p className="text-xs text-muted-foreground">
                  Separated by spaces, commas, or new lines.
                </p>
              </div>
            </div>

            {/* Right: comments, strings, options */}
            <div className="flex flex-col gap-5">
              <LabeledGroup label="Comments">
                <div className="grid grid-cols-3 gap-2">
                  <div className="space-y-1.5">
                    <Label
                      htmlFor="cl-line"
                      className="text-[11px] font-normal text-muted-foreground"
                    >
                      Line
                    </Label>
                    <Input
                      id="cl-line"
                      readOnly={saving}
                      value={draft.lineComment}
                      onChange={(e) => set("lineComment", e.target.value)}
                      placeholder="//"
                      className="font-mono"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label
                      htmlFor="cl-block-start"
                      className="text-[11px] font-normal text-muted-foreground"
                    >
                      Block start
                    </Label>
                    <Input
                      id="cl-block-start"
                      readOnly={saving}
                      value={draft.blockCommentStart}
                      onChange={(e) => set("blockCommentStart", e.target.value)}
                      placeholder="/*"
                      className="font-mono"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label
                      htmlFor="cl-block-end"
                      className="text-[11px] font-normal text-muted-foreground"
                    >
                      Block end
                    </Label>
                    <Input
                      id="cl-block-end"
                      readOnly={saving}
                      value={draft.blockCommentEnd}
                      onChange={(e) => set("blockCommentEnd", e.target.value)}
                      placeholder="*/"
                      className="font-mono"
                    />
                  </div>
                </div>
              </LabeledGroup>

              <div className="space-y-2">
                <Label htmlFor="cl-strings">String delimiters</Label>
                <Input
                  id="cl-strings"
                  readOnly={saving}
                  value={draft.stringDelimiters}
                  onChange={(e) => set("stringDelimiters", e.target.value)}
                  placeholder={"\"'`"}
                  className="w-40 font-mono"
                />
                <p className="text-xs text-muted-foreground">
                  Each character starts and ends a string.
                </p>
              </div>

              <label
                className="flex cursor-pointer items-center gap-2 text-xs"
                title={saving ? "Saving…" : undefined}
              >
                <HeldSwitch
                  inLabel
                  heldReason={saving ? "Saving…" : undefined}
                  checked={draft.caseInsensitive}
                  onCheckedChange={(checked) => set("caseInsensitive", checked)}
                />
                Match keywords case-insensitively
              </label>
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <DisabledReasonButton
            onClick={save}
            // A refusal can answer while the Enter that pressed is still down.
            onKeyDown={ignoreHeldEnter}
            disabled={held || !name}
            reason={held ? "Saving…" : null}
          >
            {saving && <Spinner data-icon="inline-start" />}
            {initial ? "Save language" : "Add language"}
          </DisabledReasonButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export const SyntaxSection = withForm({
  ...settingsFormOpts,
  render: function SyntaxSectionRender({ form }) {
    const repoPath = useUiStore((s) => s.repoPath);
    const repoName = useUiStore((s) => s.repoName);
    const [scope, setScope] = useState<"global" | "repo">("global");
    const activeScope: "global" | "repo" = repoPath ? scope : "global";

    // Personal scope rides the Settings draft + Save bar (like every other
    // setting); the shared repo file saves immediately (it's a committed file,
    // same as branch-rules sharing).
    const globalMap = useSelector(form.store, (s) => s.values.syntaxMap);
    const globalLangs = useSelector(
      form.store,
      (s) => s.values.customLanguages,
    );
    const sharedSyntax = useSharedSyntax(repoPath);
    const saveShared = useSaveSharedSyntax(repoPath ?? "");

    const [newExt, setNewExt] = useState("");
    const [newLang, setNewLang] = useState("");
    const [editing, setEditing] = useState<LanguageEdit | null>(null);
    const extRef = useRef<HTMLInputElement>(null);
    const addRef = useRef<HTMLButtonElement>(null);
    // What the running write of the repository's file was started from.
    const [writing, setWriting] = useState<LanguageEdit | "mapping" | null>(
      null,
    );
    // Holds Add and Save, so a second press doesn't write the same text twice.
    // The writes themselves run one after another, each on the file as it is.
    const held =
      activeScope === "repo" && (writing !== null || saveShared.isPending);
    const latest = useLatestRef({ activeScope, newExt, newLang });
    // A removed mapping hands focus to the next row's language picker, else
    // the previous row's (never another Remove), else the new-extension field.
    const swapFocus = useConfirmSwapFocus();

    const personal = personalSyntax(globalMap, globalLangs);
    const config: SyntaxConfig =
      activeScope === "repo" ? (sharedSyntax.data ?? EMPTY_SYNTAX) : personal;
    const { syntaxMap, customLanguages } = config;

    // The mapping picker can reference a language from EITHER scope — the diff
    // renderer already merges both at highlight time (useEffectiveSyntax), so a
    // language defined under "Just me" should still be pickable in the repo
    // scope (and vice-versa). Edit/delete stays scope-aware (the list below only
    // shows the active scope's own languages).
    const otherLangs =
      activeScope === "repo"
        ? personal.customLanguages
        : (sharedSyntax.data?.customLanguages ?? []);
    const allLangs = (() => {
      const byId = new Map<string, CustomLanguage>();
      for (const l of otherLangs) byId.set(l.id, l);
      for (const l of customLanguages) byId.set(l.id, l); // active scope wins
      return [...byId.values()];
    })();

    function update(change: SyntaxChange) {
      if (activeScope === "repo") {
        if (repoPath) void saveShared.mutateAsync(change).catch(toastError);
      } else {
        const { syntaxMap, customLanguages } = form.state.values;
        const next = change(personalSyntax(syntaxMap, customLanguages));
        form.setFieldValue("syntaxMap", next.syntaxMap);
        form.setFieldValue("customLanguages", next.customLanguages);
      }
    }
    // For a change made of typed text. `onSaved` clears that text, so it runs
    // only once the change is in, and only while the scope and the repository it
    // was made in still show. "Just me" goes into the Settings draft at once.
    async function saveTyped(
      from: LanguageEdit | "mapping",
      change: SyntaxChange,
      onSaved: () => void,
    ) {
      if (activeScope !== "repo") {
        update(change);
        onSaved();
        return;
      }
      if (!repoPath || held) return;
      const { repoVisit } = useUiStore.getState();
      setWriting(from);
      await saveShared.mutateAsync(change).then(() => {
        if (
          latest.current.activeScope === "repo" &&
          useUiStore.getState().repoVisit === repoVisit
        ) {
          onSaved();
        }
      }, toastError);
      setWriting(null);
    }

    // Setting a mapping to a language borrowed from the OTHER scope copies that
    // language's definition into the active scope, so the mapping is self-
    // contained: the repo's .gitdesktop/syntax.json then carries every language
    // its mappings reference (teammates can resolve them), and personal mappings
    // stay portable across repos.
    const mapTo = (ext: string, langId: string) =>
      mappingSet(ext, langId, customLanguages, allLangs);

    const entries = Object.entries(syntaxMap).sort(([a], [b]) =>
      a.localeCompare(b),
    );

    function addMapping() {
      const ext = newExt.trim().toLowerCase().replace(/^\.+/, "");
      if (!ext || !newLang) return;
      void saveTyped("mapping", mapTo(ext, newLang), () => {
        const now = latest.current;
        if (now.newExt !== newExt || now.newLang !== newLang) return;
        // Empty fields disable Add natively, which would drop its focus.
        if (document.activeElement === addRef.current)
          landFocus(extRef.current);
        setNewExt("");
        setNewLang("");
      });
    }

    function saveLang(from: LanguageEdit, lang: CustomLanguage) {
      void saveTyped(from, languageSaved(lang, from), () =>
        setEditing((open) => (open === from ? null : open)),
      );
    }

    return (
      <section className="space-y-6">
        <div>
          <h2 className="text-sm font-medium">Syntax highlighting</h2>
          <p className="text-xs text-muted-foreground">
            Map a file extension to a language for diff highlighting — handy for
            wrapper extensions (a <code className="font-mono">.dbj</code> that's
            really JavaScript) or formats the diff viewer doesn't know yet. You
            can also set this per file from the diff toolbar.
          </p>
        </div>

        {repoPath && (
          <div className="space-y-1.5">
            <div className="inline-flex rounded-md border p-0.5 text-xs">
              <button
                type="button"
                aria-pressed={activeScope === "global"}
                className={cn(
                  "rounded px-2.5 py-1",
                  activeScope === "global"
                    ? "bg-accent font-medium text-accent-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => setScope("global")}
              >
                Just me
              </button>
              <button
                type="button"
                aria-pressed={activeScope === "repo"}
                className={cn(
                  "rounded px-2.5 py-1",
                  activeScope === "repo"
                    ? "bg-accent font-medium text-accent-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => setScope("repo")}
              >
                This repository
              </button>
            </div>
            <p className="text-xs text-muted-foreground">
              {activeScope === "repo"
                ? `Saved to ${repoName ?? "the repo"}'s .gitdesktop/syntax.json — commit it to share with your team. Your personal settings win on conflict.`
                : "Applies to every repository you open, just for you."}
            </p>
          </div>
        )}

        <div data-confirm-section className="space-y-3">
          <h3 className="text-xs font-medium text-muted-foreground">
            Extension mappings
          </h3>
          {entries.length === 0 && (
            <p className="text-xs text-muted-foreground">
              No mappings yet. Add one below.
            </p>
          )}
          <div className="space-y-2">
            {entries.map(([ext, lang]) => (
              <div
                key={ext}
                ref={markSwapStop("button")}
                data-confirm-row
                className="flex items-center gap-2"
              >
                <code className="w-24 shrink-0 rounded bg-muted px-2 py-1 font-mono text-xs">
                  .{ext}
                </code>
                <span className="text-muted-foreground">→</span>
                <LanguagePicker
                  value={lang}
                  onValueChange={(l) => update(mapTo(ext, l))}
                  customLanguages={allLangs}
                  triggerClassName="w-44"
                />
                <Button
                  ref={swapFocus(ext)}
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Remove .${ext} mapping`}
                  className="ml-auto"
                  onClick={() => update(mappingRemoved(ext))}
                >
                  <XIcon />
                </Button>
              </div>
            ))}
          </div>

          <div className="flex items-center gap-2 border-t pt-3">
            <Input
              ref={extRef}
              data-confirm-fallback
              value={newExt}
              onChange={(e) => setNewExt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  // A held Enter can land here after a removal; only a fresh
                  // press adds (under repo scope, that writes the shared file).
                  if (!e.repeat) addMapping();
                }
              }}
              placeholder="dbj"
              aria-label="File extension"
              className="w-24 font-mono"
            />
            <span className="text-muted-foreground">→</span>
            <LanguagePicker
              value={newLang}
              onValueChange={setNewLang}
              customLanguages={allLangs}
              autoLabel="Pick a language"
              onClear={() => setNewLang("")}
              triggerClassName="w-44"
            />
            <DisabledReasonButton
              ref={addRef}
              variant="outline"
              size="sm"
              wrapperClassName="ml-auto"
              disabled={held || !newExt.trim() || !newLang}
              reason={held ? "Saving…" : null}
              onKeyDown={ignoreHeldEnter}
              onClick={addMapping}
            >
              {held && writing === "mapping" ? <Spinner /> : <PlusIcon />} Add
            </DisabledReasonButton>
          </div>
        </div>

        <div className="space-y-3 border-t pt-4">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-medium text-muted-foreground">
              Custom languages
            </h3>
            <Button
              variant="outline"
              size="sm"
              onKeyDown={ignoreHeldEnter}
              onClick={() => setEditing({ lang: null, page: customLanguages })}
            >
              <PlusIcon /> Add custom language
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Define a minimal grammar for a language the viewer doesn't support
            (import one from a VSCode grammar), then map an extension to it
            above.
          </p>
          {customLanguages.length > 0 && (
            <div className="space-y-2">
              {customLanguages.map((cl) => (
                <div
                  key={cl.id}
                  className="flex items-center gap-2 rounded border px-3 py-2"
                >
                  <span className="font-medium">{nameOf(cl)}</span>
                  <code className="font-mono text-xs text-muted-foreground">
                    {cl.id}
                  </code>
                  <div className="ml-auto flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Edit ${nameOf(cl)}`}
                      onKeyDown={ignoreHeldEnter}
                      onClick={() =>
                        setEditing({ lang: cl, page: customLanguages })
                      }
                    >
                      <PencilSimpleIcon />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Remove ${nameOf(cl)}`}
                      onClick={() =>
                        update(languageRemoved(cl, customLanguages))
                      }
                    >
                      <XIcon />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {editing !== null && (
          <CustomLanguageDialog
            key={editing.lang?.id ?? "new"}
            initial={editing.lang}
            held={held}
            saving={held && writing === editing}
            onSave={(lang) => saveLang(editing, lang)}
            onClose={() => setEditing(null)}
          />
        )}
      </section>
    );
  },
});
