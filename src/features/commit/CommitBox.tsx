import {
  ArrowsOutSimpleIcon,
  InfoIcon,
  SparkleIcon,
  XIcon,
} from "@phosphor-icons/react";
import { AnimatePresence, m } from "motion/react";
import { useId, useLayoutEffect, useRef } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { clipTitleFromText } from "@/lib/clip-title";
import { focusIsLost } from "@/lib/focus-lost";
import { formatBinding } from "@/lib/hotkeys/binding";
import { useEffectiveBindings } from "@/lib/hotkeys/hotkeys";
import { ACTIONS } from "@/lib/hotkeys/registry";
import { useGenerateChordHint } from "@/lib/hotkeys/useGenerateChord";
import { quickTransition } from "@/lib/motion";
import { useUiStore } from "@/lib/stores/ui";
import { cn } from "@/lib/utils";
import { AmendHoldSentence } from "./AmendHoldSentence";
import { CoAuthorPicker } from "./CoAuthorPicker";
import {
  CommitOptionsLine,
  CommitOptionsMenu,
  hasOptionsLine,
} from "./CommitOptions";
import { SummaryCounter, useSummaryBudget } from "./summary-counter";
import { useCommitSubmit } from "./useCommitSubmit";

// The registry entry owns this action's wording; deriving it keeps the trigger's
// accessible name identical to the palette row that opens the same dialog.
const POP_OUT_LABEL =
  ACTIONS.find((a) => a.id === "open-commit-dialog")?.label ??
  "Open commit dialog";

// The field to focus in the box that replaces one removed this commit with focus
// inside it: a repository switch mounts a new box in the same place. Written and
// read only in layout effects; a microtask clears it, so an <Activity> hide, which
// mounts no box, leaves nothing for a later show.
let focusHandoff: "title" | "body" | null = null;

