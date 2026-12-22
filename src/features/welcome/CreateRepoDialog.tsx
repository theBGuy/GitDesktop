import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useEffectEvent, useRef } from "react";
import { toast } from "sonner";
import { ignoreHeldEnter } from "@/components/confirm-swap-focus";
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
  openFinishedRepo,
  repoOpenOrderWatermark,
  useOpenRecordedRepo,
} from "@/features/repository/useOpenRepoByPath";
import { required, useAppForm } from "@/lib/form";
import { createRepo, validateRepo } from "@/lib/git/api";
import { useGlobalDefaultBranch } from "@/lib/git/queries";
import { toastError } from "@/lib/toast";
import {
  ARIA_DISABLED_CLASS,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { useDraftCreateHold } from "@/lib/use-draft-create-hold";
import { useLatestRef } from "@/lib/use-latest-ref";
import { useSeedOnOpen } from "@/lib/use-seed-on-open";
import { cn } from "@/lib/utils";

const NONE = "__none__";
const GITIGNORE_TEMPLATES = ["Node", "Python", "Rust", "Go"];
const LICENSES = ["MIT", "Unlicense"];

function selectItems(values: string[]): Record<string, string> {
  return { [NONE]: "None", ...Object.fromEntries(values.map((v) => [v, v])) };
}

const DEFAULTS = {
  name: "",
  description: "",
  parentDir: "",
  initReadme: true,
  gitignore: NONE,
  license: NONE,
};

export function CreateRepoDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const openRecorded = useOpenRecordedRepo();
  const globalDefaultBranch = useGlobalDefaultBranch();
  const popupRef = useRef<HTMLDivElement>(null);
  const openRef = useLatestRef(open);

  // The branch `git init` uses, from global git config; "main" when unset.
  const defaultBranch = (globalDefaultBranch.data ?? "").trim() || "main";

  const form = useAppForm({
    defaultValues: DEFAULTS,
    onSubmit: async ({ value }) => {
      const noNewerOpen = repoOpenOrderWatermark();
      const run = createHold.begin();
      try {
        const root = await createRepo({
          name: value.name.trim(),
          description: value.description.trim(),
          parentDir: value.parentDir.trim(),
          initReadme: value.initReadme,
          gitignore: value.gitignore === NONE ? null : value.gitignore,
          license: value.license === NONE ? null : value.license,
          defaultBranch,
        });
        const info = await validateRepo(root);
        const opened = await openFinishedRepo(openRecorded, info, {
          verb: "Created",
          noNewerOpen,
          ownDialog: () =>
            openRef.current && createHold.holds(run.gen)
              ? popupRef.current
              : null,
        });
        // Closes even when a newer request superseded the switch: the repository
        // exists either way. Only its own dialog, though: one opened since keeps
        // its text.
        if (openRef.current && createHold.holds(run.gen)) onOpenChange(false);
        if (opened) toast.success(`Created ${info.name}`);
      } catch (e) {
        toastError(e);
      } finally {
        run.end();
      }
    },
  });
  /** Which opening the form serves and whether its own create runs: a close
   *  during a create and a reopen put another one behind the same form. */
  const createHold = useDraftCreateHold(form);

  const seedOnOpen = useEffectEvent(() => {
    createHold.nextDraft();
    form.reset(DEFAULTS);
  });
  useSeedOnOpen(open, seedOnOpen);

  // Held with a reason while it runs, so the button keeps the focus its press
  // left on it.
  const { blockedReason, reasonId, wrapperTitle, describedBy } =
    useDisabledReason({
      disabled: createHold.running,
      reason: "Creating the repository…",
    });

  async function pickParentDir() {
    const path = await openDialog({
      directory: true,
      title: "Create repository in folder",
    });
    if (path) form.setFieldValue("parentDir", path);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent ref={popupRef}>
        <form
          className="space-y-4"
          onKeyDown={ignoreHeldEnter}
          onSubmit={(e) => {
            e.preventDefault();
            // Form-core doesn't refuse a submit while one runs.
            if (createHold.isRunning()) return;
            form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle>Create a new repository</DialogTitle>
            <DialogDescription>
              Initializes a git repository on the "{defaultBranch}" branch
              (change in Settings).
            </DialogDescription>
          </DialogHeader>
          <form.AppField
            name="name"
            validators={{ onChange: ({ value }) => required(value) }}
          >
            {(field) => (
              <field.TextField label="Name" placeholder="repository name" />
            )}
          </form.AppField>
          <form.AppField name="description">
            {(field) => <field.TextField label="Description" />}
          </form.AppField>
          <form.AppField
            name="parentDir"
            validators={{ onChange: ({ value }) => required(value) }}
          >
            {(field) => (
              <div className="flex items-end gap-2">
                <div className="flex-1">
                  <field.TextField
                    label="Local path"
                    placeholder="Type, paste, or choose a folder…"
                  />
                </div>
                <Button type="button" variant="outline" onClick={pickParentDir}>
                  Choose…
                </Button>
              </div>
            )}
          </form.AppField>
          <form.AppField name="initReadme">
            {(field) => (
              <field.CheckboxField
                label="Initialize this repository with a README"
                className="flex cursor-pointer items-center gap-2 text-xs"
              />
            )}
          </form.AppField>
          <div className="grid grid-cols-2 gap-4">
            <form.AppField name="gitignore">
              {(field) => (
                <field.SelectField
                  label="Git ignore"
                  items={selectItems(GITIGNORE_TEMPLATES)}
                />
              )}
            </form.AppField>
            <form.AppField name="license">
              {(field) => (
                <field.SelectField
                  label="License"
                  items={selectItems(LICENSES)}
                />
              )}
            </form.AppField>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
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
      </DialogContent>
    </Dialog>
  );
}
