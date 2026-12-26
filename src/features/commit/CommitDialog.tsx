import { ScrollArea as ScrollAreaPrimitive } from "@base-ui/react/scroll-area";
import { InfoIcon, SparkleIcon } from "@phosphor-icons/react";
import { useCallback, useId, useRef, useState } from "react";
import {
  DIALOG_SCROLL,
  DIALOG_SCROLL_AREA_FILL,
} from "@/components/dialog-scroll";
import { DiffStatSlot } from "@/components/diff-stat";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { PathText } from "@/components/path-text";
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
import { ScrollArea } from "@/components/ui/scroll-area";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { clipTitleFromText } from "@/lib/clip-title";
import { KIND_BADGE } from "@/lib/git/change-kind-badge";
import { useWorkingLineStats } from "@/lib/git/queries";
import type { FileEntry } from "@/lib/git/types";
import { formatBinding } from "@/lib/hotkeys/binding";
import { HotkeyAction } from "@/lib/hotkeys/HotkeyAction";
import { useEffectiveBindings } from "@/lib/hotkeys/hotkeys";
import { useGenerateChordHint } from "@/lib/hotkeys/useGenerateChord";
import { useSettings } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { cn } from "@/lib/utils";
import { AmendHoldSentence } from "./AmendHoldSentence";
import { CoAuthorPicker } from "./CoAuthorPicker";
import {
  CommitOptionHotkeys,
  CommitOptionsLine,
  CommitOptionsMenu,
  hasOptionsLine,
} from "./CommitOptions";
import { SummaryCounter, useSummaryBudget } from "./summary-counter";
import { useOverflowsY } from "./use-overflows-y";
import { useCommitSubmit } from "./useCommitSubmit";

/** The scroll region's name while it is a tab stop. */
const REGION_NAME = "Commit message and staged files";

/**
 * The pop-out commit composer. Rendered exactly ONCE, hoisted in RepositoryView:
 * it is the commit path that survives a collapsed sidebar, where the inline
 * CommitBox is `<Activity>`-hidden and its hotkeys are unregistered.
 *
 * Every field reads the shared ui-store draft, so this and the box are the same
 * message from two angles. Staging stays in the Changes panel — the file list
 * here is read-only.
 */