export function CommitBox({ repoPath }: { repoPath: string }) {
  const {
    title,
    body,
    coAuthors,
    setCommitTitle,
    setCommitBody,
    setCoAuthors,
    stopAmending,
    amending,
    amendingHash,
    amendHold,
    branchName,
    locked,
    stagedCount,
    canCommit,
    commitDisabledReason,
    commitLabel,
    committing,
    options,
    aiEnabled,
    aiConfigured,
    generate,
    cancel,
    generating,
    doCommit,
  } = useCommitSubmit(repoPath);
  const openSettings = useUiStore((s) => s.openSettings);
  const openCommitDialog = useUiStore((s) => s.openCommitDialog);
  // Both button hints read the effective bindings rather than the defaults, so
  // a Settings → Keyboard rebind shows up here; null = the user unbound it and
  // there is no shortcut to name.
  const bindings = useEffectiveBindings();
  const commitBinding = bindings.get("commit") ?? null;
  const popOutBinding = bindings.get("open-commit-dialog") ?? null;
  const generateHint = useGenerateChordHint();
  const budget = useSummaryBudget(title.length);
  const optionsLineId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  // The box's last focused element. A popup's DOM is portaled outside the root,
  // but React's focus events bubble to it through the component tree.
  const lastFocusedRef = useRef<Element | null>(null);
  // The cleanup runs before React removes the DOM, so focus is still inside then.
  // Focus on a button or in a popup lands on the title: a key still held must not
  // press the next repository's Commit.
  useLayoutEffect(() => {
    const root = rootRef.current;
    const body = bodyRef.current;
    if (focusHandoff !== null && focusIsLost()) {
      const field = focusHandoff === "body" ? body : titleRef.current;
      field?.focus();
      field?.setSelectionRange(field.value.length, field.value.length);
    }
    // Last: the React Compiler replaces a copy taken above with this variable.
    focusHandoff = null;
    return () => {
      const held = document.activeElement;
      if (held === null) return;
      if (!root?.contains(held) && held !== lastFocusedRef.current) return;
      focusHandoff = held === body ? "body" : "title";
      queueMicrotask(() => {
        focusHandoff = null;
      });
    };
  }, []);

  return (
    <div
      ref={rootRef}
      className="space-y-2 border-t p-3"
      onFocus={(e) => {
        lastFocusedRef.current = e.target;
      }}
    >
      {locked && (
        <div className="bg-muted px-2.5 py-2 text-xs text-muted-foreground">
          <p className="flex items-start gap-2">
            <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
            <span className="flex-1">
              <span className="font-medium">{branchName}</span> requires changes
              via a pull request — direct commits are blocked by a branch rule.
            </span>
          </p>
        </div>
      )}
      {amending && (
        <div className="bg-warning/10 px-2.5 py-2 text-xs text-warning">
          <p className="flex items-start gap-2">
            <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
            <span className="flex-1">
              <AmendHoldSentence hold={amendHold} hash={amendingHash} />
              <button
                type="button"
                className="font-medium underline underline-offset-2 hover:no-underline"
                onClick={stopAmending}
              >
                Stop amending
              </button>{" "}
              to commit them separately instead.
            </span>
          </p>
        </div>
      )}
      <div className="relative">
        <Input
          ref={titleRef}
          placeholder="Commit title"
          value={title}
          onChange={(e) => setCommitTitle(e.target.value)}
          disabled={generating}
          {...budget.inputProps}
          className={cn("ph-no-capture", budget.gutterClassName)}
          autoComplete="off"
        />
        <SummaryCounter
          length={title.length}
          over={budget.over}
          counterId={budget.counterId}
        />
      </div>
      <Textarea
        ref={bodyRef}
        placeholder="Description (optional)"
        value={body}
        onChange={(e) => setCommitBody(e.target.value)}
        disabled={generating}
        rows={4}
        // cap the content-based auto-grow so a long generated body can't
        // swallow the changes list; resize-y lets the user drag it back down
        className="ph-no-capture max-h-48 min-h-16 resize-y"
      />
      {/* The co-authors row carries the pop-out trigger: it is the one row here
          with slack, and the picker wraps its chips rather than filling it. */}
      <div className="flex items-center gap-1">
        <div className="min-w-0 flex-1">
          <CoAuthorPicker
            repoPath={repoPath}
            value={coAuthors}
            onChange={setCoAuthors}
            disabled={generating}
          />
        </div>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={POP_OUT_LABEL}
          title={
            popOutBinding
              ? `${POP_OUT_LABEL} (${formatBinding(popOutBinding)})`
              : `${POP_OUT_LABEL} (also in the command palette)`
          }
          onClick={openCommitDialog}
        >
          <ArrowsOutSimpleIcon />
        </Button>
      </div>
      <CommitOptionsLine id={optionsLineId} options={options} />
      <div className="flex gap-2">
        {aiEnabled && (
          <AnimatePresence mode="wait" initial={false}>
            {generating ? (
              <m.div
                key="cancel"
                initial={{ opacity: 0, scale: 0.96 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.96 }}
                transition={quickTransition}
              >
                <Button variant="outline" size="sm" onClick={cancel}>
                  <XIcon data-icon="inline-start" />
                  Cancel
                </Button>
              </m.div>
            ) : (
              <m.div
                key="generate"
                initial={{ opacity: 0, scale: 0.96 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.96 }}
                transition={quickTransition}
              >
                {aiConfigured ? (
                  <DisabledReasonButton
                    variant="outline"
                    size="sm"
                    disabled={stagedCount === 0}
                    reason="Stage changes to generate a commit message"
                    // The chord is only offered while it would do something — a
                    // disabled Generate's shortcut is dead too.
                    title={
                      stagedCount > 0
                        ? `Generate commit message with AI${generateHint}`
                        : "Generate commit message with AI"
                    }
                    onClick={generate}
                  >
                    <SparkleIcon data-icon="inline-start" />
                    Generate
                  </DisabledReasonButton>
                ) : (
                  // AI is on but no provider is set up yet — turn the dead-end
                  // Generate click into a one-time path to Settings → AI.
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => openSettings("ai")}
                    title="Connect an AI provider to generate commit messages"
                  >
                    <SparkleIcon data-icon="inline-start" />
                    Set up AI
                  </Button>
                )}
              </m.div>
            )}
          </AnimatePresence>
        )}
        <div className="flex min-w-0 flex-1">
          <DisabledReasonButton
            size="sm"
            wrapperClassName="min-w-0 flex-1"
            className="min-w-0 flex-1"
            disabled={!canCommit || generating}
            reason={commitDisabledReason}
            aria-describedby={
              hasOptionsLine(options) ? optionsLineId : undefined
            }
            title={commitBinding ? formatBinding(commitBinding) : undefined}
            onClick={doCommit}
          >
            {committing && <Spinner data-icon="inline-start" />}
            {/* Keyed on the label: the hover title is set imperatively, so a
                reused span would keep the previous label's tooltip. */}
            <span
              key={commitLabel}
              className="truncate"
              onMouseEnter={clipTitleFromText}
            >
              {commitLabel}
            </span>
          </DisabledReasonButton>
          <CommitOptionsMenu options={options} size="sm" />
        </div>
      </div>
    </div>
  );
}
