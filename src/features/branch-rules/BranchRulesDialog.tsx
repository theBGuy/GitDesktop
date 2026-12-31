import { GithubLogoIcon, PlusIcon, TrashIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { DIALOG_SCROLL } from "@/components/dialog-scroll";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { LoadFailed } from "@/components/load-failed";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import { Skeleton } from "@/components/ui/skeleton";
import { useRetryFocusRescue } from "@/features/conversations/ConversationListPanel";
import { githubProtectionsToRules } from "@/lib/branch-rules/github";
import { matchesGlob } from "@/lib/branch-rules/match";
import {
  rereadSharedBranchRules,
  useBranchRules,
  useSaveBranchRules,
  useSaveSharedBranchRules,
  useSharedBranchRules,
} from "@/lib/branch-rules/queries";
import {
  type SharedBranchRules,
  SharedBranchRulesError,
} from "@/lib/branch-rules/store";
import {
  ALL_MERGE_METHODS,
  type BranchRulesConfig,
  EMPTY_BRANCH_RULES,
  MERGE_METHOD_LABEL,
  type MergeMethod,
} from "@/lib/branch-rules/types";
import { presentError } from "@/lib/error-summary";
import { ghBranchProtections } from "@/lib/git/api";
import { forgeFeatureReady, useForgeStatus } from "@/lib/git/queries";
import { shownProviderLabel } from "@/lib/git/types";
import { PR_NOUN } from "@/lib/pulls/pr-state";
import { useUiStore } from "@/lib/stores/ui";
import { toastComposedError, toastError } from "@/lib/toast";
import { isUnread } from "@/lib/unread-store";
import { useLatestRef } from "@/lib/use-latest-ref";
import { cn } from "@/lib/utils";

/** The rules as text, without what a read said about their file. */
const rulesText = (rules: SharedBranchRules | undefined) =>
  JSON.stringify({ ...rules, invalid: undefined });

export function BranchRulesDialog({
  repoPath,
  open,
  onOpenChange,
}: {
  repoPath: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  // Which set of rules we're editing: the user's personal (app-data) rules or
  // the repo's shared, committed `.gitdesktop/branch-rules.json`. Both are
  // always enforced (merged) — this only chooses what this dialog edits.
  const [scope, setScope] = useState<"personal" | "shared">("personal");
  const personal = useBranchRules(repoPath);
  const shared = useSharedBranchRules(repoPath);
  const savePersonal = useSaveBranchRules(repoPath);
  const saveShared = useSaveSharedBranchRules(repoPath);
  const gh = useForgeStatus(repoPath);
  // Importing branch protections is a GitHub-only operation for now — the
  // repoActions flag is on for GitLab too (view/star), so the provider check is
  // load-bearing here.
  const ghReady =
    forgeFeatureReady(gh.data, "repoActions") && gh.data?.provider === "github";
  const [importing, setImporting] = useState(false);
  const [draft, setDraft] = useState<BranchRulesConfig>(EMPTY_BRANCH_RULES);
  // What the draft was made from: the rules that seeded it, or its own last save. A
  // shared save is checked against these, never the query's data, which a refetch moves.
  const [shown, setShown] = useState<BranchRulesConfig>(EMPTY_BRANCH_RULES);
  const [testName, setTestName] = useState("");
  const patternInputId = useId();
  const hintInputId = useId();
  const testNameInputId = useId();
  const afterMergeHintId = useId();
  // Keyed by row position, like the list itself — Add and Remove hand focus to a
  // neighbour rather than dropping it to the body.
  const promotionRefs = useRef<(HTMLInputElement | null)[]>([]);
  const addPromotionRef = useRef<HTMLButtonElement>(null);

  const active = scope === "shared" ? shared : personal;
  // react-query keeps the error status while it reads again over data, so this holds
  // until the file reads, but for the moment a save's own rules stand in the cache.
  const readFailed = isUnread(active) || (scope === "shared" && shared.isError);
  // Rules read before that may no longer be the file's, so of a form over them only
  // one that somebody edited still shows, under the message.
  const unread = readFailed && (isUnread(active) || draft === shown);
  const invalid = scope === "shared" ? shared.data?.invalid : undefined;
  const notice = readFailed
    ? "Couldn't load branch rules."
    : invalid &&
      `Fix .gitdesktop/branch-rules.json before you save here: ${invalid}.`;
  const { hostRef, retryRef } = useRetryFocusRescue(open && Boolean(notice));
  const saving = scope === "shared" ? saveShared : savePersonal;

  const queryClient = useQueryClient();
  useEffect(() => {
    if (open && scope === "shared")
      rereadSharedBranchRules(queryClient, repoPath);
  }, [open, scope, repoPath, queryClient]);

  // Seed the editable draft when the dialog opens, and once the rules of another
  // scope or repository are there (which discards unsaved edits). A draft nobody has
  // edited is still the object it was seeded with, and follows the data. During
  // render, so no frame paints another scope's or repository's draft.
  const seedFor = `${scope}:${repoPath}`;
  const [seededFor, setSeededFor] = useState<string | null>(null);
  if (
    open &&
    active.data &&
    (seededFor !== seedFor || (draft === shown && shown !== active.data))
  ) {
    setSeededFor(seedFor);
    setDraft(active.data);
    setShown(active.data);
  }
  // Open-session token, one for each seeded draft. A tab without rules seeds none, so
  // the draft outlives a visit there; `draftAsked` tells "there" from "on screen".
  // Dropped only in `!open`, never by a cleanup, which an `<Activity>` hide runs.
  const session = useRef<object | null>(null);
  const sessionFor = useRef<string | null>(null);
  useEffect(() => {
    if (!open) {
      setSeededFor(null);
      session.current = null;
      sessionFor.current = null;
      return;
    }
    if (session.current === null || sessionFor.current !== seededFor) {
      session.current = {};
      sessionFor.current = seededFor;
    }
  }, [open, seededFor]);
  const selected = useLatestRef(seedFor);
  const latestDraft = useLatestRef(draft);

  /** Called as a save or an import starts. What it returns says whether the draft that
   *  asked is still there, and whether it is on screen too. */
  function draftAsked() {
    const asked = session.current;
    const stillThere = () => asked !== null && session.current === asked;
    const stillShown = () => stillThere() && selected.current === seedFor;
    return { stillThere, stillShown };
  }

  const dirty = rulesText(draft) !== rulesText(active.data);

  function setNaming(patch: Partial<BranchRulesConfig["naming"]>) {
    setDraft((d) => ({ ...d, naming: { ...d.naming, ...patch } }));
  }

  function addProtection() {
    setDraft((d) => ({
      ...d,
      protections: [
        ...d.protections,
        {
          id: crypto.randomUUID(),
          pattern: "",
          blockDeletion: true,
          blockForcePush: true,
          requirePr: false,
          allowedMergeMethods: [...ALL_MERGE_METHODS],
        },
      ],
    }));
  }

  function toggleMergeMethod(id: string, method: MergeMethod, on: boolean) {
    setDraft((d) => ({
      ...d,
      protections: d.protections.map((p) =>
        p.id === id
          ? {
              ...p,
              allowedMergeMethods: on
                ? ALL_MERGE_METHODS.filter(
                    (m) => p.allowedMergeMethods.includes(m) || m === method,
                  )
                : p.allowedMergeMethods.filter((m) => m !== method),
            }
          : p,
      ),
    }));
  }

  function updateProtection(
    id: string,
    patch: Partial<BranchRulesConfig["protections"][number]>,
  ) {
    setDraft((d) => ({
      ...d,
      protections: d.protections.map((p) =>
        p.id === id ? { ...p, ...patch } : p,
      ),
    }));
  }

  function removeProtection(id: string) {
    setDraft((d) => ({
      ...d,
      protections: d.protections.filter((p) => p.id !== id),
    }));
  }

  // Promotion branches are bare patterns with no per-entry settings, so they're
  // edited by position rather than by an id the way protections are. Focus follows
  // the edit — deferred to after the re-render, since the row being focused doesn't
  // exist (or has shifted) until then.
  function addPromotionBranch() {
    const next = draft.promotionBranches.length;
    setDraft((d) => ({
      ...d,
      promotionBranches: [...d.promotionBranches, ""],
    }));
    requestAnimationFrame(() => promotionRefs.current[next]?.focus());
  }

  function updatePromotionBranch(index: number, pattern: string) {
    setDraft((d) => ({
      ...d,
      promotionBranches: d.promotionBranches.map((p, i) =>
        i === index ? pattern : p,
      ),
    }));
  }

  function removePromotionBranch(index: number) {
    const emptied = draft.promotionBranches.length === 1;
    setDraft((d) => ({
      ...d,
      promotionBranches: d.promotionBranches.filter((_, i) => i !== index),
    }));
    // The survivors shift down one, so index-1 IS the row above — and index 0 lands
    // on whichever row took its place. With none left, Add is the nearest control
    // that outlives the removal.
    requestAnimationFrame(() => {
      if (emptied) addPromotionRef.current?.focus();
      else promotionRefs.current[Math.max(0, index - 1)]?.focus();
    });
  }

  // Pulls GitHub's branch protection rules into the draft (deduped by pattern),
  // for the user to review and save. Read-only against GitHub. An answer that
  // comes after the user left that draft is dropped, a failure included.
  async function importFromGitHub() {
    const { stillShown } = draftAsked();
    setImporting(true);
    try {
      const mapped = githubProtectionsToRules(
        await ghBranchProtections(repoPath),
      );
      if (!stillShown()) return;
      if (mapped.length === 0) {
        toast.info(
          "No branch protection rules found on GitHub (reading them needs repo-admin access).",
        );
        return;
      }
      setDraft((d) => {
        const found = new Map(mapped.map((m) => [m.pattern, m]));
        const old = new Set(d.protections.map((p) => p.pattern));
        return {
          ...d,
          protections: [
            // Under the old rule's id, so the save keeps what else the file says there.
            ...d.protections.map((p) => ({
              ...(found.get(p.pattern) ?? p),
              id: p.id,
            })),
            ...[...found.values()].filter((m) => !old.has(m.pattern)),
          ],
        };
      });
      toast.success(
        `Imported ${mapped.length} rule${mapped.length === 1 ? "" : "s"} from GitHub — review and save`,
      );
    } catch (e) {
      if (stillShown()) toastError(e);
    } finally {
      setImporting(false);
    }
  }

  async function doSave() {
    // Scope and repo are read before the await: the toast names where THIS save
    // went, and a save landing after a repo switch must not close the next
    // repo's dialog (RepositoryView is one instance across switches).
    const savedFor = repoPath;
    const { stillThere, stillShown } = draftAsked();
    const savedShared = scope === "shared";
    try {
      await (savedShared
        ? saveShared.mutateAsync({ config: draft, shown })
        : savePersonal.mutateAsync(draft));
    } catch (e) {
      const nextStep =
        e instanceof SharedBranchRulesError
          ? e.nextStep
          : "Your changes are still here. Save again to retry.";
      toastComposedError({
        title: `Couldn't save ${savedShared ? "shared branch rules" : "branch rules"}: ${presentError(e).summary}`,
        // Asked at settle: the draft may be gone, or another tab on screen.
        description: stillShown() ? nextStep : "Your changes weren't saved.",
        errors: [e],
      });
      return;
    }
    toast.success(
      savedShared
        ? "Saved to .gitdesktop/branch-rules.json — commit it to share with your team"
        : "Branch rules saved",
    );
    if (useUiStore.getState().repoPath !== savedFor || !stillThere()) return;
    const now = latestDraft.current;
    const changed = JSON.stringify(now) !== JSON.stringify(draft);
    if (!changed && stillShown()) onOpenChange(false);
    // The draft stays, behind another tab too: what changed while the save ran is an
    // edit of the rules it saved, and an unchanged draft follows the file again.
    else setShown(changed ? draft : now);
  }

  const promotionBranches = draft.promotionBranches;
  const namePattern = draft.naming.pattern.trim();
  const testMatches = namePattern !== "" && matchesGlob(namePattern, testName);
  const provider = gh.data?.provider;
  const prNoun = provider ? PR_NOUN[provider] : "pull request";
  // Only GitLab and Bitbucket carry a per-MR/PR delete choice the merge dialog
  // starts from; null while the forge probe is pending names no forge.
  const forgeChoiceLabel =
    provider === "gitlab" || provider === "bitbucket"
      ? shownProviderLabel(provider)
      : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] flex-col sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Branch rules</DialogTitle>
          <DialogDescription>
            Local guardrails and merge defaults for this repository. They help
            prevent accidents on any repo; GitHub's own protection still applies
            on push. Patterns are globs — <span className="font-mono">*</span>{" "}
            within a segment, <span className="font-mono">**</span> across{" "}
            <span className="font-mono">/</span>,{" "}
            <span className="font-mono">{"{a,b}"}</span> alternation.
          </DialogDescription>
        </DialogHeader>

        {/* Header and footer stay pinned; the rules (many protections + merge
            toggles) scroll so the dialog can't outgrow the viewport. */}
        <div
          ref={hostRef}
          tabIndex={-1}
          className={cn(DIALOG_SCROLL, "min-h-0 flex-1 space-y-4 outline-none")}
        >
          <div className="space-y-1.5">
            <div className="flex gap-1">
              <Button
                variant={scope === "personal" ? "secondary" : "ghost"}
                size="xs"
                onClick={() => setScope("personal")}
              >
                Personal
              </Button>
              <Button
                variant={scope === "shared" ? "secondary" : "ghost"}
                size="xs"
                onClick={() => setScope("shared")}
              >
                Shared with repository
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              {scope === "shared" ? (
                <>
                  Saved to{" "}
                  <span className="font-mono">
                    .gitdesktop/branch-rules.json
                  </span>{" "}
                  and committed — everyone with the repo gets them. Combines
                  with each person's personal rules.
                </>
              ) : (
                "Stored on this machine only. Your personal rules combine with the repo's shared rules."
              )}
            </p>
          </div>

          {notice ? (
            <LoadFailed
              message={notice}
              onRetry={() => void active.refetch()}
              retryRef={retryRef}
            />
          ) : null}
          {unread ? null : active.isPending ? (
            <Skeleton className="h-24 w-full" />
          ) : (
            <div className="space-y-6">
              <section className="space-y-2">
                <h3 className="text-xs font-medium">New branch names</h3>
                <label className="flex cursor-pointer items-center gap-2 text-xs">
                  <Checkbox
                    checked={draft.naming.enabled}
                    onCheckedChange={(c) => setNaming({ enabled: c === true })}
                  />
                  Require new branches to match a pattern
                </label>
                {draft.naming.enabled && (
                  <div className="space-y-2 pl-6">
                    <div className="space-y-1">
                      <Label htmlFor={patternInputId} className="text-xs">
                        Pattern
                      </Label>
                      <Input
                        id={patternInputId}
                        value={draft.naming.pattern}
                        onChange={(e) => setNaming({ pattern: e.target.value })}
                        placeholder="{feature,fix,chore}/*"
                        className="font-mono"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={hintInputId} className="text-xs">
                        Hint (shown when rejected)
                      </Label>
                      <Input
                        id={hintInputId}
                        value={draft.naming.hint}
                        onChange={(e) => setNaming({ hint: e.target.value })}
                        placeholder="feature/login, fix/crash"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={testNameInputId} className="text-xs">
                        Try a name
                      </Label>
                      <div className="flex items-center gap-2">
                        <Input
                          id={testNameInputId}
                          value={testName}
                          onChange={(e) => setTestName(e.target.value)}
                          placeholder="feature/login"
                          className="font-mono"
                        />
                        {testName.trim() !== "" && (
                          <span
                            className={
                              testMatches
                                ? "shrink-0 text-xs text-success"
                                : "shrink-0 text-xs text-destructive"
                            }
                          >
                            {testMatches ? "matches" : "rejected"}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </section>

              <section className="space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-medium">Protected branches</h3>
                  <div className="flex gap-1">
                    {ghReady && (
                      <Button
                        variant="outline"
                        size="xs"
                        disabled={importing}
                        onClick={importFromGitHub}
                        title="Import GitHub's branch protection rules"
                      >
                        <GithubLogoIcon data-icon="inline-start" />
                        Import from GitHub
                      </Button>
                    )}
                    <Button variant="outline" size="xs" onClick={addProtection}>
                      <PlusIcon data-icon="inline-start" />
                      Add
                    </Button>
                  </div>
                </div>
                {draft.protections.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    No protected branches. Add one to guard branches that match
                    a pattern (e.g. <span className="font-mono">main</span> or{" "}
                    <span className="font-mono">release/*</span>) against
                    deletion, force-pushes, and unwanted merge types.
                  </p>
                ) : (
                  <div className="space-y-3">
                    {draft.protections.map((p) => (
                      <div
                        key={p.id}
                        className="space-y-2 rounded-md border p-2.5"
                      >
                        <div className="flex items-center gap-2">
                          <Input
                            value={p.pattern}
                            onChange={(e) =>
                              updateProtection(p.id, {
                                pattern: e.target.value,
                              })
                            }
                            placeholder="main"
                            className="font-mono"
                          />
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label="Remove"
                            onClick={() => removeProtection(p.id)}
                          >
                            <TrashIcon />
                          </Button>
                        </div>
                        <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                          <label className="flex cursor-pointer items-center gap-1.5 text-xs">
                            <Checkbox
                              checked={p.blockDeletion}
                              onCheckedChange={(c) =>
                                updateProtection(p.id, {
                                  blockDeletion: c === true,
                                })
                              }
                            />
                            Block deletion
                          </label>
                          <label className="flex cursor-pointer items-center gap-1.5 text-xs">
                            <Checkbox
                              checked={p.blockForcePush}
                              onCheckedChange={(c) =>
                                updateProtection(p.id, {
                                  blockForcePush: c === true,
                                })
                              }
                            />
                            Block force-push
                          </label>
                          <label className="flex cursor-pointer items-center gap-1.5 text-xs">
                            <Checkbox
                              checked={p.requirePr}
                              onCheckedChange={(c) =>
                                updateProtection(p.id, {
                                  requirePr: c === true,
                                })
                              }
                            />
                            Require pull request
                          </label>
                        </div>
                        <div>
                          <span className="text-[11px] text-muted-foreground">
                            Allowed merges into this branch
                            {p.requirePr ? " (via pull request)" : ""}
                          </span>
                          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1.5">
                            {ALL_MERGE_METHODS.map((m) => (
                              <label
                                key={m}
                                className="flex cursor-pointer items-center gap-1.5 text-xs"
                              >
                                <Checkbox
                                  checked={p.allowedMergeMethods.includes(m)}
                                  onCheckedChange={(c) =>
                                    toggleMergeMethod(p.id, m, c === true)
                                  }
                                />
                                {MERGE_METHOD_LABEL[m]}
                              </label>
                            ))}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section className="space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-medium">Promotion branches</h3>
                  <Button
                    ref={addPromotionRef}
                    variant="outline"
                    size="xs"
                    onClick={addPromotionBranch}
                  >
                    <PlusIcon data-icon="inline-start" />
                    Add
                  </Button>
                </div>
                {promotionBranches.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    No promotion branches. Add a pattern (e.g.{" "}
                    <span className="font-mono">staging</span> or{" "}
                    <span className="font-mono">release/*</span>) to mark pull
                    requests from that branch as promotions — GitDesktop won't
                    offer to update them from their base.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {promotionBranches.map((pattern, i) => (
                      // Position IS the identity here: the entries are bare
                      // strings, so two blank rows would share any value-derived
                      // key. The inputs stay controlled from the array, so a
                      // removal re-renders the survivors correctly.
                      <div key={i} className="flex items-center gap-2">
                        <Input
                          ref={(el) => {
                            promotionRefs.current[i] = el;
                          }}
                          value={pattern}
                          onChange={(e) =>
                            updatePromotionBranch(i, e.target.value)
                          }
                          placeholder="staging"
                          className="font-mono"
                          aria-label={`Promotion branch pattern ${i + 1}`}
                        />
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`Remove promotion branch ${pattern || i + 1}`}
                          onClick={() => removePromotionBranch(i)}
                        >
                          <TrashIcon />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Personal only: the shared file never carries this start. */}
              {scope === "personal" && (
                <section className="space-y-2">
                  <h3 className="text-xs font-medium">After merging</h3>
                  <label className="flex cursor-pointer items-center gap-2 text-xs">
                    <Checkbox
                      checked={draft.deleteHeadAfterMerge}
                      onCheckedChange={(c) =>
                        setDraft((d) => ({
                          ...d,
                          deleteHeadAfterMerge: c === true,
                        }))
                      }
                      aria-describedby={afterMergeHintId}
                    />
                    {
                      'Start the merge dialog with "Delete branch on the remote after merging" ticked'
                    }
                  </label>
                  <p
                    id={afterMergeHintId}
                    className="pl-6 text-xs text-muted-foreground"
                  >
                    You can still untick it for any merge. The setting doesn't
                    tick it for a {prNoun} from a fork, the default branch, a
                    promotion branch, an agent session's branch, or a branch a
                    rule blocks from deletion.
                    {forgeChoiceLabel &&
                      ` When the setting doesn't tick it, a ${prNoun} whose branch can be deleted starts from its own delete choice on ${forgeChoiceLabel}.`}
                  </p>
                </section>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <DisabledReasonButton
            // Below `sm` the footer stacks and stretches the wrapper span; the
            // Button fills it to match the stretched Cancel beside it.
            className="w-full"
            onClick={() => void doSave()}
            disabled={!active.data || !dirty || saving.isPending}
            // Saving first: the save's optimistic patch already reads clean.
            reason={(() => {
              switch (true) {
                case saving.isPending:
                  return "Saving…";
                case unread:
                  return "Couldn't load branch rules";
                case !active.data:
                  return "Loading branch rules…";
                default:
                  return "No changes to save";
              }
            })()}
          >
            {scope === "shared" ? "Save to repository" : "Save changes"}
          </DisabledReasonButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