export function CommitDialog({ repoPath }: { repoPath: string }) {
  const open = useUiStore((s) => s.commitDialogOpen);
  const closeCommitDialog = useUiStore((s) => s.closeCommitDialog);
  const openSettings = useUiStore((s) => s.openSettings);
  const repoTab = useUiStore((s) => s.repoTab);
  const settings = useSettings();
  // The one state with no commit surface mounted: a collapsed sidebar hides the
  // Changes panel, and Activity tears CommitBox's registration down with it.
  // This dialog is hoisted for exactly that, so the chord registers here.
  const noCommitSurface =
    repoTab === "changes" && (settings.data?.sidebarCollapsed ?? false);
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
    stagedEntries,
    stagedCount,
    canCommit,
    canGenerate,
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
  } = useCommitSubmit(repoPath, {
    active: open,
    commitHotkeyFallback: noCommitSurface,
    inDialog: true,
    onCommitted: closeCommitDialog,
  });
  // Same query (and cache entry) the Changes panel's rows read, so a file's
  // counts here can't disagree with its counts there. Only fetched while the
  // list is on screen with something in it.
  const lineStats = useWorkingLineStats(repoPath, open && stagedCount > 0);
  const commitBinding = useEffectiveBindings().get("commit") ?? null;
  const generateHint = useGenerateChordHint();
  const budget = useSummaryBudget(title.length);
  const optionsLineId = useId();
  const [measureRegion, regionOverflows] = useOverflowsY<HTMLDivElement>();
  // The region itself holding focus keeps it a stop, so a window that grows
  // past the overflow can't strip the tabIndex under focus. Its own focus
  // only; a field inside it doesn't count. It ends on a blur or when the
  // region detaches, never at close: a reopen during the exit keeps focus.
  const [regionFocused, setRegionFocused] = useState(false);
  const regionRef = useCallback(
    (el: HTMLDivElement | null) => {
      measureRegion(el);
      if (!el) setRegionFocused(false);
    },
    [measureRegion],
  );
  const regionStop = regionOverflows || regionFocused;
  const titleRef = useRef<HTMLInputElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);

  const stagedStats = new Map(
    (lineStats.data?.staged ?? []).map((e) => [e.path, e]),
  );
  // numstat emits duplicate noise rows for conflicted paths, so those render a
  // blank slot — the Changes panel's rule, kept as belt-and-braces here even
  // though a staged row never carries that kind.
  function statFor(entry: FileEntry) {
    if (entry.staged === "conflicted") return undefined;
    return stagedStats.get(entry.path);
  }

  const emptyStagedNote = amending
    ? "Nothing staged — this rewrites the last commit's message only."
    : "Nothing staged — stage files in the Changes panel.";

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) closeCommitDialog();
      }}
    >
      <CommitOptionHotkeys options={options} />
      {/* autoFocus lands the title when the dialog mounts; initialFocus covers
          a reopen during the exit animation once focus has left the popup
          (focus still inside stays put), where the overflowing region, the
          first tabbable, would take it. A disabled title (generating) lands
          on the popup: Base UI's default, the first tabbable, can be the
          footer's Cancel. */}
      <DialogContent
        ref={popupRef}
        className="flex max-h-[85vh] flex-col sm:max-w-2xl"
        initialFocus={() => {
          const field = titleRef.current;
          return field && !field.disabled ? field : popupRef.current;
        }}
      >
        {/* Inside the content, so the modal scope makes these the open dialog's
            own; registered from the body above they'd be inert under it. */}
        <HotkeyAction
          id="commit"
          run={doCommit}
          enabled={open && canCommit && !generating}
        />
        <HotkeyAction
          id="generate-commit-message"
          run={generate}
          enabled={open && canGenerate && !generating}
        />
        <CommitOptionHotkeys options={options} enabled={open} />
        <DialogHeader>
          <DialogTitle>Commit</DialogTitle>
          <DialogDescription>
            Compose the message with more room. Staging stays in the Changes
            panel.
          </DialogDescription>
        </DialogHeader>

        {/* Header and footer stay pinned; on a short window this region
            scrolls instead of pushing the footer out. `-mt-1 pt-1` gives the
            first field's focus ring room under the clip edge, and `relative`
            is the popup-scroller rule. It is a tab stop only while it scrolls
            or holds focus (WebKit can't focus a scroller by itself), so a
            window with nothing to scroll gets no extra stop ahead of the
            title. */}
        <div
          ref={regionRef}
          tabIndex={regionStop ? 0 : undefined}
          role={regionStop ? "group" : undefined}
          aria-label={regionStop ? REGION_NAME : undefined}
          onFocus={(e) => {
            if (e.target === e.currentTarget) setRegionFocused(true);
          }}
          onBlur={(e) => {
            if (e.target === e.currentTarget) setRegionFocused(false);
          }}
          className={cn(
            DIALOG_SCROLL,
            "relative -mt-1 flex min-h-0 flex-1 flex-col gap-4 pt-1",
            regionStop &&
              "focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring/50",
          )}
        >
          {locked && (
            <div className="bg-muted px-2.5 py-2 text-xs text-muted-foreground">
              <p className="flex items-start gap-2">
                <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
                {/* A long branch name wraps anywhere instead of widening the
                    region into a sideways scroll no key reaches. */}
                <span className="min-w-0 flex-1">
                  <span className="font-medium wrap-anywhere">
                    {branchName}
                  </span>{" "}
                  requires changes via a pull request — direct commits are
                  blocked by a branch rule.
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

          <div className="space-y-2">
            <div className="relative">
              <Input
                ref={titleRef}
                autoFocus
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
              placeholder="Description (optional)"
              value={body}
              onChange={(e) => setCommitBody(e.target.value)}
              disabled={generating}
              // The point of the pop-out: a body field with room to write in.
              className="ph-no-capture max-h-80 min-h-40 resize-y"
            />
            <CoAuthorPicker
              repoPath={repoPath}
              value={coAuthors}
              onChange={setCoAuthors}
              disabled={generating}
            />
          </div>

          {/* On a short window the floor keeps three or four rows of the list
              in view, and the region scrolls rather than collapse it. */}
          <div
            className={cn(
              "flex flex-1 flex-col gap-1.5",
              stagedCount > 0 && "min-h-26",
            )}
          >
            <h3 className="text-xs font-medium text-muted-foreground">
              Staged ({stagedCount})
            </h3>
            {stagedCount > 0 ? (
              <ScrollArea className={cn(DIALOG_SCROLL_AREA_FILL, "border")}>
                {/* Content observes the list's own size, so the viewport re-measures
                    when rows are added at its floor; minWidth 0 undoes its
                    fit-content, which would stop PathText truncating. */}
                <ScrollAreaPrimitive.Content
                  data-slot="scroll-area-content"
                  style={{ minWidth: 0 }}
                >
                  {/* The rows' sr-only copies are absolute: this keeps their
                      containing block inside the viewport's content, or they
                      stretch the outer region's scroll range. */}
                  <ul className="relative py-1">
                    {stagedEntries.map((entry) => {
                      const badge = KIND_BADGE[entry.staged];
                      const label = entry.origPath
                        ? `${entry.origPath} → ${entry.path}`
                        : entry.path;
                      const stat = statFor(entry);
                      return (
                        <li
                          key={entry.path}
                          className="flex items-center gap-2 ps-2 pe-3 py-0.5 text-xs"
                        >
                          <span
                            aria-hidden
                            className={cn(
                              "w-3 shrink-0 font-semibold",
                              badge.className,
                            )}
                          >
                            {badge.letter}
                          </span>
                          {/* The letter carries no meaning for assistive tech; the
                              name span sits ahead of the path so the kind is
                              announced first, and its trailing space keeps the two
                              from fusing. */}
                          <span className="sr-only">{badge.label} </span>
                          {entry.origPath ? (
                            // A rename is two paths and an arrow: the composite
                            // can't ride PathText's only-when-clipped measurement,
                            // so the row keeps a static title for the whole label.
                            <span
                              className="flex min-w-0 flex-1 items-center gap-1"
                              title={label}
                            >
                              <PathText path={entry.origPath} />
                              <span className="shrink-0">→</span>
                              <PathText path={entry.path} />
                            </span>
                          ) : (
                            <PathText path={entry.path} className="flex-1" />
                          )}
                          <DiffStatSlot stat={stat} className="text-[11px]" />
                        </li>
                      );
                    })}
                  </ul>
                </ScrollAreaPrimitive.Content>
              </ScrollArea>
            ) : (
              <p className="text-xs text-muted-foreground">{emptyStagedNote}</p>
            )}
          </div>
        </div>

        <CommitOptionsLine
          id={optionsLineId}
          options={options}
          className="justify-end text-end"
        />

        {/* One row at every width (the vendored footer stacks below sm); the
            Commit button shrinks so a long branch name truncates inside it. */}
        <DialogFooter className="flex-row justify-end sm:flex-nowrap">
          {aiEnabled && (
            <GenerateButton
              aiConfigured={aiConfigured}
              generating={generating}
              stagedCount={stagedCount}
              hint={generateHint}
              onGenerate={generate}
              onCancel={cancel}
              onSetUpAi={() => openSettings("ai")}
            />
          )}
          <div className="flex min-w-0 shrink">
            <DisabledReasonButton
              wrapperClassName="min-w-0 shrink"
              className="min-w-0 shrink"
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
            <CommitOptionsMenu options={options} size="default" />
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The footer's AI arm: cancel while a stream runs, generate when one could. */
function GenerateButton({
  aiConfigured,
  generating,
  stagedCount,
  hint,
  onGenerate,
  onCancel,
  onSetUpAi,
}: {
  aiConfigured: boolean;
  generating: boolean;
  stagedCount: number;
  hint: string;
  onGenerate: () => void;
  onCancel: () => void;
  onSetUpAi: () => void;
}) {
  if (generating) {
    return (
      <Button variant="outline" onClick={onCancel}>
        <Spinner data-icon="inline-start" />
        Cancel
      </Button>
    );
  }
  if (!aiConfigured) {
    // AI is on but no provider is set up yet — turn the dead-end Generate click
    // into a one-time path to Settings → AI.
    return (
      <Button
        variant="outline"
        onClick={onSetUpAi}
        title="Connect an AI provider to generate commit messages"
      >
        <SparkleIcon data-icon="inline-start" />
        Set up AI
      </Button>
    );
  }
  return (
    <DisabledReasonButton
      variant="outline"
      disabled={stagedCount === 0}
      reason="Stage changes to generate a commit message"
      // The chord is only offered while it would do something — a disabled
      // Generate's shortcut is dead too.
      title={
        stagedCount > 0
          ? `Generate commit message with AI${hint}`
          : "Generate commit message with AI"
      }
      onClick={onGenerate}
    >
      <SparkleIcon data-icon="inline-start" />
      Generate
    </DisabledReasonButton>
  );
}
