import { CheckCircleIcon, LinkBreakIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { DIALOG_SCROLL_X_HIDDEN } from "@/components/dialog-scroll";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { LoadFailed } from "@/components/load-failed";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/components/ui/combobox";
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
import { Spinner } from "@/components/ui/spinner";
import { useRetryFocusRescue } from "@/features/conversations/ConversationListPanel";
import { clipTitleFromText } from "@/lib/clip-title";
import { refusesEscape } from "@/lib/combobox-escape";
import { presentError } from "@/lib/error-summary";
import { forgeBbAccount } from "@/lib/git/api";
import { jiraSetAccount, jiraSetAccountFromBitbucket } from "@/lib/jira/api";
import {
  useClearJiraLink,
  useJiraAccount,
  useJiraLink,
  useJiraProjectSearch,
  useSaveJiraLink,
} from "@/lib/jira/queries";
import type { JiraAccountInfo, JiraProject } from "@/lib/jira/types";
import { openExternalUrl } from "@/lib/open-external-url";
import { toastError } from "@/lib/toast";
import { isUnread } from "@/lib/unread-store";
import { useSeedOnOpen } from "@/lib/use-seed-on-open";
import { cn } from "@/lib/utils";

/** Where an Atlassian API token is created (same page the Bitbucket account
 *  section links to). */
const ATLASSIAN_TOKEN_URL =
  "https://id.atlassian.com/manage-profile/security/api-tokens";

/** Strip a pasted `https://` (or `http://`) prefix and any trailing slash so the
 *  user can paste a full URL and still get a bare site host. */
function normalizeSiteHost(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "");
}

/**
 * Link (or re-link) this repository to a Jira project. Two steps in one dialog:
 * **Connect** (validate a site + credential, reusing a stored account or an
 * offered Bitbucket credential) then **Project** (pick the project key). Config
 * only — draft + dirty, Save persists the `{siteHost, projectKey, projectName}`
 * link to app-data; Discard/Esc confirms nothing. Editing an existing link
 * prefills both steps and offers a destructive Unlink (which clears the link,
 * not the keyring credential). It offers nothing to edit until the stored link is
 * known, so a save never replaces one the user wasn't shown.
 */
