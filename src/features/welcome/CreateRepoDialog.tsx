import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSelector } from "@tanstack/react-store";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import {
  ignoreHeldEnter,
  landFocus,
  revealFocusLanding,
} from "@/components/confirm-swap-focus";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useRetryFocusRescue } from "@/features/conversations/ConversationListPanel";
import {
  openFinishedRepo,
  reserveRepoOpenOrder,
  useOpenRecordedRepo,
} from "@/features/repository/useOpenRepoByPath";
import { isIdentityUnknown, presentError } from "@/lib/error-summary";
import { required, useAppForm, withForm } from "@/lib/form";
import {
  type CommitIdentity,
  type CreatedRepo,
  type CreateRepoOptions,
  checkNewRepository,
  createRepo,
  gitCommitIdentity,
  validateRepo,
} from "@/lib/git/api";
import {
  commitIdentityOptions,
  useGlobalDefaultBranch,
  useGlobalIdentity,
  useSetGlobalIdentity,
} from "@/lib/git/queries";
import { GITIGNORE_TEMPLATES, LICENSES } from "@/lib/git/repo-templates";
import { toastComposedError, toastError } from "@/lib/toast";
import { useDebouncedValue } from "@/lib/use-debounced-value";
import {
  ARIA_DISABLED_CLASS,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { useDraftCreateHold } from "@/lib/use-draft-create-hold";
import { useLatestRef } from "@/lib/use-latest-ref";
import { useSeedOnOpen } from "@/lib/use-seed-on-open";
import { cn } from "@/lib/utils";

const NONE = "__none__";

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
  authorName: "",
  authorEmail: "",
};
type Draft = typeof DEFAULTS;

/** Whether the draft makes a first commit, the only step that needs an author. */
const plansFirstCommit = (draft: Draft) =>
  draft.initReadme || draft.gitignore !== NONE || draft.license !== NONE;

/** The folder the repository will be in, or "" until both of its parts are there. */
function folderToCome(draft: Draft): string {
  const parent = draft.parentDir.trim();
  const name = draft.name.trim();
  return parent && name ? `${parent}/${name}` : "";
}

/** The question about one folder. It leaves the cache once nothing asks it: the
 *  config can change outside the app, so no later draft may start from its answer. */
const folderIdentityOptions = (folder: string) => ({
  ...commitIdentityOptions(folder),
  gcTime: 0,
});

/** How the name and email are asked for: globally, or for one `folder` alone. */
type AuthorAsk =
  { perFolder: false; folder: null } | { perFolder: true; folder: string };

/** What an answer asks for, null when Git has a name or when none typed here could help.
 *  `folder` is the one it is about. */
function askOf(
  answer: CommitIdentity | undefined | null,
  folder: string,
): AuthorAsk | null {
  if (answer?.kind !== "unknown") return null;
  return answer.perFolder
    ? { perFolder: true, folder }
    : { perFolder: false, folder: null };
}

/** Whether `ask` holds for `draft`: one about a folder only while it names that one. */
const counts = (ask: AuthorAsk, draft: Draft) =>
  !ask.perFolder || ask.folder === folderToCome(draft);

const NAME_REFUSED =
  "Git can't use this name: it has only punctuation that Git leaves out.";

