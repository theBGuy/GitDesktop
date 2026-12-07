import { SparkleIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { useSelector } from "@tanstack/react-store";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { toast } from "sonner";
import { DIALOG_SCROLL } from "@/components/dialog-scroll";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { useFinishAndSurface } from "@/features/conversations/useAiStream";
import { required, useAppForm } from "@/lib/form";
import { normPath } from "@/lib/git/path";
import {
  isPublishActive,
  useBbWorkspaces,
  useGhPublishOwners,
  useKeptLocalHead,
  usePendingPublishes,
  usePublishRepo,
  useRepoIdentity,
} from "@/lib/git/queries";
import { useGenerateChord } from "@/lib/hotkeys/useGenerateChord";
import {
  ACT_PENDING_REASON,
  AI_DRAFT_PENDING_REASON,
  refuseWhileOffline,
  useOfflineHold,
} from "@/lib/offline-writes";
import { openExternalUrl } from "@/lib/open-external-url";
import { useAiEnabled } from "@/lib/settings/queries";
import { originNoteFor } from "@/lib/stores/notifications";
import {
  type PublishFormValues,
  setPublishDrafts,
  usePublishDraftStore,
} from "@/lib/stores/publish-draft";
import { toastError, toastErrorWithNote } from "@/lib/toast";
import {
  ARIA_DISABLED_CLASS,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { useSeedOnOpen } from "@/lib/use-seed-on-open";
import { cn } from "@/lib/utils";
import { useGenerateRepoDescription } from "../repo-settings/useGenerateRepoDescription";
import { keptLocalPublishRepoReason } from "./keep-local-copy";
import {
  PUBLISH_IDENTITY_PENDING,
  PUBLISH_PROVIDER_LABELS,
  publishingHold,
} from "./PublishPendingBanner";
import {
  clearDraft,
  draftActionOnOpen,
  draftFor,
  stampDraft,
  updateDraftValues,
} from "./publish-draft";

/** Bitbucket repo slugs must start alphanumeric, then allow dot/underscore/hyphen.
 *  A blank name is caught by the `required` validator, so don't double-flag it. */
const BB_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
function bbSlugWarning(value: string): string | null {
  const name = value.trim();
  if (!name || BB_SLUG_RE.test(name)) return null;
  return "Only letters, numbers, and . _ - are allowed, starting with a letter or number.";
}

/** Whether any `/`-separated segment leads with a dash. A whole-string leading
 *  dash is the argv flag hazard the backend refuses; an inner one isn't, but takes
 *  the same refusal on both publish paths — one rule, raised inline, not late. */
function hasDashLedSegment(value: string): boolean {
  return value
    .trim()
    .split("/")
    .some((segment) => segment.trim().startsWith("-"));
}

/** A slashed name that isn't exactly `owner/name` with both parts filled. */
function malformedOwnerName(value: string): boolean {
  if (!value.includes("/")) return false;
  const parts = value.trim().split("/");
  return parts.length !== 2 || parts.some((part) => part.trim() === "");
}

/** Why a GitHub name is refused, or null. Every publish path shares these, so
 *  the message a blocked Publish needs is available whether or not the owner
 *  picker rendered. */
function ghNameRefusal(value: string): string | null {
  if (hasDashLedSegment(value)) {
    return "A repository name can't start with a dash.";
  }
  if (malformedOwnerName(value)) {
    return "Type owner/name.";
  }
  return null;
}

/** Names GitHub refuses: blank, or anything `ghNameRefusal` names. Blank blocks
 *  silently, matching the `required` validator's no-inline-text style. Sharing
 *  the refusal set with the hint keeps blocked-implies-explained structural. */
function ghNameBlocked(value: string): boolean {
  return value.trim() === "" || ghNameRefusal(value) !== null;
}

/** The picker arm's hints: the refusals, plus a note that a typed `owner/name`
 *  wins over the select — that's how an org the listing can't reach (the 100-org
 *  cap, a token without `read:org`) stays publishable. */
function ghNameWarning(value: string): string | null {
  const refusal = ghNameRefusal(value);
  if (refusal) return refusal;
  if (value.includes("/")) {
    return "Publishing under the owner typed here, not the Owner select.";
  }
  return null;
}

/** Provider-specific inline hints on Name; GitLab's namespace needs none. The
 *  GitHub entry is the refusals alone — the dialog swaps in `ghNameWarning`
 *  where a picker exists for the advisory to point at. */
const NAME_WARNINGS: Record<
  "github" | "gitlab" | "bitbucket",
  ((value: string) => string | null) | undefined
> = {
  github: ghNameRefusal,
  gitlab: undefined,
  bitbucket: bbSlugWarning,
};

/** A field label with a muted second line — carries the reason a picker (and
 *  with it Publish) is disabled, which a disabled control can't hold itself. */
function StackedLabel({ label, hint }: { label: string; hint: string }) {
  return (
    <span className="flex flex-col gap-0.5">
      <span>{label}</span>
      <span className="font-normal text-muted-foreground">{hint}</span>
    </span>
  );
}

/** Space/comma-separated text → GitHub's lowercase, deduped, capped topic list.
 *  Mirrors GeneralSettingsSection's parser (GitHub normalizes topics the same). */
function parseTopics(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,]+/)
        .map((t) => t.toLowerCase().replace(/[^a-z0-9-]/g, ""))
        .filter(Boolean),
    ),
  ].slice(0, 20);
}

