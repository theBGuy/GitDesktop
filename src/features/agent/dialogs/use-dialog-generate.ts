// The two generators of a dialog, under its one shortcut. The `useGenerateChord` call stands in
// each dialog's own file, beside its form, where the submit guard reads it:
//   useGenerateChord({
//     enabled: () => generate.canRun() && !isSubmitting,
//     run: generate.run,
//   })
import type { Dialog } from "@base-ui/react/dialog";
import { useRef } from "react";
import type {
  CommitWords,
  SessionCommits,
  Workspace,
} from "@/features/agent/contract";
import {
  type AgentDialog,
  takesText,
  useAgentDialogs,
} from "@/features/agent/store/dialogs";
import { BASE_LABEL, NO_COMMITS_TO_NAME } from "@/features/agent/words/branch";
import { useCancelOnIdentityChange } from "@/features/conversations/useAiStream";
import { useGenerateSquashMessage } from "@/features/history/RewriteDialogs";
import { useCommittedNameSource } from "@/features/repository/committed-name-source";
import { useBranchNameGenerateAction } from "@/features/repository/GenerateBranchNameButton";
import { useGenerateBranchName } from "@/features/repository/useGenerateBranchName";
import { splitCommitMessage } from "@/lib/ai/prompt";
import { FULL_OID_RE } from "@/lib/git/oid";
import { useAiConfigured, useAiEnabled } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { useLatestRef } from "@/lib/use-latest-ref";
import { useRetained } from "@/lib/use-retained";
import { closeUnlessRunning } from "./dialog-session";

/** On the sections that have a generator: the shortcut runs the one that holds the focus. */
export const GENERATES_ATTR = "data-generates";
type Section = "name" | "words";

export type DialogGenerate = ReturnType<typeof useDialogGenerate>;

export function useDialogGenerate({
  opening,
  open,
  workspace: { branch, base },
  asksName,
  commits,
  onName,
  onWords,
}: {
  opening: AgentDialog;
  open: boolean;
  workspace: Workspace;
  /** The name field shows. */
  asksName: boolean;
  /** What the commit fields are about; undefined while they don't show. */
  commits: SessionCommits | undefined;
  onName: (name: string) => void;
  onWords: (words: CommitWords) => void;
}) {
  const { repoPath } = opening;
  const aiEnabled = useAiEnabled();
  const aiConfigured = useAiConfigured();
  const namesIt = open && asksName;
  const range = open ? commits : undefined;
  const takes = useLatestRef({ name: namesIt, words: range !== undefined });

  const names = useGenerateBranchName(repoPath);
  const committedRev =
    namesIt && aiEnabled && aiConfigured ? `refs/heads/${branch}` : null;
  // Another spelling than a full id can read a tag, so the seam refuses it.
  const from = FULL_OID_RE.test(base)
    ? { rev: base, label: BASE_LABEL }
    : undefined;
  const { source, status } = useCommittedNameSource(
    repoPath,
    committedRev,
    from,
  );
  const nameAction = useBranchNameGenerateAction({
    gen: names,
    aiEnabled,
    aiConfigured,
    hasChanges: false,
    headExists: true,
    entries: [],
    nameTarget: "other-branch",
    committedFallback: source,
    committedRev,
    base: from,
    onName: (name) => {
      if (takes.current.name && takesText(opening)) onName(name);
    },
  });

  // A press moves the branch these read, and a close stops asking about it: the button keeps
  // what it said, and runs nothing.
  const isLive = useAgentDialogs((s) => !s.isSubmitting) && open;
  const shownNames = {
    source: useRetained(source, isLive),
    status: useRetained(status, isLive),
    action: {
      enabled: useRetained(nameAction.enabled || names.generating, isLive),
      run: () => undefined,
    },
  };

  const words = useGenerateSquashMessage(repoPath, (text) => {
    if (!takes.current.words || !takesText(opening)) return;
    const { title, body } = splitCommitMessage(text);
    onWords({ title, description: body });
  });
  const wordsAction = {
    enabled:
      aiEnabled && aiConfigured && !words.generating && range !== undefined,
    run: () => {
      if (range) void words.generate(range.from, range.tip);
    },
  };

  // A field that goes takes its run along, and so does any close, one of the app's too.
  useCancelOnIdentityChange(String(namesIt), names.cancel);
  useCancelOnIdentityChange(String(range !== undefined), words.cancel);

  const picked = () => {
    const at = document.activeElement
      ?.closest(`[${GENERATES_ATTR}]`)
      ?.getAttribute(GENERATES_ATTR) as Section | null | undefined;
    if (at === "name" && namesIt) return nameAction;
    return range ? wordsAction : nameAction;
  };

  const openSettings = () => useUiStore.getState().openSettings("ai");
  /** "Set up AI" has asked whether what was typed may go. */
  const isForSetUp = useRef(false);

  return {
    aiEnabled,
    aiConfigured,
    names: {
      gen: names,
      ...(isLive ? { action: nameAction, source, status } : shownNames),
      noSourceReason: from && NO_COMMITS_TO_NAME,
    },
    words: {
      action: wordsAction,
      isGenerating: words.generating,
      cancel: words.cancel,
    },
    /** For the dialog's `<form>`: the run stops once that node has gone. */
    hostRef: words.hostRef,
    /** One that can still land: the press waits for it. */
    isGenerating:
      (namesIt && names.generating) ||
      (range !== undefined && words.generating),
    /** Read at the keydown, since the focus picks. */
    canRun: () => picked().enabled,
    /** Undefined while nothing here generates, which leaves the key alone. */
    run:
      aiEnabled && (namesIt || range !== undefined)
        ? () => picked().run()
        : undefined,
    /** For the guard's confirmed discard. */
    cancel: () => {
      names.cancel();
      words.cancel();
    },
    /** Closes the dialog as Cancel does, its question included, and goes on to Settings.
     *  `requestClose` = the guard's. */
    setUpAi: (requestClose: () => void) => {
      const isOpen = () => useAgentDialogs.getState().dialog === opening;
      if (!isOpen()) return;
      requestClose();
      // Last, since the guard's own read of `isDirty` forgets it.
      if (isOpen()) isForSetUp.current = true;
      else openSettings();
    },
    /** For the guard's `isDirty`, which every attempt to close reads before it can ask: what
     *  another one asks doesn't lead to Settings. */
    forgetSetUp: () => {
      isForSetUp.current = false;
    },
    /** For the guard's close. */
    leave: (details?: Dialog.Root.ChangeEventDetails) => {
      closeUnlessRunning(opening, details);
      if (!isForSetUp.current) return;
      isForSetUp.current = false;
      openSettings();
    },
  };
}
