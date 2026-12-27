import {
  ArrowsClockwiseIcon,
  BookBookmarkIcon,
  GitForkIcon,
  InfoIcon,
  LockSimpleIcon,
} from "@phosphor-icons/react";
import { useSelector } from "@tanstack/react-store";
import { useVirtualizer } from "@tanstack/react-virtual";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { ignoreHeldEnter } from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { PathText } from "@/components/path-text";
import { Badge } from "@/components/ui/badge";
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
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { groupByOwnerNamespace } from "@/features/explore/explore-utils";
import {
  isStrayOutsidePress,
  useEarlyPress,
} from "@/features/launch/early-press";
import { useLinkedCloneOpener } from "@/features/launch/useLinkedCloneOpener";
import { useCloseSettled } from "@/features/repository/publish-confirm";
import {
  openFinishedRepo,
  reserveRepoOpenOrder,
  useOpenRecordedRepo,
} from "@/features/repository/useOpenRepoByPath";
import { clipTitleFromText } from "@/lib/clip-title";
import { presentError } from "@/lib/error-summary";
import { useAppForm } from "@/lib/form";
import {
  cloneRepo,
  forgeClone,
  type LinkRequest,
  validateRepo,
} from "@/lib/git/api";
import { useForgeRepos } from "@/lib/git/queries";
import type { ForgeProvider, ForgeRepo } from "@/lib/git/types";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import { repoStateLabel } from "@/lib/repo-labels";
import { useSettings } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { isAppError } from "@/lib/tauri/invoke";
import { toastError } from "@/lib/toast";
import {
  ARIA_DISABLED_CLASS,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { useDraftCreateHold } from "@/lib/use-draft-create-hold";
import { useFilterScroll } from "@/lib/use-filter-scroll";
import { useLatestRef } from "@/lib/use-latest-ref";
import { useRetained } from "@/lib/use-retained";
import { useSeedOnOpen } from "@/lib/use-seed-on-open";
import { cn } from "@/lib/utils";
import { nameFromUrl, parentDir } from "./clone-utils";

/** GitHub, GitLab, and Bitbucket list your repos to pick from; URL clones
 *  anything by link. */
type CloneTab = "github" | "gitlab" | "bitbucket" | "url";

/** A flat, virtualizer-friendly view of the owner-grouped repos. */
type Row =
  { kind: "header"; owner: string } | { kind: "repo"; repo: ForgeRepo };

const DEFAULTS = { url: "", destination: "", recurseSubmodules: false };

const REPO_LISTBOX_ID = "clone-repo-listbox";
/** Stable DOM id per repo row, so the filter's aria-activedescendant can point
 *  at the keyboard-highlighted option for screen readers. */
const repoOptionId = (fullName: string) =>
  `clone-repo-${fullName.replace(/[^\w-]/g, "_")}`;

/** What an opening from outside the app fills in; nothing clones until the user
 *  presses Clone. */
export type ClonePrefill = {
  source: string;
  /** Null for the dialog's own default folder. */
  parentDir: string | null;
  /** The link that filled it in; absent for a terminal's command. */
  link?: LinkRequest;
};

/** The link a press on Clone follows: the one that filled the dialog in, while the address
 *  it filled in is still what would be cloned. Any other text can name another repository. */
function linkToFollow(
  prefill: ClonePrefill | null,
  tab: CloneTab,
  url: string,
): LinkRequest | null {
  const isAsFilledIn = tab === "url" && url.trim() === prefill?.source;
  return isAsFilledIn ? (prefill?.link ?? null) : null;
}

/** Folders that build tools read for every project beside them: Node, and Gradle before 7,
 *  which looks for its settings in `master`. */
const READ_BY_NEIGHBOURS = ["node_modules", "master"];
/** Whether `name` is such a folder, as Cargo's `.cargo` is too: a clone there could run its
 *  own code in those projects. Windows drops the dots at the end of a folder's name. */
const isReadByNeighbours = (name: string) =>
  name.startsWith(".") ||
  READ_BY_NEIGHBOURS.includes(name.toLowerCase().replace(/[.]+$/, ""));

/** What the clone leads to. The names a link sends are a stranger's text and could go on as
 *  this sentence, so they stand under it instead. */
function linkNote(
  { pr, branch, filepath }: LinkRequest,
  isFollowed: boolean,
): string {
  const steps =
    pr !== null
      ? [`opens pull request #${pr}`]
      : [
          ...(branch === null
            ? []
            : ["asks before it switches to this branch"]),
          ...(filepath === null ? [] : ["looks for this file"]),
        ];
  if (steps.length === 0) return "A link filled this in.";
  return isFollowed
    ? `A link filled this in. After the clone, GitDesktop ${steps.join(", then ")}.`
    : "You changed what the link filled in, so GitDesktop only clones.";
}

/** Only the two parts with an id describe the dialog and are read out as they change. They
 *  are the app's own words but for the repository's name, which can hold no space; the
 *  branch and the file could pass there for more of them. */
function LinkNote({
  id,
  folderId,
  link,
  isFollowed,
}: {
  id: string;
  folderId: string;
  link: LinkRequest;
  isFollowed: boolean;
}) {
  const { pr, name, branch, filepath } = link;
  const hasNames =
    isFollowed && pr === null && (branch !== null || filepath !== null);
  return (
    <div className="bg-info/10 px-2.5 py-2 text-xs leading-snug">
      <div
        id={id}
        role="status"
        className="flex items-start gap-2 text-foreground"
      >
        {/* mt-px centres it on the first line; the text may wrap. */}
        <InfoIcon aria-hidden className="mt-px size-3.5 shrink-0 text-info" />
        <span className="min-w-0 flex-1 wrap-break-word">
          {linkNote(link, isFollowed)}
        </span>
      </div>
      {hasNames ? (
        <dl
          // A bare list takes no name.
          role="group"
          aria-label="From the link"
          className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 pl-5.5"
        >
          {branch === null ? null : (
            <>
              <dt className="text-muted-foreground">Branch</dt>
              <dd className="flex font-mono">
                <span className="truncate" onMouseEnter={clipTitleFromText}>
                  {branch}
                </span>
              </dd>
            </>
          )}
          {filepath === null ? null : (
            <>
              <dt className="text-muted-foreground">File</dt>
              <dd className="flex font-mono">
                <PathText path={filepath} />
              </dd>
            </>
          )}
        </dl>
      ) : null}
      {/* Mounted empty, so a screen reader hears the text come. */}
      <div id={folderId} role="status">
        {isFollowed && isReadByNeighbours(name) ? (
          <p
            className="mt-1 line-clamp-3 pl-5.5 wrap-anywhere"
            onMouseEnter={clipTitleFromText}
          >
            Some tools use a folder named like {name} for every project beside
            it, so choose where this one goes.
          </p>
        ) : null}
      </div>
    </div>
  );
}

export function CloneRepoDialog({
  open,
  onOpenChange,
  prefill,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** For this opening only; null for one made by hand. */
  prefill: ClonePrefill | null;
}) {
  const openRecorded = useOpenRecordedRepo();
  const openLinked = useLinkedCloneOpener();
  const settings = useSettings();
  const popupRef = useRef<HTMLDivElement>(null);
  const openRef = useLatestRef(open);
  const { onOpenChangeComplete, waitClosed } = useCloseSettled(open);
  const descriptionId = useId();
  const noteId = useId();
  const noteFolderId = useId();
  const isEarly = useEarlyPress(open && prefill?.link !== undefined);
  /** What the last press on Clone follows, for the opening it was made in: the fields can
   *  still be edited while it runs. */
  const [pressed, setPressed] = useState<{
    prefill: ClonePrefill;
    link: LinkRequest | null;
  } | null>(null);

  // Tab, selection, and filter are UI state; the URL and local path are form
  // fields so submission and its spinner come from the form.
  const [pickedTab, setTab] = useState<CloneTab>("github");
  // The tab is decided at the open edge during render, not in the seed: for one
  // frame the seed would leave the provider arm mounted, taking focus and
  // reading that account's repositories, under a prefilled opening.
  const openingTab: CloneTab = prefill ? "url" : "github";
  const [wasOpen, setWasOpen] = useState(false);
  const opening = open && !wasOpen;
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setTab(openingTab);
  }
  const tab = opening ? openingTab : pickedTab;
  const [selected, setSelected] = useState<ForgeRepo | null>(null);
  const [filter, setFilter] = useState("");

  // The active provider tab (github/gitlab/bitbucket) drives which account's
  // repos load; the URL tab loads nothing.
  const provider: ForgeProvider =
    tab === "gitlab" ? "gitlab" : tab === "bitbucket" ? "bitbucket" : "github";
  const repos = useForgeRepos(provider, open && tab !== "url");

  const form = useAppForm({
    defaultValues: DEFAULTS,
    onSubmit: async ({ value }) => {
      const dest = value.destination.trim();
      const cloneUrl =
        tab === "url" ? value.url.trim() : (selected?.cloneUrl ?? "");
      if (!cloneUrl || !dest) return;
      const place = reserveRepoOpenOrder();
      const link = linkToFollow(prefill, tab, value.url);
      if (prefill?.link) setPressed({ prefill, link });
      const run = createHold.begin();
      const ownDialog = () =>
        openRef.current && createHold.holds(run.gen) ? popupRef.current : null;
      try {
        // GitHub + URL clone via plain git (gh's credential helper covers private
        // GitHub repos); GitLab routes through glab so its token authenticates a
        // private repo that git's credential store doesn't know about. Bitbucket
        // clones over plain git too — a private Bitbucket repo relies on the
        // user's git credential setup (e.g. Git Credential Manager); GitDesktop
        // does not inject the Atlassian API token into git.
        const clonedPath =
          tab === "url"
            ? await cloneRepo(
                cloneUrl,
                dest,
                undefined,
                value.recurseSubmodules,
                // What the link goes on to is read from `origin`.
                link !== null,
              )
            : await forgeClone(
                provider,
                cloneUrl,
                dest,
                selected?.name,
                value.recurseSubmodules,
              );
        const info = await validateRepo(clonedPath);
        await openFinishedRepo(
          link === null
            ? openRecorded
            : openLinked(link, place, ownDialog, waitClosed),
          info,
          { verb: "Cloned", place, ownDialog },
        );
        // Closes even when a newer request superseded the switch: the clone
        // landed either way. Only its own dialog, though: one opened since keeps
        // its text, and one just asked for hasn't been seeded yet.
        if (openRef.current && createHold.holds(run.gen)) onOpenChange(false);
      } catch (e) {
        toastError(e);
        setPressed((p) => (p?.prefill === prefill ? null : p));
      } finally {
        run.end();
      }
    },
  });
  /** Which opening the form serves and whether its own clone runs: a close
   *  during a clone and a reopen put another one behind the same form. */
  const createHold = useDraftCreateHold(form);

  // Default the destination near the user's other repos.
  const defaultPath = useEffectEvent(() => {
    const recent = settings.data?.recentRepos?.[0]?.path;
    return recent ? parentDir(recent) : "";
  });
  const seedOnOpen = useEffectEvent(() => {
    const link = prefill?.link;
    createHold.nextDraft();
    setSelected(null);
    setFilter("");
    form.reset(
      {
        url: prefill?.source ?? "",
        destination:
          link !== undefined && isReadByNeighbours(link.name)
            ? ""
            : (prefill?.parentDir ?? defaultPath()),
        recurseSubmodules: false,
      },
      { keepDefaultValues: true },
    );
  });
  useSeedOnOpen(open, seedOnOpen);

  const values = useSelector(form.store, (s) => s.values);
  const cloning = createHold.running;

  const q = filter.trim().toLowerCase();
  // Group by owner and flatten to rows for the virtualizer, sharing Explore's
  // ordering so the two surfaces list the same repos in the same order. Each group
  // keeps the API's order.
  const rows = useMemo<Row[]>(() => {
    const data = repos.data;
    if (!data) return [];
    const matched = data.repos.filter(
      (r) =>
        !q ||
        r.name.toLowerCase().includes(q) ||
        r.fullName.toLowerCase().includes(q),
    );
    return groupByOwnerNamespace(
      matched,
      (r) => r.owner,
      data.ownedNamespaces,
    ).flatMap(([owner, list]): Row[] => [
      { kind: "header", owner },
      ...list.map((repo) => ({ kind: "repo" as const, repo })),
    ]);
  }, [repos.data, q]);

  // Just the repo rows in display order, for arrow-key navigation.
  const repoRows = useMemo(
    () => rows.flatMap((r) => (r.kind === "repo" ? [r.repo] : [])),
    [rows],
  );

  // Drop a selection that the filter (or a provider switch) has hidden, so the
  // Clone target always matches what's on screen.
  useEffect(() => {
    if (selected && !repoRows.some((r) => r.fullName === selected.fullName)) {
      setSelected(null);
    }
  }, [repoRows, selected]);

  const onFilterKeyDown = listKeyboardNav({
    items: repoRows,
    activeIndex: repoRows.findIndex((r) => r.fullName === selected?.fullName),
    onActivate: (r) => setSelected(r),
  });

  async function pickDestination() {
    const path = await openDialog({ directory: true, title: "Local path" });
    if (path) form.setFieldValue("destination", path);
  }

  const finalName =
    tab === "url" ? nameFromUrl(values.url) : (selected?.name ?? "");
  // Kept while the dialog fades out, when `prefill` is null already.
  const filledIn = useRetained(prefill, open);
  const followed =
    pressed !== null && pressed.prefill === filledIn
      ? pressed.link
      : linkToFollow(filledIn, tab, values.url);
  const link = filledIn?.link;
  const canClone =
    values.destination.trim().length > 0 &&
    (tab === "url" ? values.url.trim().length > 0 : selected !== null);
  const cloneDisabledReason = (() => {
    switch (true) {
      // Reasoned, so the button keeps the focus its press left on it.
      case cloning:
        return "Cloning the repository…";
      case canClone:
        return undefined;
      case !values.destination.trim():
        return "Choose a local path to clone into";
      case tab === "url":
        return "Enter a repository URL to clone";
      default:
        return "Select a repository to clone";
    }
  })();
  const { blockedReason, reasonId, wrapperTitle, describedBy } =
    useDisabledReason({
      disabled: !canClone || cloning,
      reason: cloneDisabledReason,
    });

  return (
    <Dialog
      open={open}
      onOpenChange={(o, details) => {
        if (prefill?.link && isStrayOutsidePress(details, isEarly))
          details.cancel();
        else onOpenChange(o);
      }}
      onOpenChangeComplete={onOpenChangeComplete}
    >
      {/* A prefilled opening can arrive while the user still types in the
          terminal, so its focus rests on the popup, where a stray key neither
          edits the address nor starts the clone. */}
      <DialogContent
        ref={popupRef}
        className="sm:max-w-lg"
        initialFocus={prefill ? () => popupRef.current : undefined}
        // Never passed as undefined, which would drop the dialog's own description.
        {...(link === undefined
          ? null
          : {
              "aria-describedby": `${descriptionId} ${noteId} ${noteFolderId}`,
            })}
      >
        <form
          className="space-y-4"
          onKeyDown={ignoreHeldEnter}
          onSubmit={(e) => {
            e.preventDefault();
            // Fading out after a dismissal, the form still takes presses.
            if (!open) return;
            // Form-core doesn't refuse a submit while one runs.
            if (createHold.isRunning() || isEarly()) return;
            form.handleSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle>Clone a repository</DialogTitle>
            <DialogDescription
              id={link === undefined ? undefined : descriptionId}
            >
              Pick one of your GitHub, GitLab, or Bitbucket repositories, or
              paste a URL. Clones over HTTPS or SSH using your system git
              credentials.
            </DialogDescription>
          </DialogHeader>
          {link === undefined ? null : (
            <LinkNote
              id={noteId}
              folderId={noteFolderId}
              link={link}
              isFollowed={followed !== null}
            />
          )}

          <Tabs value={tab} onValueChange={(v) => setTab(v as CloneTab)}>
            <TabsList className="w-full">
              <TabsTrigger value="github" className="flex-1">
                GitHub
              </TabsTrigger>
              <TabsTrigger value="gitlab" className="flex-1">
                GitLab
              </TabsTrigger>
              <TabsTrigger value="bitbucket" className="flex-1">
                Bitbucket
              </TabsTrigger>
              <TabsTrigger value="url" className="flex-1">
                URL
              </TabsTrigger>
            </TabsList>
          </Tabs>

          {tab !== "url" ? (
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <Input
                  autoFocus
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  onKeyDown={onFilterKeyDown}
                  placeholder="Filter your repositories"
                  aria-label="Filter your repositories"
                  role="combobox"
                  aria-expanded={repos.isSuccess}
                  aria-controls={REPO_LISTBOX_ID}
                  aria-autocomplete="list"
                  aria-activedescendant={
                    selected ? repoOptionId(selected.fullName) : undefined
                  }
                  disabled={!repos.isSuccess}
                  className="h-8 flex-1"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label="Refresh"
                  disabled={repos.isFetching}
                  onClick={() => repos.refetch()}
                >
                  {repos.isFetching ? <Spinner /> : <ArrowsClockwiseIcon />}
                </Button>
              </div>
              <div className="h-72 rounded-none border">
                <RepoBrowser
                  // One RepoBrowser serves every provider tab, so remount it per
                  // provider or the surviving virtualizer carries its scroll
                  // offset onto another account's repositories.
                  key={provider}
                  provider={provider}
                  repos={repos}
                  rows={rows}
                  filter={q}
                  selected={selected}
                  onSelect={setSelected}
                  onUseUrl={() => setTab("url")}
                />
              </div>
            </div>
          ) : (
            <form.AppField name="url">
              {(field) => (
                <field.TextField
                  label="Repository URL or owner/name"
                  placeholder="https://github.com/user/repo.git"
                  hint="Type owner/name to clone a GitHub repository without its full address."
                />
              )}
            </form.AppField>
          )}

          <div className="space-y-1.5">
            <div className="flex items-end gap-2">
              <div className="flex-1">
                <form.AppField name="destination">
                  {(field) => (
                    <field.TextField
                      label="Local path"
                      placeholder="Choose a folder to clone into…"
                    />
                  )}
                </form.AppField>
              </div>
              <Button type="button" variant="outline" onClick={pickDestination}>
                Choose…
              </Button>
            </div>
            {values.destination.trim() && finalName && (
              // gap-1, not a trailing label space — flex line boxes trim those.
              <p className="flex min-w-0 gap-1 text-[11px] text-muted-foreground">
                <span className="shrink-0">Clones into</span>
                <PathText
                  path={`${values.destination.trim().replace(/[\\/]$/, "")}${
                    values.destination.includes("/") ? "/" : "\\"
                  }${finalName}`}
                  className="font-mono"
                />
              </p>
            )}
          </div>

          <div className="space-y-1">
            <form.AppField name="recurseSubmodules">
              {(field) => (
                <field.CheckboxField
                  label="Clone submodules"
                  className="flex cursor-pointer items-center gap-2 text-xs"
                />
              )}
            </form.AppField>
            <p className="text-[11px] text-muted-foreground">
              Initializes every submodule, including nested ones, after cloning.
            </p>
          </div>

          <DialogFooter>
            <DisabledReasonButton
              type="button"
              variant="outline"
              wrapperClassName="max-sm:flex-col"
              onClick={() => onOpenChange(false)}
              disabled={cloning}
              reason={cloneDisabledReason}
            >
              Cancel
            </DisabledReasonButton>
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
                  disabled={!canClone || cloning}
                  pending={cloning}
                  aria-describedby={describedBy}
                  className={ARIA_DISABLED_CLASS}
                >
                  Clone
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

function RepoBrowser({
  provider,
  repos,
  rows,
  filter,
  selected,
  onSelect,
  onUseUrl,
}: {
  provider: ForgeProvider;
  repos: ReturnType<typeof useForgeRepos>;
  rows: Row[];
  /** The text `rows` is narrowed by. */
  filter: string;
  selected: ForgeRepo | null;
  onSelect: (repo: ForgeRepo) => void;
  onUseUrl: () => void;
}) {
  const openSettings = useUiStore((s) => s.openSettings);
  const parentRef = useRef<HTMLDivElement>(null);
  // The virtualizer keys its measurement projection on `getItemKey`'s IDENTITY,
  // so this is re-minted per row sequence rather than per render — `rows` is
  // memo-stable, making it the sequence's only input.
  const getItemKey = useCallback(
    (index: number) => {
      const row = rows[index];
      if (!row) return index;
      return row.kind === "header"
        ? `h:${row.owner}`
        : `r:${row.repo.fullName}`;
    },
    [rows],
  );
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: (i) => (rows[i].kind === "header" ? 26 : 30),
    // Key by row identity, not index: the filter permutes headers and repos
    // through the same indexes, and an index key hands a 26px header the height
    // measured for the 30px repo row that sat there before.
    getItemKey,
    overscan: 12,
  });

  const selectedKey = selected?.fullName;
  /** False when no drawn row is the selected one. */
  function showSelectedRow() {
    const idx = selectedKey
      ? rows.findIndex(
          (r) => r.kind === "repo" && r.repo.fullName === selectedKey,
        )
      : -1;
    if (idx < 0) return false;
    virtualizer.scrollToIndex(idx, { align: "auto" });
    return true;
  }

  // Keep the keyboard-selected repo scrolled into view. Not keyed on `rows`: a refetch
  // would pull a user who scrolled away back to the selection.
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when the selection changes
  useEffect(() => {
    showSelectedRow();
  }, [selectedKey]);
  useFilterScroll(filter, () => {
    if (!showSelectedRow()) virtualizer.scrollToOffset(0);
  });

  if (repos.isPending) {
    return (
      <div className="space-y-2 p-2">
        {["a", "b", "c", "d", "e"].map((k) => (
          <Skeleton key={k} className="h-7 w-full" />
        ))}
      </div>
    );
  }

  if (repos.isError) {
    const kind = isAppError(repos.error) ? repos.error.kind : "";
    const cliMissing = kind === "ghNotFound" || kind === "glabNotFound";
    // Bitbucket has no CLI — an unconfigured account means "add a token in
    // Settings → Accounts" rather than "install a CLI". A general Bitbucket API
    // failure (kind "bitbucket") falls through to the generic error rendering.
    const bbUnconfigured = kind === "bitbucketNotConfigured";
    const cli = provider === "gitlab" ? "GitLab CLI (glab)" : "GitHub CLI (gh)";
    const authCmd = provider === "gitlab" ? "glab auth login" : "gh auth login";
    if (bbUnconfigured) {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
          <p className="text-xs font-medium">Connect your Bitbucket account</p>
          <p className="max-w-xs text-xs text-muted-foreground">
            Add an Atlassian API token in Settings → Accounts to browse your
            Bitbucket repositories, or clone from a URL instead.
          </p>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => openSettings("accounts")}
            >
              Open Settings → Accounts
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={onUseUrl}>
              Clone from a URL
            </Button>
          </div>
        </div>
      );
    }
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <p className="text-xs font-medium">
          {cliMissing ? `${cli} not found` : "Couldn't load your repositories"}
        </p>
        <p className="max-w-xs text-xs text-muted-foreground">
          {cliMissing
            ? `Install the ${cli} and run ${authCmd} to browse your repositories, or clone from a URL instead.`
            : presentError(repos.error).summary}
        </p>
        <Button type="button" variant="outline" size="sm" onClick={onUseUrl}>
          Clone from a URL
        </Button>
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <p className="flex h-full items-center justify-center p-6 text-center text-xs text-muted-foreground">
        No repositories match.
      </p>
    );
  }

  return (
    <div
      ref={parentRef}
      className="h-full overflow-auto"
      role="listbox"
      id={REPO_LISTBOX_ID}
      aria-label="Your repositories"
    >
      <div
        className="relative w-full"
        style={{ height: virtualizer.getTotalSize() }}
      >
        {virtualizer.getVirtualItems().map((v) => {
          const row = rows[v.index];
          return (
            <div
              key={v.key}
              data-index={v.index}
              ref={virtualizer.measureElement}
              // Presentation wrapper so the virtualizer's positioning div doesn't
              // sit between the listbox and its options in the a11y tree.
              role="presentation"
              className="absolute top-0 left-0 w-full"
              style={{ transform: `translateY(${v.start}px)` }}
            >
              {row.kind === "header" ? (
                <p className="bg-muted/50 px-3 pt-2 pb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                  {row.owner}
                </p>
              ) : (
                <RepoRow
                  repo={row.repo}
                  active={selected?.fullName === row.repo.fullName}
                  onSelect={onSelect}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function RepoRow({
  repo,
  active,
  onSelect,
}: {
  repo: ForgeRepo;
  active: boolean;
  onSelect: (repo: ForgeRepo) => void;
}) {
  const Icon = repo.private
    ? LockSimpleIcon
    : repo.fork
      ? GitForkIcon
      : BookBookmarkIcon;
  // The glyph takes no `title`: the row already hovers its description / full
  // name.
  const stateLabel = repoStateLabel(repo.private, repo.fork);
  return (
    <button
      type="button"
      id={repoOptionId(repo.fullName)}
      role="option"
      aria-selected={active}
      onClick={() => onSelect(repo)}
      title={repo.description ?? repo.fullName}
      className={cn(
        "flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs",
        active ? "bg-accent text-accent-foreground" : "hover:bg-muted/60",
      )}
    >
      {stateLabel ? (
        <span
          role="img"
          aria-label={stateLabel}
          className="flex shrink-0 items-center text-muted-foreground"
        >
          <Icon className="size-3.5" aria-hidden />
        </span>
      ) : (
        <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      )}
      <span className="min-w-0 flex-1 truncate">{repo.name}</span>
      {repo.archived && (
        <Badge variant="secondary" className="shrink-0 text-[10px]">
          Archived
        </Badge>
      )}
    </button>
  );
}
