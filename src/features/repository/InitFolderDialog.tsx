import { type RefObject, useId, useRef, useState } from "react";
import { ignoreHeldEnter } from "@/components/confirm-swap-focus";
import { DIALOG_SCROLL } from "@/components/dialog-scroll";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useAppForm } from "@/lib/form";
import { useGlobalDefaultBranch } from "@/lib/git/queries";
import { GITIGNORE_TEMPLATES } from "@/lib/git/repo-templates";
import {
  ARIA_DISABLED_CLASS,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { useDraftCreateHold } from "@/lib/use-draft-create-hold";
import { cn } from "@/lib/utils";
import {
  dismissOffer,
  type FolderOffer,
  makeRepository,
  useInitFolder,
} from "./init-folder";

const NONE = "__none__";
const GITIGNORE_ITEMS: Record<string, string> = {
  [NONE]: "None",
  ...Object.fromEntries(GITIGNORE_TEMPLATES.map((name) => [name, name])),
};

/** Whether the form has a field: one for each file the folder lacks. */
const hasFields = (offer: FolderOffer) =>
  !offer.hasReadme || !offer.hasGitignore;

/** The one host of `useInitFolder`'s offer, mounted once in App. The answered offer stays
 *  drawn through the exit animation, so its text doesn't blank while the dialog fades. */
export function InitFolderDialog() {
  const offer = useInitFolder((s) => s.offer);
  // The branch `git init` uses, from global git config; "main" when unset. The dialog
  // names the branch it will use.
  const globalDefaultBranch = useGlobalDefaultBranch();
  const defaultBranch = (globalDefaultBranch.data ?? "").trim() || "main";
  const [shown, setShown] = useState<FolderOffer | null>(null);
  if (offer !== null && shown !== offer) setShown(offer);
  const view = offer ?? shown;
  const cancelRef = useRef<HTMLButtonElement>(null);

  return (
    <Dialog
      open={offer !== null}
      onOpenChange={(open) => {
        if (!open) dismissOffer();
      }}
    >
      <DialogContent
        className="flex max-h-[85vh] flex-col"
        // Without a field the scroller is the first tab stop, and its ring would frame
        // the whole text.
        initialFocus={view === null || hasFields(view) ? undefined : cancelRef}
      >
        {view === null ? null : (
          // Keyed on the offer: the popup stays mounted when one replaces another, and
          // the form must not inherit its choices.
          <InitFolderForm
            key={view.id}
            offer={view}
            defaultBranch={defaultBranch}
            cancelRef={cancelRef}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function InitFolderForm({
  offer,
  defaultBranch,
  cancelRef,
}: {
  offer: FolderOffer;
  defaultBranch: string;
  cancelRef: RefObject<HTMLButtonElement | null>;
}) {
  const form = useAppForm({
    defaultValues: { readme: false, gitignore: NONE },
    onSubmit: async ({ value }) => {
      const run = createHold.begin();
      try {
        await makeRepository(offer, {
          defaultBranch,
          readme: value.readme,
          gitignore: value.gitignore === NONE ? null : value.gitignore,
        });
      } finally {
        run.end();
      }
    },
  });
  const createHold = useDraftCreateHold(form);
  const titleId = useId();

  // Held with a reason while it runs, so the button keeps the focus its press
  // left on it.
  const { blockedReason, reasonId, wrapperTitle, describedBy } =
    useDisabledReason({
      disabled: createHold.running,
      reason: "Creating the repository…",
    });

  return (
    <form
      className="flex min-h-0 min-w-0 flex-col gap-4"
      onKeyDown={ignoreHeldEnter}
      onSubmit={(e) => {
        e.preventDefault();
        // Form-core doesn't refuse a submit while one runs.
        if (createHold.isRunning()) return;
        form.handleSubmit();
      }}
    >
      <div className="flex min-h-0 flex-1 flex-col gap-1">
        <DialogHeader>
          <DialogTitle id={titleId} className="pr-8 wrap-anywhere">
            Make "{offer.name}" a repository?
          </DialogTitle>
        </DialogHeader>
        {/* The title and the buttons stay in view; the path is the part that can grow. */}
        <div
          // With no field inside, a tab stop: WebKit can't focus a scroller by itself.
          {...(hasFields(offer)
            ? null
            : { role: "group", "aria-labelledby": titleId, tabIndex: 0 })}
          className={cn(
            DIALOG_SCROLL,
            "min-h-0 flex-1 space-y-4 outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
          )}
        >
          <DialogDescription
            render={<div />}
            className="space-y-1 wrap-anywhere"
          >
            <p>
              {offer.path} isn't a Git repository yet.
              {offer.hasFiles
                ? " Your files stay as they are and show up in Changes, except the ones Git ignores. Nothing is committed until you commit."
                : null}
            </p>
            <p>
              It starts on the "{defaultBranch}" branch (change in Settings).
            </p>
          </DialogDescription>
          {offer.hasReadme ? null : (
            <form.AppField name="readme">
              {(field) => (
                <field.CheckboxField
                  label="Add a README"
                  className="flex cursor-pointer items-center gap-2 text-xs"
                />
              )}
            </form.AppField>
          )}
          {offer.hasGitignore ? null : (
            <div className="grid grid-cols-2 gap-4">
              <form.AppField name="gitignore">
                {(field) => (
                  <field.SelectField
                    label="Git ignore"
                    items={GITIGNORE_ITEMS}
                  />
                )}
              </form.AppField>
            </div>
          )}
        </div>
      </div>
      <DialogFooter>
        <Button
          ref={cancelRef}
          type="button"
          variant="outline"
          onClick={dismissOffer}
        >
          Cancel
        </Button>
        <form.AppForm>
          <span
            className={cn(
              "inline-flex max-sm:flex-col",
              blockedReason && "cursor-not-allowed",
            )}
            title={wrapperTitle}
          >
            <form.SubmitButton
              focusableWhenDisabled={!!blockedReason}
              disabled={createHold.running}
              pending={createHold.running}
              aria-describedby={describedBy}
              className={ARIA_DISABLED_CLASS}
            >
              Create repository
            </form.SubmitButton>
            {blockedReason ? (
              <span id={reasonId} className="sr-only">
                {blockedReason}
              </span>
            ) : null}
          </span>
        </form.AppForm>
      </DialogFooter>
    </form>
  );
}