/** The name and email Git lacks. Mounted only while they are asked for. */
const AuthorFields = withForm({
  defaultValues: DEFAULTS,
  props: { perFolder: false, nameId: "", nameRefused: false },
  render: function AuthorFieldsRender({
    form,
    perFolder,
    nameId,
    nameRefused,
  }) {
    const textId = useId();
    const refusalId = useId();
    const { data: saved } = useGlobalIdentity();

    // What the user typed stays, however late the saved values arrive.
    useEffect(() => {
      if (!saved) return;
      const quietly = { dontUpdateMeta: true };
      if (!form.getFieldMeta("authorName")?.isDirty)
        form.setFieldValue("authorName", saved.name, quietly);
      if (!form.getFieldMeta("authorEmail")?.isDirty)
        form.setFieldValue("authorEmail", saved.email, quietly);
    }, [saved, form]);

    return (
      <div
        role="group"
        aria-labelledby={textId}
        className="space-y-3 border-t pt-4"
      >
        <p id={textId} className="text-xs text-muted-foreground">
          {perFolder
            ? "Git puts a name and email on every commit. Your Git settings pick them by folder and have none for this one, so they are saved in this repository only."
            : "Git puts a name and email on every commit, and this computer is missing one or both. They are saved in your global Git settings."}
        </p>
        <div className="grid grid-cols-2 gap-4">
          <form.AppField name="authorName">
            {(field) => (
              // Laid out here because TextField draws no error.
              <div className="space-y-2">
                <Label htmlFor={nameId}>Your name</Label>
                <Input
                  id={nameId}
                  placeholder="Your name"
                  autoComplete="off"
                  aria-invalid={nameRefused || undefined}
                  aria-describedby={nameRefused ? refusalId : undefined}
                  value={field.state.value}
                  onChange={(e) => field.handleChange(e.target.value)}
                  onBlur={field.handleBlur}
                />
                {nameRefused ? (
                  <p id={refusalId} className="text-[11px] text-destructive">
                    {NAME_REFUSED}
                  </p>
                ) : null}
              </div>
            )}
          </form.AppField>
          <form.AppField name="authorEmail">
            {(field) => (
              <field.TextField
                label="Your email"
                placeholder="you@example.com"
              />
            )}
          </form.AppField>
        </div>
      </div>
    );
  },
});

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
  const queryClient = useQueryClient();
  const { mutateAsync: saveGlobalIdentity } = useSetGlobalIdentity();
  const authorNameId = useId();
  const landOnAuthorName = useRef(false);

  // The branch `git init` uses, from global git config; "main" when unset.
  const defaultBranch = (globalDefaultBranch.data ?? "").trim() || "main";

  const form = useAppForm({
    defaultValues: DEFAULTS,
    onSubmit: async ({ value }) => {
      const place = reserveRepoOpenOrder();
      const run = createHold.begin();
      const asked = authorAsked;
      // The save below turns Git's answer to "known" mid-run, which must not take
      // the fields away, nor the focus in them.
      if (asked) setPinned(asked);
      const author = {
        name: value.authorName.trim(),
        email: value.authorEmail.trim(),
      };
      const folder = folderToCome(value);
      try {
        // The fields on screen can still answer for the folder typed before this one,
        // which may have a name of its own that the typed one must not replace.
        let writesAuthor = asked?.perFolder === true;
        if (asked?.perFolder && asked.folder !== folder) {
          const ask = askOf(await askAboutFolder(folder), folder);
          writesAuthor = ask !== null;
          if (ask && createHold.holds(run.gen))
            setPinned({ perFolder: true, folder });
        }
        const savesGlobally = asked !== null && !asked.perFolder;
        const options: CreateRepoOptions = {
          name: value.name.trim(),
          description: value.description.trim(),
          parentDir: value.parentDir.trim(),
          initReadme: value.initReadme,
          gitignore: value.gitignore === NONE ? null : value.gitignore,
          license: value.license === NONE ? null : value.license,
          defaultBranch,
          identity: writesAuthor ? author : null,
        };
        // Asked ahead of everything else, since this refusal belongs on the field, and
        // without the folder: git would fail on a repository name it can't use as a
        // path, ahead of the create's own words for it.
        if (savesGlobally || writesAuthor) {
          const usable = await gitCommitIdentity(null, author);
          if (usable.kind === "unknown") {
            const ask: AuthorAsk = savesGlobally
              ? { perFolder: false, folder: null }
              : { perFolder: true, folder };
            if (!refuseOnField(author.name, ask, run.gen))
              toast.error("Git can't use your name", {
                description: `"${author.name}" has only punctuation that Git leaves out. Nothing was created.`,
                duration: 8000,
              });
            return;
          }
        }
        // The look is ahead of the save, so a create the look refuses leaves no name in
        // the user's config; the save is ahead of the create, so one that fails leaves
        // nothing made.
        if (savesGlobally) {
          await checkNewRepository({ ...options, identity: author });
          await saveGlobalIdentity(author);
        }
        const created = await createRepo(options);
        await openCreated(created, value, place, run.gen);
      } catch (e) {
        const asksNow =
          !asked &&
          isIdentityUnknown(e) &&
          (await askForAuthor(folder, run.gen));
        if (!asksNow) toastError(e);
      } finally {
        run.end();
      }
    },
  });
  /** Which opening the form serves and whether its own create runs: a close
   *  during a create and a reopen put another one behind the same form. */
  const createHold = useDraftCreateHold(form);
  const ownsDialog = (gen: number) => openRef.current && createHold.holds(gen);

  /** Opens the repository a run made. It exists whatever fails here, so the run's
   *  dialog always closes: a second press would only find the folder taken. */
  async function openCreated(
    { root, setupError }: CreatedRepo,
    made: Draft,
    place: ReturnType<typeof reserveRepoOpenOrder>,
    gen: number,
  ) {
    const name = made.name.trim();
    try {
      const info = await validateRepo(root);
      const opened = await openFinishedRepo(openRecorded, info, {
        verb: "Created",
        place,
        ownDialog: () => (ownsDialog(gen) ? popupRef.current : null),
      });
      // Closes even when a newer request superseded the switch. Only its own
      // dialog, though: one opened since keeps its text.
      if (ownsDialog(gen)) onOpenChange(false);
      if (setupError)
        toastComposedError({
          title: plansFirstCommit(made)
            ? `Created ${name}, but its first commit didn't finish`
            : `Created ${name}, but its description wasn't saved`,
          errors: [setupError],
          description: presentError(setupError).summary,
        });
      else if (opened) toast.success(`Created ${info.name}`);
    } catch (e) {
      if (ownsDialog(gen)) onOpenChange(false);
      toastComposedError({
        title: `Created ${name}, but it couldn't be opened`,
        errors: setupError ? [e, setupError] : [e],
        description: presentError(e).summary,
      });
    }
  }

  /** One fresh answer about `folder`, null when the question failed. */
  const askAboutFolder = (folder: string) =>
    queryClient.fetchQuery(folderIdentityOptions(folder)).catch(() => null);

  /** After Git refused for want of an author nobody was asked for: asks about that
   *  folder again and shows the fields. False when they can't be shown, so the caller
   *  says why nothing was made. */
  async function askForAuthor(folder: string, gen: number): Promise<boolean> {
    if (!ownsDialog(gen)) return false;
    const ask = askOf(await askAboutFolder(folder), folder);
    const now = form.state.values;
    if (
      ask === null ||
      !ownsDialog(gen) ||
      !plansFirstCommit(now) ||
      !counts(ask, now)
    )
      return false;
    landOnAuthorName.current = true;
    setPinned(ask);
    return true;
  }

  /** Puts Git's refusal of `name` on its field. False when the field can't show it, so
   *  the caller says it: the dialog closed, or the draft moved on since the press. */
  function refuseOnField(name: string, ask: AuthorAsk, gen: number): boolean {
    if (!ownsDialog(gen)) return false;
    const now = form.state.values;
    const shows =
      plansFirstCommit(now) &&
      counts(ask, now) &&
      now.authorName.trim() === name;
    landOnAuthorName.current = shows;
    setRefusedName(name);
    return shows;
  }

  const general = useQuery({ ...commitIdentityOptions(null), enabled: open });
  // How this draft's last press found the fields, or how a refusal asked for them:
  // they stay that way for the rest of the draft, or while it names that folder.
  const [pinned, setPinned] = useState<AuthorAsk | null>(null);
  // The name Git refused. Its error stands while the field holds that name, whatever
  // folder the draft names: the answer is about the name and email alone, and git takes
  // any email.
  const [refusedName, setRefusedName] = useState<string | null>(null);
  // An answer from before this opening may be out of date, and fields shown to
  // somebody who has a name since are worse than a wait for the new read.
  const [opening, setOpening] = useState({ open: false, leftOver: 0 });
  if (opening.open !== open) {
    setOpening({
      open,
      leftOver: open ? general.dataUpdatedAt : opening.leftOver,
    });
    if (open) {
      setPinned(null);
      setRefusedName(null);
    }
  }
  const everywhere =
    general.dataUpdatedAt > opening.leftOver ? general.data : undefined;
  // Only a config that names authors per folder can answer differently for one.
  const byFolder = everywhere?.kind === "unknown" && everywhere.perFolder;

  const draft = useSelector(form.store, (s) => s.values);
  const folder = folderToCome(draft);
  const settledFolder = useDebouncedValue(folder, 300);
  const askedFolder = byFolder && folder ? settledFolder : "";
  const inFolder = useQuery({
    ...folderIdentityOptions(askedFolder),
    enabled: open && askedFolder !== "",
  });
  // The last folder's answer holds while the next one is asked, so the fields don't
  // blink as the user types. `placeholderData` would also bring back an answer from
  // before the path was emptied, or from an earlier draft.
  const [held, setHeld] = useState<{
    folder: string;
    answer: CommitIdentity | null;
  }>({ folder: "", answer: null });
  const isAsking =
    askedFolder !== "" && inFolder.data === undefined && !inFolder.isError;
  const answer = inFolder.data ?? null;
  if (!isAsking && (held.folder !== askedFolder || held.answer !== answer))
    setHeld({ folder: askedFolder, answer });

  /** Set while the fields show, and says where their values are saved. */
  const authorAsked = (() => {
    if (!plansFirstCommit(draft)) return null;
    if (pinned !== null && counts(pinned, draft)) return pinned;
    return byFolder
      ? askOf(held.answer, held.folder)
      : askOf(everywhere, folder);
  })();
  const lacksAuthor = (values: Draft) =>
    authorAsked !== null &&
    !(values.authorName.trim() && values.authorEmail.trim());
  const holdsRefusedName = (values: Draft) =>
    authorAsked !== null && values.authorName.trim() === refusedName;

  useLayoutEffect(() => {
    if (pinned === null || !landOnAuthorName.current) return;
    landOnAuthorName.current = false;
    const input = document.getElementById(authorNameId);
    landFocus(input);
    // The landing shows the field alone, and in a short window its error is below the
    // part of the form in view.
    if (refusedName !== null && input?.parentElement)
      revealFocusLanding(input.parentElement);
  }, [pinned, refusedName, authorNameId]);
  // An answer can take the fields away under the user (the folder's own name, a config
  // changed outside), so focus inside them goes to the dialog, never the page.
  const { hostRef, retryRef } = useRetryFocusRescue(authorAsked !== null);

  const seedOnOpen = useEffectEvent(() => {
    createHold.nextDraft();
    form.reset(DEFAULTS);
  });
  useSeedOnOpen(open, seedOnOpen);

  const authorMissing = lacksAuthor(draft);
  const nameRefused = holdsRefusedName(draft);
  // Held with a reason while it runs, so the button keeps the focus its press
  // left on it.
  const { blockedReason, reasonId, wrapperTitle, describedBy } =
    useDisabledReason({
      disabled: createHold.running || authorMissing || nameRefused,
      reason: (() => {
        switch (true) {
          case createHold.running:
            return "Creating the repository…";
          case authorMissing:
            return "Enter your name and email first.";
          default:
            return NAME_REFUSED;
        }
      })(),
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
      <DialogContent
        className="flex max-h-[85vh] flex-col"
        ref={(node) => {
          popupRef.current = node;
          hostRef(node);
        }}
      >
        <form
          className="flex min-h-0 min-w-0 flex-col gap-4"
          onKeyDown={ignoreHeldEnter}
          onSubmit={(e) => {
            e.preventDefault();
            // Form-core doesn't refuse a submit while one runs.
            const { values } = form.state;
            if (
              createHold.isRunning() ||
              lacksAuthor(values) ||
              holdsRefusedName(values)
            )
              return;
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
          {/* Fields scroll; the header and the buttons stay in view. */}
          <div className={cn(DIALOG_SCROLL, "min-h-0 flex-1 space-y-4")}>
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
                  <Button
                    type="button"
                    variant="outline"
                    onClick={pickParentDir}
                  >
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
            {authorAsked ? (
              <div ref={retryRef}>
                <AuthorFields
                  form={form}
                  perFolder={authorAsked.perFolder}
                  nameId={authorNameId}
                  nameRefused={nameRefused}
                />
              </div>
            ) : null}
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
                  disabled={createHold.running || authorMissing || nameRefused}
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
