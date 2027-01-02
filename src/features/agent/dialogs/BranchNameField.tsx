import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { landFocus, revealFocusLanding } from "@/components/confirm-swap-focus";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { BRANCH_NAME, nameProblemText } from "@/features/agent/words/branch";
import { GenerateBranchNameButton } from "@/features/repository/GenerateBranchNameButton";
import { branchNameError } from "@/lib/branch-rules/match";
import { useEffectiveBranchRules } from "@/lib/branch-rules/queries";
import { presentError } from "@/lib/error-summary";
import { useBranches, useRemoteBranches } from "@/lib/git/queries";
import {
  isSessionBranchName,
  refNameWarning,
  sanitizeRefName,
} from "@/lib/git/ref-name";
import {
  branchNameFromTitle,
  branchNameProblem,
  type NameFacts,
  type NameProblem,
} from "@/lib/git/session-branch-name";
import { cn } from "@/lib/utils";
import { type DialogGenerate, GENERATES_ATTR } from "./use-dialog-generate";

/** Focuses a field of a dialog with what is said about it in view. */
export function landOnField(id: string) {
  const field = document.getElementById(id);
  if (!field || !landFocus(field)) return;
  const wrapper = field.closest<HTMLElement>("[data-dialog-field]");
  if (wrapper) revealFocusLanding(wrapper);
}

export interface BranchName {
  /** Of the input. */
  id: string;
  /** What the field shows. */
  value: string;
  /** What it started with; the discard guard's baseline. */
  started: string;
  isTouched: boolean;
  problem: NameProblem | null;
  /** What the engine said of this very name. */
  refusal: { text: string } | null;
  /** Puts the engine's refusal under the field and the focus in it. */
  refuse: (error: unknown) => void;
}

/** The name field's value and its checks. `typed` null = nobody wrote in it yet. */
export function useBranchName({
  repoPath,
  branch,
  title,
  typed,
  isShown,
}: {
  repoPath: string;
  /** The session's own. */
  branch: string;
  title: string;
  typed: string | null;
  isShown: boolean;
}): BranchName {
  const id = useId();
  const branches = useBranches(repoPath);
  const remote = useRemoteBranches(repoPath, isShown);
  const rules = useEffectiveBranchRules(repoPath);
  const [refused, setRefused] = useState<{
    name: string;
    text: string;
  } | null>(null);
  const facts: NameFacts = {
    // The hidden ones too: a branch named `gd` can't stand beside `gd/session/…`. The session's
    // own also, though it goes, since the next session's comes to the same place.
    locals: (branches.data ?? [])
      .map(({ name }) => name)
      .filter((name) => name !== branch || isSessionBranchName(name)),
    // Unread is no claim: the first push is guarded by itself.
    originNames: remote.isSuccess
      ? remote.data
          .filter((one) => one.remote === "origin")
          .map(({ name }) => name)
      : null,
    rules: (name) => branchNameError(rules, name),
  };
  const started = isShown
    ? branchNameFromTitle(
        title,
        (name) =>
          branchNameProblem(name, { ...facts, rules: () => null }) !== null,
      )
    : "";
  const value = typed ?? started;
  return {
    id,
    value,
    started,
    isTouched: typed !== null,
    problem: isShown ? branchNameProblem(value, facts) : null,
    refusal: refused?.name === sanitizeRefName(value) ? refused : null,
    refuse: (error) =>
      setRefused({
        name: sanitizeRefName(value),
        text: presentError(error).summary,
      }),
  };
}

export function BranchNameField({
  name: { id, value, isTouched, problem, refusal },
  onType,
  wasPressed,
  readOnly,
  children,
}: {
  name: BranchName;
  onType: (name: string) => void;
  /** The user tried to go on, so an untouched empty name is called missing too. */
  wasPressed: boolean;
  /** While the press runs, so that what shows is what was sent. Nothing is said of it then: the
   *  list can have the branch under its new name already. */
  readOnly: boolean;
  /** Its Generate. */
  children?: ReactNode;
}) {
  const messageId = useId();
  const isSilent =
    readOnly || (problem?.kind === "required" && !isTouched && !wasPressed);
  const found = problem ? nameProblemText(problem) : refusal?.text;
  const error = isSilent ? undefined : found;
  const message = error ?? (isSilent ? undefined : refNameWarning(value));
  // Once per refusal: a hidden view that shows again runs the effect anew.
  const landed = useRef<object | null>(null);
  useEffect(() => {
    if (!refusal || landed.current === refusal) return;
    landed.current = refusal;
    landOnField(id);
  }, [refusal, id]);
  return (
    <div
      className="flex min-w-0 flex-col gap-4"
      {...{ [GENERATES_ATTR]: "name" }}
    >
      <div data-dialog-field className="flex flex-col gap-1.5">
        <Label htmlFor={id}>{BRANCH_NAME}</Label>
        <Input
          id={id}
          value={value}
          onChange={(e) => onType(e.target.value)}
          readOnly={readOnly}
          autoComplete="off"
          spellCheck={false}
          aria-required
          aria-invalid={error !== undefined || undefined}
          aria-describedby={message ? messageId : undefined}
        />
        {message && (
          <p
            id={messageId}
            className={cn(
              "text-pretty wrap-break-word",
              error === undefined ? "text-warning" : "text-destructive",
            )}
          >
            {message}
          </p>
        )}
      </div>
      <div className="-mt-2 empty:hidden">{children}</div>
    </div>
  );
}

/** Generates a name from the session's own commits. */
export function GenerateName({
  generate: { aiEnabled, aiConfigured, names, setUpAi },
  hint,
  heldReason,
  requestClose,
}: {
  generate: DialogGenerate;
  hint: string;
  heldReason: string | null;
  /** The dialog's guard's, for "Set up AI". */
  requestClose: () => void;
}) {
  return (
    <GenerateBranchNameButton
      gen={names.gen}
      action={names.action}
      hint={hint}
      aiEnabled={aiEnabled}
      aiConfigured={aiConfigured}
      hasChanges={false}
      headExists
      nameTarget="other-branch"
      committedFallback={names.source}
      committedStatus={names.status}
      basedElsewhere={null}
      noSourceReason={names.noSourceReason}
      heldReason={heldReason}
      onSetupAi={() => setUpAi(requestClose)}
    />
  );
}