/** Why Generate holds while the publish runs: the description it would revise
 *  has already been sent. */
const PUBLISH_PENDING_GENERATE_REASON = "Wait for the publish to finish";

/** The form's defaultValues, constant across renders, repos and resets: useForm
 *  re-applies them to an untouched form whenever they change, so per-open values
 *  (the repo's name, a restored draft) arrive only through the seed's reset. */
const BLANK_PUBLISH_VALUES: PublishFormValues = {
  name: "",
  description: "",
  homepage: "",
  topics: "",
  workspace: "",
  owner: "",
  isPrivate: true,
};

export function PublishDialog({
  repoPath,
  provider,
  defaultName,
  open,
  onOpenChange,
}: {
  repoPath: string;
  /** Chosen explicitly by the caller — an unpublished repo has no remote to
   *  detect a provider from. */
  provider: "github" | "gitlab" | "bitbucket";
  defaultName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const publish = usePublishRepo(repoPath);
  const queryClient = useQueryClient();
  // Any instance's publish of this repo, so the other host's dialog holds too.
  const pendingPublish = usePendingPublishes(repoPath)[0];
  // The publish's key carries the repo identity, so sibling worktrees see it:
  // while it resolves the submit fails closed. An identity error is settled and
  // publishes under the path-only key.
  const identity = useRepoIdentity(repoPath);
  // Publishing pushes HEAD's branch, so a kept-local HEAD holds the submit.
  const keptHead = useKeptLocalHead(repoPath);
  const identityLoading = identity.data === undefined && !identity.isError;
  // The one spelling of draft identity: every draft-store read and write keys
  // on it. The store keeps a failed draft per repo across unmounts and dialog
  // instances, for a retry when this repo's dialog reopens on the same provider.
  // A success or an owned idle close clears it; an open on another provider
  // that reseeds retires it.
  const repoKey = normPath(repoPath);
  // The repo key whose stored draft THIS instance restored, or held when its
  // own submit failed. Compared to repoKey, never tested for truth: the seed's
  // skip arm can carry a claim across a repo switch. State, so the mirror gates
  // on it.
  const [ownsDraft, setOwnsDraft] = useState<string | null>(null);
  // The user's close rule (Esc, the X, the backdrop, the footer button): an idle
  // close discards a draft this instance showed, while a close during a publish
  // leaves it to that publish, whose success clears it and whose failure
  // stamps it.
  function closeOrOpen(next: boolean) {
    if (!next && !pendingPublish && ownsDraft === repoKey) {
      setPublishDrafts((drafts) => clearDraft(drafts, repoKey));
      setOwnsDraft(null);
    }
    onOpenChange(next);
  }
  const aiEnabled = useAiEnabled();
  const descGen = useGenerateRepoDescription(repoPath);
  // Closing mid-generation never cancels the run: it finishes into the retained
  // form state, and this surfaces the result while the dialog is away. The lone
  // host passes a plain open setter, so `onOpenChange(true)` reopens.
  const surface = useFinishAndSurface(repoPath, open, {
    cancel: descGen.cancel,
    generating: descGen.generating,
    // Bypasses the user's rule: navigation destroys no draft, and this runs
    // after the switch render, where `pendingPublish` is the new repo's.
    close: () => onOpenChange(false),
    readyTitle: "Repository description ready",
    readyDescription: "It's waiting in the dialog.",
    reopen: () => onOpenChange(true),
  });
  // Which repo's draft THIS instance's form holds, stamped on every open
  // transition ahead of the seed's skip arm. With seedGenRef it gates only this
  // instance's settle: the success close, which values a failure stamps, and
  // whether the failure claims the draft (setOwnsDraft).
  const draftRepoRef = useRef(repoKey);
  // Bumped wherever the seed resets the form: the repo stamp can't tell drafts
  // apart within one repo, since an A→B→A round trip returns to the same key.
  const seedGenRef = useRef(0);
  const isGitLab = provider === "gitlab";
  const isBitbucket = provider === "bitbucket";
  const isGitHub = provider === "github";
  const remoteLabel = PUBLISH_PROVIDER_LABELS[provider];

  // Bitbucket creates the repo under a workspace; only workspaces the viewer can
  // administer can receive a new repo, so default to the first of those (else the
  // first workspace at all). Only fetched when the Bitbucket dialog is open.
  const workspaces = useBbWorkspaces(open && isBitbucket);
  const defaultWorkspace =
    workspaces.data?.find((w) => w.administrator)?.slug ??
    workspaces.data?.[0]?.slug ??
    "";
  // value ≠ label isn't a risk here (slug is both), but the Base UI Select still
  // needs an items map to render the closed trigger. The map can't carry the
  // order — an all-digit slug would sort to the front — so pass it separately.
  const workspaceSlugs = (workspaces.data ?? []).map((w) => w.slug);
  const workspaceItems = Object.fromEntries(workspaceSlugs.map((s) => [s, s]));

  // GitHub creates the repo under an owner — your account or an org. Only fetched
  // when the GitHub dialog is open. The picker is hidden only when the listing
  // NEVER loaded: react-query keeps `data` across a failed background refetch,
  // and stale owners beat yanking the picker mid-edit. A typed `owner/name`
  // targets that owner either way.
  const owners = useGhPublishOwners(open && isGitHub);
  const ghPickerActive = isGitHub && !(owners.isError && !owners.data);
  const ownerLogins = owners.data
    ? [owners.data.viewer, ...owners.data.orgs.map((o) => o.login)]
    : [];
  const ownerItems = Object.fromEntries(ownerLogins.map((l) => [l, l]));
  // Orgs whose member policy (or the viewer's role) forbids creation are shown
  // disabled with the reason as row text — a 403 after submit explains nothing.
  const blockedOrgs = (owners.data?.orgs ?? []).filter((o) => !o.canCreate);
  const disabledOwners = new Set(blockedOrgs.map((o) => o.login));
  const ownerAnnotations = Object.fromEntries(
    blockedOrgs.map((o) => [
      o.login,
      // Not muted: the row's own `data-disabled:opacity-50` already halves it,
      // and the reason a row is disabled has to stay readable.
      <span className="shrink-0 text-[11px] text-foreground">
        Can't create repositories
      </span>,
    ]),
  );

  const form = useAppForm({
    defaultValues: BLANK_PUBLISH_VALUES,
    onSubmit: async ({ value }) => {
      if (refuseWhileOffline()) return;
      // Fire-time twin of the render gate: a submit raced past a stale render
      // still meets the cache, which marks a publish pending at mutate.
      if (isPublishActive(queryClient, repoPath, identity.data)) return;
      if (identityLoading) return;
      const submitGen = seedGenRef.current;
      const name = value.name.trim();
      // The publish backend takes `owner/repo` in `name`; compose it only for an
      // org — the viewer's own login publishes under the bare name, and a name
      // that already carries an owner targets that owner as typed.
      const target =
        ghPickerActive &&
        !name.includes("/") &&
        value.owner &&
        value.owner !== owners.data?.viewer
          ? `${value.owner}/${name}`
          : name;
      try {
        const url = await publish.mutateAsync({
          provider,
          name: target,
          isPrivate: value.isPrivate,
          description: value.description,
          homepage: value.homepage.trim(),
          topics: parseTopics(value.topics),
          workspace: isBitbucket ? value.workspace : undefined,
        });
        // The publish can settle after a repo switch, and the header keeps this
        // dialog mounted across one, so the close below answers to the draft's
        // repo. The toast fires either way, naming the repo that was published.
        const originNote = originNoteFor(repoPath);
        toast.success(`Published ${target}`, {
          description: originNote ? `${originNote} · ${url}` : url,
          action: { label: "View", onClick: () => openExternalUrl(url) },
        });
        // Closed whenever the form still holds THIS submit's draft — leaving an
        // already-published draft open is a duplicate factory.
        const ourDraft =
          draftRepoRef.current === repoKey && seedGenRef.current === submitGen;
        if (ourDraft) onOpenChange(false);
        setPublishDrafts((drafts) => clearDraft(drafts, repoKey));
        // Compare-and-clear: since the submit, this instance may own another
        // repo's restored draft, and that claim isn't this settle's to drop.
        setOwnsDraft((owned) => (owned === repoKey ? null : owned));
      } catch (e) {
        // Read at the failure, not before it: a publish that fails after a repo
        // switch has to name the repo it belongs to, same as the success arm.
        const originNote = originNoteFor(repoPath);
        if (originNote) toastErrorWithNote(e, originNote);
        else toastError(e);
        // Stamped even after an unmount, so the next open of this repo restores
        // it. Edits made during the run count only while this form still holds
        // the submitted draft; a reseed since means the submitted values are it.
        const formStillHoldsDraft =
          draftRepoRef.current === repoKey && seedGenRef.current === submitGen;
        setPublishDrafts((drafts) =>
          stampDraft(
            drafts,
            repoKey,
            provider,
            formStillHoldsDraft ? form.state.values : value,
          ),
        );
        if (formStillHoldsDraft) setOwnsDraft(repoKey);
      }
    },
  });

  // The live name drives the AI grounding (the repo isn't published yet).
  const nameVal = useSelector(form.store, (s) => s.values.name);
  const workspaceVal = useSelector(form.store, (s) => s.values.workspace);
  const ownerVal = useSelector(form.store, (s) => s.values.owner);
  // Bitbucket-only submit gate: a valid slug and a chosen workspace. The name's
  // `warning` hint already explains a bad slug inline; a missing workspace can't
  // happen once the picker seeds, but guard it so submit never fires half-formed.
  const bbBlocked =
    isBitbucket &&
    (bbSlugWarning(nameVal) !== null || nameVal.trim() === "" || !workspaceVal);
  // Refused names are refused on every GitHub path; only the picker adds the
  // unseeded-owner gate, and a typed owner exempts a name from it.
  const ghBlocked =
    isGitHub &&
    (ghNameBlocked(nameVal) ||
      (ghPickerActive && !ownerVal && !nameVal.includes("/")));
  // The refusals ride every arm so a refused name is explained wherever it
  // blocks (blank and the unseeded-owner gate stay deliberately silent); the
  // advisory names the Owner select, so it rides only the arm that renders one.
  const nameWarning = ghPickerActive ? ghNameWarning : NAME_WARNINGS[provider];

  const seedOnOpen = useEffectEvent(() => {
    const prev = draftRepoRef.current;
    draftRepoRef.current = repoKey;
    // A generation still streaming — or one that settled while the dialog was
    // closed — leaves the description and topics in form state, which this
    // reset would blank on reopen.
    if (surface.shouldSkipSeed(descGen.generating)) return;
    const failed = draftFor(usePublishDraftStore.getState().byRepo, repoKey);
    const action = draftActionOnOpen({
      prevRepo: prev,
      repo: repoKey,
      submitting: form.state.isSubmitting,
      failed,
      provider,
    });
    if (action === "keep") return;
    if (action === "restore" && failed) {
      seedGenRef.current += 1;
      // Every reset keeps the defaults: a bare one would move them, and the next
      // render's update() would reset the untouched form back to the constant.
      form.reset(failed.values, { keepDefaultValues: true });
      setOwnsDraft(repoKey);
      return;
    }
    // Retired before the reset, so the mirror can't write the defaults over it.
    setPublishDrafts((drafts) => clearDraft(drafts, repoKey));
    setOwnsDraft(null);
    seedGenRef.current += 1;
    form.reset(
      { ...BLANK_PUBLISH_VALUES, name: defaultName },
      { keepDefaultValues: true },
    );
  });
  useSeedOnOpen(open, seedOnOpen);

  // Edits to a failed draft this open instance shows keep the store current.
  // The form's values move only through this dialog's own writes (edits, the
  // owner and workspace seeds, Generate, the seed's reset), and in-repo ones
  // rightly mirror. The subscription is keyed to the owned repoKey and torn
  // down on a switch before any new-repo seed, so it never writes one repo's
  // values into another's draft.
  const storedProvider = usePublishDraftStore(
    (s) => s.byRepo[repoKey]?.provider,
  );
  useEffect(() => {
    if (!open || ownsDraft !== repoKey || storedProvider !== provider) return;
    const sub = form.store.subscribe(() => {
      setPublishDrafts((drafts) =>
        updateDraftValues(drafts, repoKey, form.state.values),
      );
    });
    return () => sub.unsubscribe();
  }, [open, ownsDraft, storedProvider, provider, repoKey, form]);

  // Workspaces load after the dialog opens, so seed the picker once they arrive
  // (and only while the field is still empty — never stomp a user's pick).
  const seedWorkspace = useEffectEvent((slug: string) => {
    if (!form.state.values.workspace && slug) {
      form.setFieldValue("workspace", slug);
    }
  });
  useEffect(() => {
    if (open && isBitbucket) seedWorkspace(defaultWorkspace);
  }, [open, isBitbucket, defaultWorkspace]);

  // Owners load after the dialog opens, so seed the picker once they arrive, and
  // re-seed whenever the held owner isn't in the list the data now describes — a
  // gh account switch refetches into a list the old viewer is absent from, and
  // composing under it would create the repo on the wrong account. Validity is
  // derived from the current list rather than cleared by each writer, so an org
  // that simply drops out is covered by the same arm.
  const defaultOwner = owners.data?.viewer ?? "";
  const seedOwner = useEffectEvent((viewer: string, logins: string[]) => {
    if (!viewer) return;
    const held = form.state.values.owner;
    if (!held || !logins.includes(held)) {
      form.setFieldValue("owner", viewer);
    }
  });
  useEffect(() => {
    if (open && isGitHub) seedOwner(defaultOwner, ownerLogins);
  }, [open, isGitHub, defaultOwner, ownerLogins]);

  // Shared by the Generate button and the generate chord below.
  async function runGenerate() {
    // The hook resolves void and fires `onResult` only for a run that produced
    // usable content, so this flag is the settled-with-result signal.
    let ok = false;
    try {
      await descGen.generate({
        repoName: nameVal.trim() || defaultName,
        onResult: ({ description, topics }) => {
          ok = true;
          if (description) {
            form.setFieldValue("description", description);
          }
          // Bitbucket has no topics field — drop that arm.
          if (!isBitbucket && topics.length) {
            form.setFieldValue("topics", topics.join(" "));
          }
        },
      });
    } finally {
      // Every arm reports: a throw that skipped this would strand the surface's
      // one-shot state armed, swallowing the next run's settle.
      surface.noteRunSettled(ok);
    }
  }
  // This dialog opens from the header over any tab, including Changes where the
  // global generate-commit-message action is live. The chord is swallowed here
  // whenever it may fire, generate-capable or not (the hook mirrors the global
  // listener's own guards). Mounted on DialogContent, not the
  // <form>: the X close button is a form SIBLING inside the Popup. A running
  // publish holds it like the button: the draft it would revise has been sent.
  const isSubmitting = useSelector(form.store, (s) => s.isSubmitting);
  const generateChord = useGenerateChord({
    enabled: aiEnabled && !descGen.generating && !isSubmitting,
    run: runGenerate,
  });

  // The one submit gate, shared by the button and the form's native submit:
  // Enter must submit exactly when the button would. Publishing holds offline
  // rather than park: a parked create would land after the dialog was left.
  const offlineHold = useOfflineHold();
  // A publish of this repo from any instance blocks a second one.
  const submitBlocked =
    keptHead !== null ||
    descGen.generating ||
    bbBlocked ||
    ghBlocked ||
    !!offlineHold ||
    pendingPublish !== undefined ||
    identityLoading;
  // Keep local, the running description draft, the running publish, offline and
  // the identity read carry a reason, Keep local first (no wait lifts it), then
  // running-first, so a flip between them never drops focus to a native disable;
  // the name refusals keep their field hints and a plain disable. The identity
  // read ranks last: it settles in milliseconds, so above offline it would flip
  // the reason twice.
  // This dialog's own submit keeps ACT_PENDING_REASON; another's names its publish.
  const offlineSubmit = useDisabledReason({
    disabled: submitBlocked || isSubmitting,
    reason: (() => {
      switch (true) {
        case keptHead !== null:
          return keptLocalPublishRepoReason(keptHead);
        case descGen.generating:
          return AI_DRAFT_PENDING_REASON;
        case isSubmitting:
          return ACT_PENDING_REASON;
        case pendingPublish !== undefined:
          return publishingHold(pendingPublish);
        case offlineHold !== undefined:
          return offlineHold;
        case identityLoading:
          return PUBLISH_IDENTITY_PENDING;
        default:
          return undefined;
      }
    })(),
  });

  const githubScope = ghPickerActive ? (
    <>
      It's created under the selected owner; typing{" "}
      <span className="font-mono">owner/name</span> publishes under that owner
      instead.
    </>
  ) : (
    <>
      Use <span className="font-mono">owner/name</span> to publish under an
      organization.
    </>
  );

  return (
    <Dialog open={open} onOpenChange={closeOrOpen}>
      <DialogContent
        className="flex max-h-[85vh] flex-col"
        onKeyDown={generateChord.onKeyDown}
      >
        <form
          className="flex min-h-0 flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (submitBlocked) return;
            form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle className="pr-8">Publish to {remoteLabel}</DialogTitle>
            <DialogDescription>
              Creates a{" "}
              {isBitbucket
                ? "Bitbucket repository"
                : isGitLab
                  ? "GitLab project"
                  : "GitHub repository"}
              , adds it as <span className="font-mono">origin</span>, and pushes
              the current branch.{" "}
              {isBitbucket ? (
                <>It's created under the selected workspace.</>
              ) : isGitLab ? (
                <>It lands in your namespace (groups aren't supported yet).</>
              ) : (
                githubScope
              )}
            </DialogDescription>
          </DialogHeader>
          {/* Fields scroll; header and submit footer stay pinned. */}
          <div className={cn(DIALOG_SCROLL, "min-h-0 flex-1 space-y-4")}>
            {/* GitHub creates the repo under an owner — pick it first. */}
            {ghPickerActive && (
              <form.AppField name="owner">
                {(field) => (
                  <field.SelectField
                    label={
                      owners.isPending ? (
                        <StackedLabel
                          label="Owner"
                          hint="Loading your account and organizations…"
                        />
                      ) : (
                        "Owner"
                      )
                    }
                    items={ownerItems}
                    order={ownerLogins}
                    disabled={owners.isPending || !owners.data}
                    disabledItems={disabledOwners}
                    annotations={ownerAnnotations}
                    sizeToContent
                  />
                )}
              </form.AppField>
            )}
            {/* Bitbucket creates the repo under a workspace — pick it first. */}
            {isBitbucket && (
              <form.AppField name="workspace">
                {(field) => (
                  <field.SelectField
                    label={
                      workspaces.isPending ? (
                        <StackedLabel
                          label="Workspace"
                          hint="Loading your workspaces…"
                        />
                      ) : (
                        "Workspace"
                      )
                    }
                    items={workspaceItems}
                    order={workspaceSlugs}
                    disabled={workspaces.isPending || !workspaces.data?.length}
                  />
                )}
              </form.AppField>
            )}
            <form.AppField
              name="name"
              validators={{ onChange: ({ value }) => required(value) }}
            >
              {(field) => (
                <field.TextField
                  label={
                    isBitbucket ? (
                      <StackedLabel
                        label="Name"
                        hint="Becomes the repository URL slug on Bitbucket"
                      />
                    ) : (
                      "Name"
                    )
                  }
                  placeholder="my-project"
                  warning={nameWarning}
                />
              )}
            </form.AppField>

            {aiEnabled && (
              <div className="flex justify-end">
                {descGen.generating ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="text-muted-foreground"
                    onClick={descGen.cancel}
                  >
                    <Spinner data-icon="inline-start" />
                    Cancel
                  </Button>
                ) : (
                  <DisabledReasonButton
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={isSubmitting}
                    reason={PUBLISH_PENDING_GENERATE_REASON}
                    onClick={runGenerate}
                    title={
                      isBitbucket
                        ? `Suggest a description from the README with AI${generateChord.hint}`
                        : `Suggest a description + topics from the README with AI${generateChord.hint}`
                    }
                  >
                    <SparkleIcon data-icon="inline-start" />
                    {isBitbucket
                      ? "Generate description"
                      : "Generate description & topics"}
                  </DisabledReasonButton>
                )}
              </div>
            )}

            <form.AppField name="description">
              {(field) => (
                <field.TextField
                  label="Description (optional)"
                  placeholder="What is this project?"
                />
              )}
            </form.AppField>
            {/* Bitbucket has no topics — hide the field there. */}
            {!isBitbucket && (
              <form.AppField name="topics">
                {(field) => (
                  <field.TextField
                    label="Topics (optional, separate with spaces)"
                    placeholder="react typescript cli"
                  />
                )}
              </form.AppField>
            )}
            {/* GitLab projects have no homepage field — the arm drops it.
                Bitbucket keeps it but calls it "Website". */}
            {!isGitLab && (
              <form.AppField name="homepage">
                {(field) => (
                  <field.TextField
                    label={
                      isBitbucket ? "Website (optional)" : "Homepage (optional)"
                    }
                    placeholder="https://…"
                  />
                )}
              </form.AppField>
            )}
          </div>

          {pendingPublish && (
            <p className="text-xs text-muted-foreground">
              Publishing pushes this branch's full history and can take a few
              minutes. You can close this and keep working; it stays visible at
              the top of the repository until it finishes.
            </p>
          )}

          <DialogFooter className="sm:items-center">
            <form.AppField name="isPrivate">
              {(field) => (
                <field.CheckboxField
                  label="Keep this code private"
                  className="mr-auto flex cursor-pointer items-center gap-2 text-xs text-muted-foreground"
                />
              )}
            </form.AppField>
            <Button
              type="button"
              variant="outline"
              onClick={() => closeOrOpen(false)}
            >
              {/* Never "Cancel" while a publish runs: closing this dialog is all
                  it does — the publish itself can't be called off. */}
              {pendingPublish ? "Close" : "Cancel"}
            </Button>
            <form.AppForm>
              <span
                className={cn(
                  "inline-flex",
                  offlineSubmit.blockedReason && "cursor-not-allowed",
                )}
                title={offlineSubmit.wrapperTitle}
              >
                <form.SubmitButton
                  focusableWhenDisabled={!!offlineSubmit.blockedReason}
                  disabled={submitBlocked}
                  aria-describedby={offlineSubmit.describedBy}
                  className={ARIA_DISABLED_CLASS}
                >
                  Publish
                </form.SubmitButton>
                {offlineSubmit.blockedReason ? (
                  <span id={offlineSubmit.reasonId} className="sr-only">
                    {offlineSubmit.blockedReason}
                  </span>
                ) : null}
              </span>
            </form.AppForm>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
