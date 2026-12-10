import { useSelector } from "@tanstack/react-store";
import { useEffect, useEffectEvent, useRef } from "react";
import { toast } from "sonner";
import { DIALOG_SCROLL } from "@/components/dialog-scroll";
import { hostedImagesFor } from "@/components/markdown/markdown-images";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  CREATING_DISCARD_BODY,
  type DiscardPrompt,
  useDiscardGuard,
  useTextBaseline,
} from "@/components/use-discard-guard";
import { useExpandableEditor } from "@/components/use-expandable-editor";
import { useCancelOnIdentityChange } from "@/features/conversations/useAiStream";
import { ScopeRefreshHint } from "@/features/repo-settings/ScopeRefreshHint";
import { createdNumberOf } from "@/lib/attachments/references";
import { required, useAppForm } from "@/lib/form";
import { useForgeGhHost } from "@/lib/git/host";
import { useCreateDiscussion, useDiscussionMeta } from "@/lib/git/queries";
import {
  ACT_PENDING_REASON,
  refuseWhileOffline,
  useOfflineHold,
} from "@/lib/offline-writes";
import { openExternalUrl } from "@/lib/open-external-url";
import { useRepoVisitKey } from "@/lib/stores/repo-visit";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import {
  ARIA_DISABLED_CLASS,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { useDraftCreateHold } from "@/lib/use-draft-create-hold";
import { useSeedOnOpen } from "@/lib/use-seed-on-open";
import { cn } from "@/lib/utils";

const DISCARD_PROMPT: DiscardPrompt = { kind: "draft" };

export function CreateDiscussionDialog({
  repoPath,
  open,
  onOpenChange,
}: {
  repoPath: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const meta = useDiscussionMeta(repoPath, open);
  const createDiscussion = useCreateDiscussion(repoPath);
  const bodyHostedImages = hostedImagesFor(repoPath, useForgeGhHost(repoPath));
  const selectDiscussion = useUiStore((s) => s.selectDiscussion);
  const categories = meta.data?.categories ?? [];
  const repoId = meta.data?.repoId ?? "";
  // The host panel is retained across repo switches, so a draft left open would
  // carry one repo's category into the next repo's create. A new repository
  // visit closes it, a return the hidden panel never rendered included; the
  // next open reseeds.
  const visitKey = useRepoVisitKey(repoPath);
  useCancelOnIdentityChange(visitKey, () => onOpenChange(false));
  // Which repo's draft the form holds, and which viewing session (the hold's
  // draft generation) — both stamped by the seed: a create settling after a
  // close-and-reopen (here or in another repo) closes only the draft submitted.
  const draftRepoRef = useRef(repoPath);

  const form = useAppForm({
    defaultValues: { title: "", body: "", categoryId: "" },
    onSubmit: async ({ value }) => {
      if (refuseWhileOffline()) return;
      const run = createHold.begin();
      try {
        const created = await createDiscussion.mutateAsync({
          repoId,
          categoryId: value.categoryId,
          title: value.title.trim(),
          body: value.body,
        });
        // A created discussion's reply can lack its number or link: nothing
        // prints "#0", and an empty link gets no description or View.
        const number = createdNumberOf(created);
        const { url } = created;
        toast.success(
          number === null
            ? "Opened discussion"
            : `Opened discussion #${number}`,
          url === ""
            ? undefined
            : {
                description: url,
                action: { label: "View", onClick: () => openExternalUrl(url) },
              },
        );
        if (draftRepoRef.current === repoPath && createHold.holds(run.gen))
          onOpenChange(false);
        // Adopt the new discussion only while this repo is still on screen —
        // the create can settle after a repo switch.
        if (number !== null && useUiStore.getState().repoPath === repoPath)
          selectDiscussion({ number });
      } catch (e) {
        toastError(e);
      } finally {
        run.end();
      }
    },
  });
  const createHold = useDraftCreateHold(form);
  // The category is a pick: only the text counts toward a discard.
  const baseline = useTextBaseline<"title" | "body">();
  const guard = useDiscardGuard({
    open,
    isDirty: () =>
      baseline.changed({
        title: form.state.values.title,
        body: form.state.values.body,
      }),
    prompt: DISCARD_PROMPT,
    sendingBody: () => (createHold.isRunning() ? CREATING_DISCARD_BODY : null),
    onOpenChange,
  });

  const categoryId = useSelector(form.store, (s) => s.values.categoryId);
  // Starting a discussion holds offline rather than park: a parked create
  // would land after the dialog was left behind. The running create, offline,
  // and a missing category each carry a reason, ranked running-first, so a flip
  // between them never drops focus to a native disable.
  const offlineHold = useOfflineHold();
  const isSubmitting = createHold.running;
  const offlineSubmit = useDisabledReason({
    disabled: !categoryId || !!offlineHold || isSubmitting,
    reason: (() => {
      switch (true) {
        case isSubmitting:
          return ACT_PENDING_REASON;
        case offlineHold !== undefined:
          return offlineHold;
        case !categoryId:
          return "Choose a category first";
        default:
          return undefined;
      }
    })(),
  });

  // keepDefaultValues: otherwise the per-render options sync clobbers the
  // reset values back to empty on an untouched form.
  const seedOnOpen = useEffectEvent(() => {
    draftRepoRef.current = repoPath;
    createHold.nextDraft();
    const seeded = { title: "", body: "" };
    form.reset(
      { ...seeded, categoryId: categories[0]?.id ?? "" },
      { keepDefaultValues: true },
    );
    baseline.mark(seeded);
  });
  // Seed the default category once the (async) category list arrives.
  const ensureCategory = useEffectEvent(() => {
    if (!categoryId) form.setFieldValue("categoryId", categories[0].id);
  });
  useSeedOnOpen(open, seedOnOpen);
  useEffect(() => {
    if (open && categories.length > 0) ensureCategory();
  }, [open, categories.length]);

  const categoryItems = Object.fromEntries(
    categories.map((c) => [c.id, c.emoji ? `${c.emoji} ${c.name}` : c.name]),
  );

  const expand = useExpandableEditor(open);
  return (
    <Dialog open={open} onOpenChange={guard.onOpenChange}>
      <DialogContent
        className={cn(
          "flex max-h-[85vh] flex-col sm:max-w-2xl",
          expand.contentClass,
        )}
        onKeyDown={expand.composeKeyDown()}
      >
        <form
          className="flex min-h-0 min-w-0 flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            // Form-core doesn't refuse a submit while one runs.
            if (createHold.isRunning()) return;
            form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle>New discussion</DialogTitle>
            <DialogDescription>
              Starts a discussion on GitHub in the chosen category.
            </DialogDescription>
          </DialogHeader>

          {/* Fields scroll; header and submit footer stay pinned. */}
          <div
            className={cn(
              DIALOG_SCROLL,
              "min-h-0 flex-1 space-y-4",
              expand.bodyClass,
            )}
          >
            <ScopeRefreshHint
              scope="write:discussion"
              action="Creating a discussion"
              coveredBy={["repo"]}
            />
            <div className="min-w-0">
              <form.AppField name="categoryId">
                {(field) => (
                  <field.SelectField label="Category" items={categoryItems} />
                )}
              </form.AppField>
            </div>
            <form.AppField
              name="title"
              validators={{ onChange: ({ value }) => required(value) }}
            >
              {(field) => (
                <field.TextField
                  label="Title"
                  placeholder="Summarize the discussion"
                  readOnly={isSubmitting}
                />
              )}
            </form.AppField>
            <form.AppField name="body">
              {(field) => (
                <field.MarkdownField
                  label="Body"
                  hostedImages={bodyHostedImages}
                  placeholder="What would you like to discuss?"
                  rows={8}
                  readOnly={isSubmitting}
                  longForm
                  expand={expand.editor}
                />
              )}
            </form.AppField>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => guard.requestClose()}
            >
              Cancel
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
                  disabled={!categoryId || !!offlineHold || isSubmitting}
                  pending={isSubmitting}
                  aria-describedby={offlineSubmit.describedBy}
                  className={ARIA_DISABLED_CLASS}
                >
                  Start discussion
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
