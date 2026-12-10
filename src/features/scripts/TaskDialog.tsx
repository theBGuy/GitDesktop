import {
  PlusIcon,
  SparkleIcon,
  WarningIcon,
  XIcon,
} from "@phosphor-icons/react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  lazy,
  type RefObject,
  Suspense,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  InlineConfirm,
  useConfirmSwapFocus,
} from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { LabeledGroup } from "@/components/form/labeled-group";
import { LazyPanelFallback } from "@/components/lazy-panel-fallback";
import { PathText } from "@/components/path-text";
import { SelectClipText } from "@/components/select-clip-text";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import {
  CREATING_DISCARD_BODY,
  type DiscardPrompt,
  SAVING_DISCARD_BODY,
  useDiscardGuard,
  useTextBaseline,
} from "@/components/use-discard-guard";
import { CREATE_PENDING_GENERATE_REASON } from "@/features/conversations/useAiStream";
import { clipTitleFromText } from "@/lib/clip-title";
import { isMac, isWindows } from "@/lib/hotkeys/binding";
import { useGenerateChord } from "@/lib/hotkeys/useGenerateChord";
import { ACT_PENDING_REASON } from "@/lib/offline-writes";
import {
  useDetectedInterpreters,
  useResolvedInterpreter,
} from "@/lib/scripts/interpreters";
import { useTaskRepoKeys } from "@/lib/scripts/queries";
import {
  scopeRepoLabel,
  TASK_SCOPE_GLOBAL,
  TASK_SCOPE_UNKNOWN,
  taskScope,
} from "@/lib/scripts/scope";
import {
  type FlipOutcome,
  pathOnScopeFlip,
  type ScopeKind,
} from "@/lib/scripts/script-path";
import {
  type ArgDoc,
  availableInterpreters,
  DEFAULT_INTERPRETER,
  INTERPRETERS,
  type Interpreter,
  interpreterForExt,
  type TaskDef,
  type TaskSource,
} from "@/lib/scripts/types";
import { useAiConfigured, useAiEnabled } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import {
  ARIA_DISABLED_CLASS,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { useRetained } from "@/lib/use-retained";
import { cn } from "@/lib/utils";
import { useAnalyzeScript } from "./useAnalyzeScript";
import { useGenerateScript } from "./useGenerateScript";

// CodeMirror is heavy; lazy-load it so its chunk stays off the boot path and only
// loads when the task editor first opens (same as the git-hooks editor).
const CodeEditor = lazy(() =>
  import("@/components/code-editor").then((m) => ({ default: m.CodeEditor })),
);

const INTERPRETER_LABELS: Record<string, string> = Object.fromEntries(
  INTERPRETERS.map((i) => [i.id, i.label]),
);

/** An arg-doc row in the editor: the doc plus a dialog-local key, so removing a
 *  row can't re-key its neighbours' inputs (index keys would). Stripped on save. */
type ArgDocRow = ArgDoc & { key: string };

const toRows = (docs: ArgDoc[]): ArgDocRow[] =>
  docs.map((d) => ({ ...d, key: crypto.randomUUID() }));

/** The documented arguments as the discard guard compares them: trimmed, in
 *  order, rows empty on both sides dropped, so an added row left blank is no change. */
const argDocsText = (rows: readonly ArgDoc[]): string =>
  JSON.stringify(
    rows
      .map((r) => [r.arg.trim(), r.description.trim()])
      .filter(([arg, d]) => arg !== "" || d !== ""),
  );

type DialogKind = "new" | "edit";

const DISCARD_PROMPTS: Record<DialogKind, DiscardPrompt> = {
  new: { kind: "draft" },
  edit: { kind: "changes", body: "The task stays as it was." },
};
/** An edit asked while an earlier open's save of the same task still runs: that
 *  save may still change the task, so the prompt falls back to the kind's own line. */
const OTHER_SAVE_PROMPT: DiscardPrompt = { kind: "changes", body: "" };
/** What a close asked during this dialog's own save says: the write carries on. */
const SAVING_BODY: Record<DialogKind, string> = {
  new: CREATING_DISCARD_BODY,
  edit: SAVING_DISCARD_BODY,
};
/** A close asked while the dialog's own Delete runs, which a discard can't stop. */
const DELETING_DISCARD_BODY = "The task is already being deleted.";
/** Why Analyze and Generate wait while the dialog's own save runs: they write
 *  the fields that save already sent. */
const SAVE_PENDING_REASON: Record<DialogKind, string> = {
  new: CREATE_PENDING_GENERATE_REASON,
  edit: ACT_PENDING_REASON,
};

/**
 * How a draft scoped outside the open repo describes itself: its Select option,
 * and why the two repo-reading file controls are held. A malformed stored scope
 * names no repository to open, so its copy points at the repair — pick a scope —
 * rather than at a repo that doesn't exist.
 */
function elsewhereScopeCopy(scope: string): {
  optionLabel: string;
  chooseReason: string;
  analyzeReason: string;
} {
  if (scope === TASK_SCOPE_UNKNOWN) {
    // Both controls clear the same way, so they share one sentence.
    const repair =
      "This task's saved scope is unreadable — choose where it's available first";
    return {
      optionLabel: "Unreadable saved scope",
      chooseReason: repair,
      analyzeReason: repair,
    };
  }
  const label = scopeRepoLabel(scope);
  return {
    optionLabel: `${label} — other repository`,
    chooseReason: `Scoped to "${label}" — open that repository to pick a script from it`,
    analyzeReason: `Scoped to "${label}" — open that repository to read its script`,
  };
}

/** What the **Script file** field means in each scope: a repo-scoped task keeps a
 *  path relative to its own root, while one offered everywhere has no root to
 *  resolve against, so a typed relative path follows whichever repo is open. */
const PATH_HINT: Record<"repo" | "global", string> = {
  repo: "Relative to the repository root — runs the live file, so edits to it take effect on the next run.",
  global:
    "Choosing a file saves its full path; a path you type resolves against whichever repository is open. Either way it runs the live file, so edits to it take effect on the next run.",
};

/** The note a switch to all repositories leaves under **Script file**. `sig` is
 *  the path it was produced for: the note (and the flip-back restore and **Keep
 *  relative** a "repaired" one arms) retires once the path or global scope moves. */
type FlipNote = Exclude<FlipOutcome, { kind: "none" }> & { sig: string };

const FLIP_NOTE: Record<FlipNote["kind"], string> = {
  repaired: "Saved as the full path so this file runs from every repository.",
  unrepairable:
    "This path is relative, so it resolves against whichever repository is open. Choose the file to save its full path.",
};

/** A scope value as the path repair and the dialog's scope locals read it: only
 *  "this repository" names a root (the open checkout) to make a path full. */
function scopeKindOf(value: string, repoKeys: readonly string[]): ScopeKind {
  if (value === TASK_SCOPE_GLOBAL) return "global";
  if (repoKeys.includes(value)) return "this-repo";
  if (value === TASK_SCOPE_UNKNOWN) return "unknown";
  return "elsewhere";
}

/** Make a picked absolute path relative to the repo root when it's inside it, so a
 *  task like `scripts/release.mjs` works in any repo that has it. Outside the repo,
 *  keep the absolute path (it's machine-specific). A null `repoRoot` means there is
 *  no root to be relative to — no repo open, or a draft scoped to every repository.
 *  Windows and macOS paths compare case-insensitively; Windows paths store forward
 *  slashes, while POSIX ones keep `\` as picked since it is a filename character. */
function toRepoRelative(picked: string, repoRoot: string | null): string {
  const norm = (p: string) => (isWindows ? p.replace(/\\/g, "/") : p);
  const p = norm(picked);
  if (!repoRoot) return p;
  const root = norm(repoRoot).replace(/\/+$/, "");
  // Windows and macOS default to case-insensitive filesystems; Linux is
  // case-sensitive, so folding the prefix there could wrongly relativize a
  // sibling directory that differs only in case.
  const fold = (s: string) => (isWindows || isMac ? s.toLowerCase() : s);
  return fold(p).startsWith(`${fold(root)}/`) ? p.slice(root.length + 1) : p;
}

/**
 * Create or edit a task. The parent owns open state + persistence: `onSave`
 * receives the full task (with a stable id) and `onDelete` its id. A task's script
 * is either an **existing file** in the repo (run in place) or an **inline** body;
 * inline bodies can be AI-generated, and **Analyze with AI** documents either kind
 * (name, description, accepted arguments) from the script itself. Definitions are
 * app-data only — never repo content.
 */
export function TaskDialog({
  task,
  open,
  onOpenChange,
  onSave,
  onDelete,
  deletePending,
  savePending,
  isSavePending,
  otherSavePending,
  focusRoot,
}: {
  /** An existing task to edit, `"new"` to create, or null when closed. */
  task: TaskDef | "new" | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (task: TaskDef) => void;
  /** Resolves true once the task is gone, false when the delete failed. */
  onDelete: (id: string) => Promise<boolean>;
  /** The delete write is in flight; holds the confirm so it can't fire twice. */
  deletePending: boolean;
  /** This open's own save call is awaiting: text is read-only and the
   *  generators wait until it settles. */
  savePending: boolean;
  /** The same fact read live, for the discard prompt asked during the save. */
  isSavePending: () => boolean;
  /** A save of this task started by an earlier open is still in flight. */
  otherSavePending: boolean;
  /** The task list behind this dialog, where its close lands focus. */
  focusRoot: RefObject<HTMLElement | null>;
}) {
  const editing = task !== "new" && task !== null ? task : null;
  const shownTask = useRetained(task);
  const shownEditing =
    shownTask !== "new" && shownTask !== null ? shownTask : null;
  const repoPath = useUiStore((s) => s.repoPath);
  const openSettings = useUiStore((s) => s.openSettings);
  const aiEnabled = useAiEnabled();
  const aiConfigured = useAiConfigured();
  const scriptGen = useGenerateScript(repoPath ?? "");
  const scriptAnalyze = useAnalyzeScript(repoPath ?? "");
  // Which interpreters are actually installed — shown per-option so you can see
  // what a task can run with, and warned about when the chosen one is missing.
  const detected = useDetectedInterpreters();
  const options = availableInterpreters();

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [interpreter, setInterpreter] =
    useState<Interpreter>(DEFAULT_INTERPRETER);
  const [sourceKind, setSourceKind] = useState<TaskSource["kind"]>("file");
  const [path, setPath] = useState("");
  const [body, setBody] = useState("");
  const [args, setArgs] = useState("");
  const [argDocs, setArgDocs] = useState<ArgDocRow[]>([]);
  const [describe, setDescribe] = useState("");
  const [confirmBeforeRun, setConfirmBeforeRun] = useState(true);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const swapFocus = useConfirmSwapFocus();
  // Confirmed deletes per task id; only a failure gives one back. While any
  // holds, the close lands on "New task" (a row's Enter runs its task), since a
  // deleted row can outlive the settle by a render; ids are UUIDs, never reused.
  const deleteCountsRef = useRef<Map<string, number> | null>(null);
  const deleteCounts = () => (deleteCountsRef.current ??= new Map());
  // Deletes per task id still awaiting, given back on either outcome: unlike
  // `deleteCounts`, a landed delete leaves nothing here.
  const deletingRef = useRef<Map<string, number> | null>(null);
  const deleting = () => (deletingRef.current ??= new Map());
  // The same counts for render: the shown task's text holds while its delete runs.
  const [deletingIds, setDeletingIds] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const baseline = useTextBaseline<
    "name" | "description" | "path" | "body" | "args" | "describe" | "argDocs"
  >();
  // Set by "Set up AI to generate" once it asked; only a confirmed Discard of
  // that prompt reads it, every other close attempt clears it.
  const settingsAfterDiscard = useRef(false);
  const [scope, setScope] = useState<string>(TASK_SCOPE_GLOBAL);
  const [flipNote, setFlipNote] = useState<FlipNote | null>(null);
  const pathInputRef = useRef<HTMLInputElement>(null);

  // Scope lookup keys for the open repo: [repoPath] while its identity resolves,
  // [repoPath, identity] once it does. The canonical value the "This repository"
  // option stores is the most-preferred (last) key — the identity once resolved,
  // matching what the store folds a written scope onto.
  const { keys: repoKeys } = useTaskRepoKeys(repoPath);
  const thisRepoKey = repoKeys.length ? repoKeys[repoKeys.length - 1] : null;
  const draftKind = scopeKindOf(scope, repoKeys);
  // A draft offered everywhere has no repo root to resolve a script path against
  // — the one discriminant behind how the picker stores a path and how the field
  // describes itself.
  const isGlobalDraft = draftKind === "global";
  // A legacy raw-path scope for the OPEN repo reads as "this repository" too
  // (repoKeys carries both forms), so it selects that option rather than falling
  // through to the other-repository one.
  const scopedToThisRepo = draftKind === "this-repo";
  // The draft belongs to a repo that isn't the one open behind this dialog. Read
  // from the DRAFT, not the saved task, so re-scoping to this repository releases
  // the file-source controls in the same keystroke that adopts the task.
  const scopedElsewhere = draftKind === "elsewhere" || draftKind === "unknown";
  // Set during render: React's derived-state reset, so a stale note never
  // commits. Retiring on the first mismatch keeps a path that returns to `sig`
  // from resurrecting it.
  if (flipNote && (flipNote.sig !== path || !isGlobalDraft)) setFlipNote(null);
  const shownFlipNote =
    flipNote && flipNote.sig === path && isGlobalDraft ? flipNote : null;
  // One source for every string a foreign scope produces here — the option label
  // and both file-control reasons — so they can't disagree about what it is.
  const elsewhereCopy = elsewhereScopeCopy(scope);
  const scopeOptions: { value: string; label: string }[] = [
    { value: TASK_SCOPE_GLOBAL, label: "All repositories" },
  ];
  if (repoPath && thisRepoKey)
    scopeOptions.push({
      value: thisRepoKey,
      label: `This repository — ${scopeRepoLabel(repoPath)}`,
    });
  // A scope pointing at a DIFFERENT repo needs an option of its own: without one
  // the Select can't represent its own value, and saving an untouched edit would
  // silently re-scope the task to whatever the trigger happened to show. The value
  // stays the stored scope verbatim whatever the label says.
  if (scopedElsewhere)
    scopeOptions.push({ value: scope, label: elsewhereCopy.optionLabel });
  // The Select's value must equal an option value: normalize a this-repo scope
  // held under a non-canonical key onto the option's canonical one. The
  // `?? scope` arm is type-level only — `scopedToThisRepo` implies repoKeys is
  // non-empty, which TS can't narrow across the check.
  const selectedScope = scopedToThisRepo ? (thisRepoKey ?? scope) : scope;
  const scopeItems = Object.fromEntries(
    scopeOptions.map((o) => [o.value, o.label]),
  );

  // The cheap `detected` pass above only checks PATH + known install dirs, so it
  // misses nvm/fnm-managed binaries when the app was launched from Finder/Dock
  // (launchd's minimal PATH). For the SELECTED interpreter, confirm the way an
  // actual run resolves it (login shell) before warning.
  const cheapSelectedPath = detected.data?.get(interpreter)?.path ?? null;
  const cheapMissed = detected.isSuccess && cheapSelectedPath === null;
  // Only confirm off Windows — there `resolve_named` reduces to the same
  // `find_executable` the cheap pass already ran (no login-shell probe), so a
  // confirm can never change the outcome. And only while the editor is open (the
  // dialog stays mounted across close, so `open` keeps a stale selection from
  // probing) and the cheap pass missed — so we never spawn a shell we don't need.
  const needsConfirm = open && !isWindows && cheapMissed;
  const confirmed = useResolvedInterpreter(interpreter, needsConfirm);
  // Authoritative path for the selected interpreter: cheap hit, else the confirm.
  const selectedPath = cheapSelectedPath ?? confirmed.data ?? null;
  const selectedResolving = needsConfirm && confirmed.isLoading;
  // Missing = the cheap pass found nothing AND either we're not confirming
  // (Windows / dialog closed → cheap detection is authoritative) or the
  // login-shell confirm also came back empty. While a confirm is in flight it is
  // not yet "missing" — that window is `selectedResolving` instead.
  const selectedMissing =
    cheapMissed &&
    (needsConfirm ? confirmed.isSuccess && confirmed.data == null : true);

  // Seed the fields when a task (or "new") opens. Keyed on the dialog opening so
  // reopening the same task re-seeds from the saved value, discarding stray edits.
  const seededFor = useRef<string | null>(null);
  const cancelGenerate = scriptGen.cancel;
  const cancelAnalyze = scriptAnalyze.cancel;
  useEffect(() => {
    if (!open) {
      seededFor.current = null;
      settingsAfterDiscard.current = false;
      // Abort any in-flight Generate/Analyze: this component instance stays
      // mounted across open/close (only the Dialog hides), so a stream left
      // running would resolve into whichever task is opened NEXT — its
      // callbacks write through the same state setters.
      cancelGenerate();
      cancelAnalyze();
      return;
    }
    const key = editing?.id ?? "new";
    if (seededFor.current === key) return;
    seededFor.current = key;
    settingsAfterDiscard.current = false;
    const seed = {
      name: editing?.name ?? "",
      description: editing?.description ?? "",
      path: editing?.source.kind === "file" ? editing.source.path : "",
      body: editing?.source.kind === "inline" ? editing.source.body : "",
      args: editing?.args ?? "",
      describe: "",
    };
    const seedDocs = editing?.argDocs ?? [];
    // The discard guard compares against exactly what this open seeds.
    baseline.mark({ ...seed, argDocs: argDocsText(seedDocs) });
    setName(seed.name);
    setDescription(seed.description);
    setInterpreter(editing?.interpreter ?? DEFAULT_INTERPRETER);
    setSourceKind(editing?.source.kind ?? "file");
    setPath(seed.path);
    setBody(seed.body);
    setArgs(seed.args);
    setArgDocs(toRows(seedDocs));
    setDescribe(seed.describe);
    setConfirmBeforeRun(editing?.confirmBeforeRun ?? true);
    setConfirmDelete(false);
    // The task's stored scope verbatim; a new task belongs to the open repo.
    // Whether that value is the canonical "this repository" key is decided at
    // render (`selectedScope`), so a scope seeded before the identity resolved
    // still lands on the right option once it does.
    setScope(editing ? taskScope(editing) : (thisRepoKey ?? TASK_SCOPE_GLOBAL));
    setFlipNote(null);
  }, [open, editing, cancelGenerate, cancelAnalyze, thisRepoKey, baseline]);

  const trimmedName = name.trim();
  // Saving mid-stream would persist a half-written script, so an in-flight
  // generate/analyze blocks it just like an empty name does.
  const canSave =
    trimmedName !== "" &&
    (sourceKind === "file" ? path.trim() !== "" : body.trim() !== "") &&
    !scriptGen.generating &&
    !scriptAnalyze.analyzing;
  const canAnalyze =
    sourceKind === "file" ? path.trim() !== "" : body.trim() !== "";
  const analyzeEmptyReason =
    sourceKind === "file"
      ? "Choose a script file first"
      : "Write or generate a script first";
  // The file-source controls read the OPEN repo's tree — the picker relativizes
  // against it and the analyzer reads through it — so on a task scoped elsewhere
  // they would resolve a foreign relative path against the wrong checkout. An
  // identity key can't be reversed to a checkout path (the owning repo may not be
  // on disk at all), so the controls are held rather than retargeted. Inline
  // sources are repo-independent and stay live.
  const chooseBlockedReason = scopedElsewhere
    ? elsewhereCopy.chooseReason
    : null;
  const analyzeBlockedReason =
    scopedElsewhere && sourceKind === "file"
      ? elsewhereCopy.analyzeReason
      : null;

  // The dialog's own save or its delete of the shown task is sending: the text,
  // every control that writes it and both generators hold until it settles.
  const textHeld =
    savePending || (editing !== null && (deletingIds.get(editing.id) ?? 0) > 0);

  // Every path and row writer below refuses while `textHeld`: a held control can
  // still be reached by a key already in flight.
  async function choose() {
    if (textHeld) return;
    const picked = await openDialog({
      title: "Choose a script to run",
      defaultPath: repoPath ?? undefined,
    });
    if (typeof picked !== "string") return;
    // Relativizing a global task's pick would store a path that resolves inside
    // whichever repo happens to be open at run time, so it keeps the full path.
    setPath(toRepoRelative(picked, isGlobalDraft ? null : repoPath));
    // Pre-select the interpreter from the extension (still overridable).
    const guess = interpreterForExt(picked);
    if (guess) setInterpreter(guess);
  }

  function changeScope(v: string) {
    if (textHeld) return;
    // Base UI reports a re-pick of the shown option too; that isn't a move, so
    // it must not dismiss a note the field still matches. The repair follows the
    // held `path`, not the visible source kind: it survives a detour through
    // Inline and is what Save stores on return (an empty path yields nothing).
    if (v !== selectedScope) {
      const to = scopeKindOf(v, repoKeys);
      const outcome = pathOnScopeFlip({
        from: draftKind,
        to,
        path,
        repoRoot: repoPath,
      });
      if (outcome.kind === "repaired") setPath(outcome.path);
      // Moving back undoes only an untouched rewrite; anything the user has
      // since typed or picked is theirs, absolute or not.
      else if (to === "this-repo" && shownFlipNote?.kind === "repaired")
        setPath(shownFlipNote.from);
      setFlipNote(
        outcome.kind === "none"
          ? null
          : {
              ...outcome,
              sig: outcome.kind === "repaired" ? outcome.path : path,
            },
      );
    }
    setScope(v);
  }

  function keepRelative() {
    if (textHeld || flipNote?.kind !== "repaired") return;
    setPath(flipNote.from);
    // The button unmounts with the note; the field it restored keeps focus off
    // <body>.
    pathInputRef.current?.focus();
  }

  // Shared by the Generate button, the describe field's Enter key, and the
  // generate chord.
  function runGenerate() {
    scriptGen.generate({
      description: describe,
      interpreter,
      onBody: setBody,
    });
  }
  // The generate chord drives Generate — never Analyze, which documents an
  // existing script rather than writing one. Mounted on DialogContent so it also
  // covers the X close button (a SIBLING of the fields inside the Popup). It is
  // swallowed here whenever it may fire (the hook mirrors the global listener's
  // own guards), including the file-source case where there's no Generate at
  // all, so the global generate-commit-message action can't run behind the
  // dialog.
  const generateEnabled =
    sourceKind === "inline" &&
    aiEnabled &&
    aiConfigured &&
    describe.trim() !== "" &&
    !scriptGen.generating &&
    !textHeld;
  const generateChord = useGenerateChord({
    enabled: generateEnabled,
    run: runGenerate,
  });

  const kind: DialogKind = shownEditing ? "edit" : "new";
  const saveHeldReason = textHeld ? SAVE_PENDING_REASON[kind] : null;
  // A scope flip can rewrite the path, so the picker holds with the text: by
  // readOnly and a gated open, never Base UI's `disabled`, which would take the
  // trigger and its reason out of the tab order (HeldRoleSelect's idiom).
  const scopeHold = useDisabledReason({
    disabled: textHeld,
    reason: saveHeldReason,
  });
  const [scopeOpen, setScopeOpen] = useState(false);
  if (textHeld && scopeOpen) setScopeOpen(false);
  function isDirty(): boolean {
    // Every close attempt reads this before it can ask, so a prompt asked by
    // any other route never continues to Settings.
    settingsAfterDiscard.current = false;
    return baseline.changed({
      name,
      description,
      path,
      body,
      args,
      describe,
      argDocs: argDocsText(argDocs),
    });
  }
  const guard = useDiscardGuard({
    open,
    isDirty,
    prompt: otherSavePending ? OTHER_SAVE_PROMPT : DISCARD_PROMPTS[kind],
    sendingBody: () => {
      if (isSavePending()) return SAVING_BODY[kind];
      if (editing && (deleting().get(editing.id) ?? 0) > 0)
        return DELETING_DISCARD_BODY;
      return null;
    },
    onOpenChange: (next) => {
      onOpenChange(next);
      // Side effect: the confirmed Discard of the prompt "Set up AI to
      // generate" asked goes on to Settings, once.
      if (!next && settingsAfterDiscard.current) {
        settingsAfterDiscard.current = false;
        openSettings("ai");
      }
    },
    // Ahead of the close, so no chunk lands between the answer and the close
    // effect's own abort.
    onDiscard: () => {
      scriptGen.cancel();
      scriptAnalyze.cancel();
    },
  });

  function runAnalyze() {
    scriptAnalyze.analyze({
      interpreter,
      ...(sourceKind === "file" ? { path: path.trim() } : { body }),
      onResult: (r) => {
        // Fill what the analysis produced; leave anything it couldn't derive
        // untouched (and never clear hand-written docs on an empty result).
        if (r.name) setName(r.name);
        if (r.description) setDescription(r.description);
        if (r.argDocs.length > 0) setArgDocs(toRows(r.argDocs));
      },
    });
  }

  function updateRow(key: string, patch: Partial<ArgDoc>) {
    setArgDocs((rows) =>
      rows.map((r) => (r.key === key ? { ...r, ...patch } : r)),
    );
  }

  function save() {
    if (!canSave || textHeld) return;
    const source: TaskSource =
      sourceKind === "file"
        ? { kind: "file", path: path.trim() }
        : { kind: "inline", body };
    onSave({
      id: editing?.id ?? crypto.randomUUID(),
      name: trimmedName,
      description: description.trim(),
      interpreter,
      source,
      args: args.trim(),
      argDocs: argDocs
        .filter((r) => r.arg.trim() !== "")
        .map(({ arg, description: d }) => ({
          arg: arg.trim(),
          description: d,
        })),
      confirmBeforeRun,
      scope: selectedScope,
      // Confirmations are the run surface's to record; the editor carries the
      // task's existing ones through untouched.
      runConfirmedIn: editing?.runConfirmedIn ?? [],
    });
  }

  // Resolved at close against the panel behind the dialog: the edited task's
  // own row while it is listed, else "New task"; null leaves Base UI's default.
  function closeFocusTarget(): HTMLElement | null {
    const root = focusRoot.current;
    const newTask = () =>
      root?.querySelector<HTMLElement>('[aria-label="New task"]') ?? null;
    if (shownEditing === null || (deleteCounts().get(shownEditing.id) ?? 0) > 0)
      return newTask();
    const id = CSS.escape(shownEditing.id);
    return (
      root?.querySelector<HTMLElement>(`[data-row="${id}"]`) ??
      root?.querySelector<HTMLElement>(`[data-row="other-${id}"]`) ??
      newTask()
    );
  }

  return (
    <Dialog open={open} onOpenChange={guard.onOpenChange}>
      <DialogContent
        className="max-h-[85vh] overflow-y-auto sm:max-w-2xl"
        onKeyDown={generateChord.onKeyDown}
        finalFocus={closeFocusTarget}
      >
        <DialogHeader>
          <DialogTitle className="pr-8">
            {shownEditing ? "Edit task" : "New task"}
          </DialogTitle>
          <DialogDescription>
            A saved script you can run from here without a terminal. Point it at
            an existing script in the repo, or write one inline. Either way it
            runs in the repository's folder.
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-[1fr_auto] gap-3">
          <div className="min-w-0 space-y-1.5">
            <Label htmlFor="task-name">Name</Label>
            <Input
              id="task-name"
              autoFocus
              value={name}
              readOnly={textHeld}
              onChange={(e) => setName(e.target.value)}
              placeholder="Release"
              autoComplete="off"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="task-interpreter">Run with</Label>
            <Select
              items={INTERPRETER_LABELS}
              value={interpreter}
              onValueChange={(v) => v && setInterpreter(v as Interpreter)}
            >
              <SelectTrigger id="task-interpreter" className="w-48">
                <SelectValue />
              </SelectTrigger>
              {/* Wider than the trigger: the popup defaults to the trigger's
                  width (w-(--anchor-width)) and hard-clips overflow, which cut
                  the detected interpreter paths mid-character. 320px gives the
                  paths room; anything longer still middle-truncates inside the
                  span (max-w-64) with its clipped-only tooltip. */}
              <SelectContent className="w-80">
                {options.map((i) => {
                  // The selected interpreter reflects the login-shell confirm (what
                  // a run actually resolves); others stay on cheap PATH detection.
                  const isSelected = i.id === interpreter;
                  const found = isSelected
                    ? selectedPath
                    : (detected.data?.get(i.id)?.path ?? null);
                  const missing = isSelected
                    ? selectedMissing
                    : detected.isSuccess &&
                      (detected.data?.get(i.id)?.path ?? null) === null;
                  return (
                    <SelectItem key={i.id} value={i.id}>
                      <span className="flex flex-col">
                        <span className="flex items-center gap-1.5">
                          {i.label}
                          {missing && (
                            <span className="text-[10px] text-muted-foreground">
                              · not detected
                            </span>
                          )}
                        </span>
                        {found ? (
                          // max-w-64 self-bounds the row against ItemText's
                          // `min-width: auto` floor, which no truncate inside a
                          // Select popup engages without.
                          <PathText
                            path={found}
                            className="max-w-64 font-mono text-[10px] text-muted-foreground"
                          />
                        ) : isSelected && selectedResolving ? (
                          <span className="text-[11px] text-muted-foreground">
                            Checking your shell…
                          </span>
                        ) : (
                          <span className="text-[11px] text-muted-foreground">
                            {i.hint}
                          </span>
                        )}
                      </span>
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
          </div>
        </div>

        {selectedResolving && (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Spinner className="size-3" />
            Checking your shell for{" "}
            {INTERPRETER_LABELS[interpreter] ?? interpreter}…
          </p>
        )}
        {selectedMissing && (
          <p className="text-xs text-warning">
            {INTERPRETER_LABELS[interpreter] ?? interpreter} isn't installed, or
            GitDesktop can't find it — install it, or make sure it's on your
            shell's PATH, then use Settings → About → Re-check.
          </p>
        )}

        <div className="space-y-1.5">
          <Label htmlFor="task-description">
            Description{" "}
            <span className="font-normal text-muted-foreground">
              (optional)
            </span>
          </Label>
          <Input
            id="task-description"
            value={description}
            readOnly={textHeld}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="What running this does, in a sentence"
            autoComplete="off"
          />
        </div>

        {/* No repo open means no choice to offer — the task stays global. */}
        {repoPath && (
          <div className="space-y-1.5">
            <Label htmlFor="task-scope">Available in</Label>
            <div
              className={cn(
                scopeHold.blockedReason !== null && "cursor-not-allowed",
              )}
              title={scopeHold.wrapperTitle}
            >
              <Select
                // Without `items`, Base UI's SelectValue renders the RAW value —
                // for an identity-keyed scope that's a bare "…/.git" path. The
                // map makes the trigger show the option label.
                items={scopeItems}
                value={selectedScope}
                onValueChange={(v) => v && changeScope(v)}
                readOnly={textHeld}
                open={scopeOpen}
                onOpenChange={(next) => {
                  if (!textHeld) setScopeOpen(next);
                }}
              >
                <SelectTrigger
                  id="task-scope"
                  className={cn("w-full", ARIA_DISABLED_CLASS)}
                  aria-disabled={textHeld || undefined}
                  aria-describedby={scopeHold.describedBy}
                >
                  <SelectValue onMouseEnter={clipTitleFromText} />
                </SelectTrigger>
                <SelectContent>
                  {scopeOptions.map((o) => (
                    <SelectItem key={o.value} value={o.value}>
                      <SelectClipText>{o.label}</SelectClipText>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {/* `hidden`, not sr-only: a description may point at hidden text,
                  and an sr-only copy would be read again after the trigger. */}
              {scopeHold.blockedReason !== null && (
                <span id={scopeHold.reasonId} hidden>
                  {scopeHold.blockedReason}
                </span>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              A task is offered in the repository it belongs to. Choose all
              repositories to reach it from every repo you open.
            </p>
          </div>
        )}

        {/* Source: an existing file, or an inline body — with the AI analyzer
            alongside, since it documents whichever source is active. */}
        <div className="flex items-center justify-between gap-2">
          <div className="inline-flex w-fit rounded-md border p-0.5 text-xs">
            {(
              [
                ["file", "Existing file"],
                ["inline", "Inline script"],
              ] as const
            ).map(([kind, label]) => (
              <button
                key={kind}
                type="button"
                // The flip note stays: `path` survives the switch, so on return
                // the note still describes the field.
                onClick={() => setSourceKind(kind)}
                className={cn(
                  "rounded px-2.5 py-1 transition-colors",
                  sourceKind === kind
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {label}
              </button>
            ))}
          </div>
          {aiEnabled &&
            aiConfigured &&
            (scriptAnalyze.analyzing ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="text-muted-foreground"
                onClick={scriptAnalyze.cancel}
              >
                <Spinner data-icon="inline-start" />
                Analyzing…
              </Button>
            ) : (
              <DisabledReasonButton
                type="button"
                variant="ghost"
                size="xs"
                className="text-muted-foreground"
                disabled={
                  !canAnalyze || analyzeBlockedReason !== null || textHeld
                }
                reason={
                  textHeld
                    ? SAVE_PENDING_REASON[kind]
                    : (analyzeBlockedReason ?? analyzeEmptyReason)
                }
                title="Read the script and fill in the name, description, and documented arguments"
                onClick={runAnalyze}
              >
                <SparkleIcon data-icon="inline-start" />
                Analyze with AI
              </DisabledReasonButton>
            ))}
        </div>

        {sourceKind === "file" ? (
          <div className="space-y-1.5">
            <Label htmlFor="task-path">Script file</Label>
            <div className="flex gap-2">
              <Input
                ref={pathInputRef}
                id="task-path"
                className="flex-1 font-mono"
                value={path}
                readOnly={textHeld}
                onChange={(e) => setPath(e.target.value)}
                placeholder="scripts/release.mjs"
                autoComplete="off"
                spellCheck={false}
              />
              <DisabledReasonButton
                type="button"
                variant="outline"
                disabled={textHeld || chooseBlockedReason !== null}
                reason={saveHeldReason ?? chooseBlockedReason}
                onClick={choose}
              >
                Choose…
              </DisabledReasonButton>
            </div>
            {/* Mounted empty whenever the file source shows: a live region
                inserted together with its text isn't announced. `empty:mb-0`
                drops the stack gap an empty region would otherwise add. A note
                set while Inline was shown is hidden until the file source
                returns. */}
            <div
              role="status"
              aria-live="polite"
              className="text-xs empty:mb-0"
            >
              {shownFlipNote?.kind === "repaired" && (
                <p className="flex flex-wrap items-center gap-x-2 text-muted-foreground">
                  <span>{FLIP_NOTE.repaired}</span>
                  <DisabledReasonButton
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={textHeld}
                    reason={saveHeldReason}
                    onClick={keepRelative}
                  >
                    Keep relative
                  </DisabledReasonButton>
                </p>
              )}
              {shownFlipNote?.kind === "unrepairable" && (
                // Icon + text, never color alone (WCAG AA).
                <p className="flex items-start gap-1.5 text-warning">
                  <WarningIcon
                    weight="fill"
                    className="mt-0.5 size-3.5 shrink-0"
                  />
                  <span className="min-w-0">{FLIP_NOTE.unrepairable}</span>
                </p>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {PATH_HINT[isGlobalDraft ? "global" : "repo"]}
            </p>
          </div>
        ) : (
          <LabeledGroup
            label="Script"
            className="space-y-1.5"
            actions={
              <>
                {aiEnabled &&
                  !aiConfigured &&
                  (scriptGen.generating ? null : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="text-muted-foreground"
                      title="Connect an AI provider to generate scripts"
                      onClick={() => {
                        if (!isDirty()) {
                          onOpenChange(false);
                          openSettings("ai");
                          return;
                        }
                        // Set after requestClose: an ask's isDirty read clears it,
                        // and a close already under way asks nothing.
                        guard.requestClose();
                        settingsAfterDiscard.current = true;
                      }}
                    >
                      <SparkleIcon data-icon="inline-start" />
                      Set up AI to generate
                    </Button>
                  ))}
                {aiEnabled && aiConfigured && scriptGen.generating && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="text-muted-foreground"
                    onClick={scriptGen.cancel}
                  >
                    <Spinner data-icon="inline-start" />
                    Generating…
                  </Button>
                )}
              </>
            }
          >
            {aiEnabled && aiConfigured && !scriptGen.generating && (
              <div className="flex gap-2">
                <Input
                  value={describe}
                  readOnly={textHeld}
                  onChange={(e) => setDescribe(e.target.value)}
                  onKeyDown={(e) => {
                    // Same gate as the Generate button and the chord — Enter on
                    // an empty description would otherwise generate from nothing.
                    if (e.key === "Enter" && generateEnabled) {
                      e.preventDefault();
                      runGenerate();
                    }
                  }}
                  placeholder="Describe what the script should do…"
                  autoComplete="off"
                />
                <DisabledReasonButton
                  type="button"
                  variant="outline"
                  disabled={!generateEnabled}
                  reason={textHeld ? SAVE_PENDING_REASON[kind] : null}
                  // The chord is only offered while it would do something — a
                  // disabled Generate's shortcut is dead too.
                  title={
                    generateEnabled
                      ? `Write the script with AI${generateChord.hint}`
                      : "Write the script with AI"
                  }
                  onClick={runGenerate}
                >
                  <SparkleIcon data-icon="inline-start" />
                  Generate
                </DisabledReasonButton>
              </div>
            )}

            <div className="h-48 overflow-hidden rounded-md border">
              <Suspense
                fallback={
                  <LazyPanelFallback
                    name="the script editor"
                    className="p-0"
                    rows={["h-full w-full"]}
                  />
                }
              >
                <CodeEditor
                  value={body}
                  onChange={setBody}
                  readOnly={textHeld}
                  // Generate answers its chord from the script box too, over
                  // CodeMirror's own use of it, while it can run or is
                  // running (a held chord's repeats do nothing); otherwise the
                  // box keeps every key (Ctrl+G is find next).
                  yieldChord={
                    generateEnabled || scriptGen.generating
                      ? generateChord.chord
                      : null
                  }
                />
              </Suspense>
            </div>
            <p className="text-xs text-muted-foreground">
              The script's contents, run by the selected interpreter — shell
              commands for PowerShell or bash, JavaScript for Node, and so on.
            </p>
          </LabeledGroup>
        )}

        <div className="space-y-1.5">
          <Label htmlFor="task-args">
            Arguments{" "}
            <span className="font-normal text-muted-foreground">
              (optional)
            </span>
          </Label>
          <Input
            id="task-args"
            className="font-mono"
            value={args}
            readOnly={textHeld}
            onChange={(e) => setArgs(e.target.value)}
            placeholder="--preview"
            autoComplete="off"
            spellCheck={false}
          />
          <p className="text-xs text-muted-foreground">
            The default arguments; a run that asks for confirmation can adjust
            them per run. Quote values with spaces, e.g.{" "}
            <span className="font-mono">--message "two words"</span>.
          </p>
        </div>

        <div
          role="group"
          aria-labelledby="task-argdocs-label"
          className="space-y-1.5"
        >
          <Label id="task-argdocs-label">
            Documented arguments{" "}
            <span className="font-normal text-muted-foreground">
              (optional — shown as a reference when running)
            </span>
          </Label>
          {argDocs.map((row, index) => (
            <div key={row.key} className="flex gap-2">
              <Input
                className="w-40 font-mono"
                value={row.arg}
                readOnly={textHeld}
                onChange={(e) => updateRow(row.key, { arg: e.target.value })}
                placeholder="--flag"
                autoComplete="off"
                spellCheck={false}
                aria-label={`Argument ${index + 1}`}
              />
              <Input
                className="min-w-0 flex-1"
                value={row.description}
                readOnly={textHeld}
                onChange={(e) =>
                  updateRow(row.key, { description: e.target.value })
                }
                placeholder="What it does"
                autoComplete="off"
                aria-label={`Argument ${index + 1} description`}
              />
              <DisabledReasonButton
                type="button"
                size="icon-xs"
                variant="ghost"
                wrapperClassName="self-center"
                className="text-muted-foreground"
                disabled={textHeld}
                reason={saveHeldReason}
                onClick={() => {
                  if (textHeld) return;
                  setArgDocs((rows) => rows.filter((r) => r.key !== row.key));
                }}
                title={`Remove ${row.arg.trim() || "this argument"}`}
                aria-label={`Remove argument ${index + 1}`}
              >
                <XIcon />
              </DisabledReasonButton>
            </div>
          ))}
          <DisabledReasonButton
            type="button"
            variant="ghost"
            size="xs"
            className="text-muted-foreground"
            disabled={textHeld}
            reason={saveHeldReason}
            onClick={() => {
              if (textHeld) return;
              setArgDocs((rows) => [
                ...rows,
                { key: crypto.randomUUID(), arg: "", description: "" },
              ]);
            }}
          >
            <PlusIcon data-icon="inline-start" />
            Add argument
          </DisabledReasonButton>
        </div>

        <label className="flex items-center gap-2 text-xs">
          <Switch
            checked={confirmBeforeRun}
            onCheckedChange={setConfirmBeforeRun}
          />
          <span>Ask for confirmation before running</span>
        </label>

        <div className="flex items-center gap-2">
          <DisabledReasonButton
            size="sm"
            // The label rides the retained task, so the dispatch carries the
            // liveness: after close `save()` would write under an unmatched id
            // and still toast "Saved".
            onClick={() => {
              if (task === null) return;
              save();
            }}
            // Held focusable while its own save or Delete runs, so focus and
            // Escape stay live; a save during the Delete could land on a gone task.
            disabled={!canSave || textHeld}
            reason={textHeld ? ACT_PENDING_REASON : null}
          >
            {shownEditing ? "Save" : "Create task"}
          </DisabledReasonButton>
          <Button size="sm" variant="ghost" onClick={guard.requestClose}>
            Cancel
          </Button>
          <span className="flex-1" />
          {shownEditing &&
            (confirmDelete ? (
              <InlineConfirm
                prompt="Delete?"
                promptClassName="text-xs"
                cancelLabel="Keep"
                actLabel="Delete"
                pending={deletePending}
                swapFocusRef={swapFocus()}
                onCancel={() => setConfirmDelete(false)}
                onAct={() => {
                  if (!editing) return;
                  const id = editing.id;
                  const counts = deleteCounts();
                  counts.set(id, (counts.get(id) ?? 0) + 1);
                  const running = deleting();
                  running.set(id, (running.get(id) ?? 0) + 1);
                  setDeletingIds(new Map(running));
                  void onDelete(id)
                    .then((gone) => {
                      if (gone) return;
                      const left = (counts.get(id) ?? 1) - 1;
                      if (left > 0) counts.set(id, left);
                      else counts.delete(id);
                    })
                    .finally(() => {
                      const left = (running.get(id) ?? 1) - 1;
                      if (left > 0) running.set(id, left);
                      else running.delete(id);
                      setDeletingIds(new Map(running));
                    });
                }}
              />
            ) : (
              <Button
                ref={swapFocus()}
                size="sm"
                variant="ghost"
                onClick={() => setConfirmDelete(true)}
              >
                Delete…
              </Button>
            ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