export function RepoJiraDialog({
  repoPath,
  open,
  onOpenChange,
}: {
  repoPath: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const linkRead = useJiraLink(repoPath);
  const existingLink = linkRead.data ?? null;
  const linkKnown = linkRead.data !== undefined;
  const unread = isUnread(linkRead);
  const { hostRef, retryRef } = useRetryFocusRescue(unread);
  const save = useSaveJiraLink(repoPath);
  const clear = useClearJiraLink(repoPath);
  const bbAccount = useQuery({
    queryKey: ["bb-account"] as const,
    queryFn: () => forgeBbAccount(),
    enabled: open,
    // A keychain read: react-query's default "online" mode would park it offline.
    networkMode: "always",
  });

  // ── Connect step ──────────────────────────────────────────────────────────
  const [siteInput, setSiteInput] = useState("");
  const siteHost = normalizeSiteHost(siteInput);
  const [email, setEmail] = useState("");
  const [token, setToken] = useState("");
  // The account resolved this session (via Validate / Use-BB-credentials).
  const [account, setAccount] = useState<JiraAccountInfo | null>(null);
  const [validating, setValidating] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  // When the user explicitly asks to use different credentials, show the form
  // even if a stored account exists.
  const [showCredentialForm, setShowCredentialForm] = useState(false);

  // A stored credential for this site (no network) lets us skip straight to a
  // "Connected as <email>" summary.
  const stored = useJiraAccount(siteHost);
  const hasStored = !!stored.data;

  // ── Project step ──────────────────────────────────────────────────────────
  const [projectQuery, setProjectQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [project, setProject] = useState<JiraProject | null>(null);
  const projectInputId = useId();
  // Whether the connection is good enough to search projects: either a fresh
  // validation this session, or a stored credential for the typed site.
  const connected = account !== null || (hasStored && siteHost.length > 0);
  const projectSearch = useJiraProjectSearch(
    connected ? siteHost : "",
    debouncedQuery,
  );

  // Seed the draft from an existing link when the dialog opens, or once the link is
  // read, so a reopen reflects persisted state, not stale in-flight edits.
  useSeedOnOpen(open && linkKnown, () => {
    if (existingLink) {
      setSiteInput(existingLink.siteHost);
      setProject({
        id: "",
        key: existingLink.projectKey,
        name: existingLink.projectName,
        avatarUrl: "",
      });
      setProjectQuery(existingLink.projectName);
    } else {
      setSiteInput("");
      setProject(null);
      setProjectQuery("");
    }
    setEmail("");
    setToken("");
    setAccount(null);
    setConnectError(null);
    setDebouncedQuery("");
    setShowCredentialForm(false);
  });

  // Debounced locally, not via useDebouncedValue: the dialog stays mounted across
  // open/close, so the reset above must clear this SYNCHRONOUSLY — the search is
  // gated on the site alone, and a lagging value refires the old query on reopen.
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(projectQuery.trim()), 250);
    return () => clearTimeout(t);
  }, [projectQuery]);

  async function validate() {
    setConnectError(null);
    setValidating(true);
    try {
      // jira_set_account validates the (site, email, token) triple against the
      // site BEFORE persisting anything; a bad site shape / 401 / 403 throws with
      // a human message the catch surfaces inline.
      const info = await jiraSetAccount(siteHost, email.trim(), token.trim());
      setAccount(info);
      // Re-check the stored-account query so the summary reflects the new save.
      stored.refetch();
    } catch (e) {
      setConnectError(presentError(e).summary);
    } finally {
      setValidating(false);
    }
  }

  // One-click reuse: the backend reads the stored Bitbucket Atlassian pair (the
  // token never crosses IPC), probes this site's /myself, and persists on
  // success. On ANY failure — no BB account, 401 expired, or 403 "no Jira
  // access" — surface the command's message and fall back to the manual fields
  // with the BB email prefilled so the user can paste a Jira-scoped token.
  async function validateFromBitbucket() {
    setConnectError(null);
    setValidating(true);
    try {
      const info = await jiraSetAccountFromBitbucket(siteHost);
      setAccount(info);
      stored.refetch();
    } catch (e) {
      setConnectError(presentError(e).summary);
      setEmail(bbAccount.data?.email ?? "");
      setToken("");
      setShowCredentialForm(true);
    } finally {
      setValidating(false);
    }
  }

  function useDifferentCredentials() {
    setAccount(null);
    setEmail("");
    setToken("");
    setConnectError(null);
    // Force the connect form even though a credential is stored: clearing the
    // site's stored-account view is not needed — we just render the form path.
    setShowCredentialForm(true);
  }

  const summaryAccount = account
    ? { displayName: account.displayName, avatarUrl: account.avatarUrl }
    : hasStored && !showCredentialForm
      ? { displayName: stored.data?.email ?? siteHost, avatarUrl: "" }
      : null;

  const canValidate =
    siteHost.length > 0 && email.trim().length > 0 && token.trim().length > 0;
  const validateReason =
    siteHost.length === 0
      ? "Enter your Jira site host"
      : email.trim().length === 0
        ? "Enter your Atlassian account email"
        : token.trim().length === 0
          ? "Paste an Atlassian API token"
          : null;

  const canSave = connected && !!project && project.key.length > 0;
  const saveReason = !connected
    ? "Connect to your Jira site first"
    : !project
      ? "Pick a project to link"
      : null;

  const dirty =
    !existingLink ||
    existingLink.siteHost !== siteHost ||
    existingLink.projectKey !== project?.key;

  async function doSave() {
    if (!project) return;
    try {
      await save.mutateAsync({
        siteHost,
        projectKey: project.key,
        projectName: project.name || project.key,
      });
    } catch (e) {
      toastError(e);
      return;
    }
    toast.success(`Linked ${project.key}`);
    onOpenChange(false);
  }

  async function doUnlink() {
    try {
      await clear.mutateAsync(undefined);
    } catch (e) {
      toastError(e);
      return;
    }
    toast.success("Jira project unlinked");
    onOpenChange(false);
  }

  const showCredentialFields =
    !summaryAccount && (!hasStored || showCredentialForm);
  const canOfferBb =
    showCredentialFields && !!bbAccount.data && siteHost.length > 0;

  // The same elements as the form's below, so the open dialog and its focus host stay
  // when the link arrives. The footer's buttons are keyed: by position, a focused Cancel
  // would turn into Unlink.
  if (!linkKnown)
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="flex max-h-[85vh] flex-col sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="pr-8">Jira project</DialogTitle>
            <DialogDescription>
              Browse a Jira Cloud project's issues alongside this repository.
              The link is stored on this device — it changes nothing on your
              Jira site.
            </DialogDescription>
          </DialogHeader>
          <div
            ref={hostRef}
            tabIndex={-1}
            className="min-h-0 flex-1 outline-none"
          >
            {unread ? (
              <LoadFailed
                message="Couldn't load this repository's Jira link."
                onRetry={() => void linkRead.refetch()}
                retryRef={retryRef}
              />
            ) : (
              <Skeleton className="h-40 w-full" />
            )}
          </div>
          <DialogFooter className="items-center">
            <Button
              key="cancel"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <DisabledReasonButton
              key="save"
              disabled
              reason={
                unread
                  ? "Couldn't load this repository's Jira link"
                  : "Loading…"
              }
            >
              Save
            </DisabledReasonButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] flex-col sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="pr-8">
            {existingLink ? "Jira project" : "Link Jira project"}
          </DialogTitle>
          <DialogDescription>
            Browse a Jira Cloud project's issues alongside this repository. The
            link is stored on this device — it changes nothing on your Jira
            site.
          </DialogDescription>
        </DialogHeader>

        <div
          ref={hostRef}
          tabIndex={-1}
          className={cn(
            DIALOG_SCROLL_X_HIDDEN,
            "min-h-0 flex-1 space-y-4 outline-none",
          )}
        >
          {/* ── Connect ─────────────────────────────────────────────────── */}
          <div className="space-y-2">
            <Label htmlFor="jira-site">Jira site</Label>
            <Input
              id="jira-site"
              value={siteInput}
              onChange={(e) => setSiteInput(e.target.value)}
              placeholder="yourteam.atlassian.net"
              autoComplete="off"
              spellCheck={false}
            />
          </div>

          {summaryAccount ? (
            <div className="flex items-center gap-2 border px-3 py-2 text-xs">
              {account ? (
                <Avatar size="sm" className="shrink-0">
                  {summaryAccount.avatarUrl && (
                    <AvatarImage
                      src={summaryAccount.avatarUrl}
                      alt={summaryAccount.displayName}
                    />
                  )}
                  <AvatarFallback>
                    {(summaryAccount.displayName || "?")
                      .charAt(0)
                      .toUpperCase()}
                  </AvatarFallback>
                </Avatar>
              ) : (
                <CheckCircleIcon className="size-4 shrink-0 text-success" />
              )}
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">
                  Connected as {summaryAccount.displayName}
                </p>
              </div>
              <Button
                variant="ghost"
                size="xs"
                onClick={useDifferentCredentials}
              >
                Use different credentials
              </Button>
            </div>
          ) : (
            showCredentialFields && (
              <div className="space-y-3 border p-3">
                {canOfferBb && (
                  <div className="space-y-1.5 border-b pb-3">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={validating || siteHost.length === 0}
                      onClick={validateFromBitbucket}
                    >
                      {validating && <Spinner data-icon="inline-start" />}
                      Use your Bitbucket credentials
                    </Button>
                    <p className="text-[11px] text-muted-foreground">
                      Reuses the Atlassian token you connected to Bitbucket (
                      {bbAccount.data?.email}) to check access to {siteHost}. It
                      may not carry Jira scopes — if it fails, enter a Jira
                      token below.
                    </p>
                  </div>
                )}
                <div className="space-y-2">
                  <Label htmlFor="jira-email">Atlassian account email</Label>
                  <Input
                    id="jira-email"
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@example.com"
                    autoComplete="off"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="jira-token">API token</Label>
                  <Input
                    id="jira-token"
                    type="password"
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                    placeholder="Paste your Atlassian API token"
                    autoComplete="off"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <DisabledReasonButton
                    size="sm"
                    disabled={!canValidate || validating}
                    // No `reason`: the same text renders as visible warning copy
                    // beside the button, so announcing it would double up.
                    title={validateReason ?? undefined}
                    onClick={validate}
                  >
                    {validating && <Spinner data-icon="inline-start" />}
                    Validate &amp; save
                  </DisabledReasonButton>
                  {validateReason && (
                    <span className="text-xs text-warning">
                      {validateReason}
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-muted-foreground">
                  A successful validation stores this credential in your OS
                  keychain for {siteHost || "this site"}. Create a token at{" "}
                  <button
                    type="button"
                    className="cursor-pointer underline underline-offset-2"
                    onClick={() => openExternalUrl(ATLASSIAN_TOKEN_URL)}
                  >
                    id.atlassian.com
                  </button>
                  .
                </p>
                {connectError && (
                  <p className="text-xs text-destructive">{connectError}</p>
                )}
              </div>
            )
          )}

          {/* ── Project ─────────────────────────────────────────────────── */}
          <div className="space-y-2">
            <Label htmlFor={projectInputId}>Project</Label>
            <Combobox
              items={projectSearch.data ?? []}
              itemToStringLabel={(p: JiraProject) => `${p.key} · ${p.name}`}
              value={project}
              onValueChange={(p: JiraProject | null, details) => {
                if (!refusesEscape(details)) setProject(p);
              }}
              inputValue={projectQuery}
              onInputValueChange={(v, details) => {
                if (!refusesEscape(details)) setProjectQuery(v);
              }}
              openOnInputClick
            >
              <ComboboxInput
                id={projectInputId}
                className="w-full"
                placeholder={
                  connected
                    ? "Search projects by key or name"
                    : "Connect to your Jira site first"
                }
                disabled={!connected}
              />
              <ComboboxContent>
                <ComboboxEmpty>
                  {projectSearch.isFetching
                    ? "Searching…"
                    : projectSearch.isError
                      ? "Couldn't search projects — your Jira connection may have expired. Reconnect and try again."
                      : "No matching projects."}
                </ComboboxEmpty>
                <ComboboxList>
                  {(item: JiraProject) => (
                    <ComboboxItem key={item.id || item.key} value={item}>
                      <span className="font-mono text-muted-foreground">
                        {item.key}
                      </span>
                      <span
                        className="truncate"
                        onMouseEnter={clipTitleFromText}
                      >
                        {item.name}
                      </span>
                    </ComboboxItem>
                  )}
                </ComboboxList>
              </ComboboxContent>
            </Combobox>
            {project && (
              <p className="text-[11px] text-muted-foreground">
                Linking{" "}
                <span className="font-mono text-foreground">{project.key}</span>
                {project.name ? ` — ${project.name}` : ""}.
              </p>
            )}
          </div>
        </div>

        <DialogFooter className="items-center">
          {existingLink && (
            <Button
              key="unlink"
              variant="outline"
              size="sm"
              className="mr-auto text-destructive"
              disabled={clear.isPending}
              onClick={() => void doUnlink()}
              title="Remove this repository's Jira link (keeps your saved credential)"
            >
              <LinkBreakIcon data-icon="inline-start" />
              Unlink project
            </Button>
          )}
          <Button
            key="cancel"
            variant="outline"
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <DisabledReasonButton
            key="save"
            disabled={!canSave || !dirty || save.isPending}
            reason={
              saveReason ??
              (save.isPending
                ? "Saving…"
                : dirty
                  ? undefined
                  : "No changes to save")
            }
            onClick={() => void doSave()}
          >
            Save
          </DisabledReasonButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
