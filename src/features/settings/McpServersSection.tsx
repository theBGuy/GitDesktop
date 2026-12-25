import {
  DownloadSimpleIcon,
  MagnifyingGlassIcon,
  PencilSimpleIcon,
  PlusIcon,
  XIcon,
} from "@phosphor-icons/react";
import { useSelector } from "@tanstack/react-store";
import { useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  ignoreHeldEnter,
  useConfirmSwapFocus,
} from "@/components/confirm-swap-focus";
import { StatusDetailChip } from "@/components/status-detail-chip";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { isHostAllowed, normalizeHost } from "@/lib/ai/allowed-hosts";
import { clipTitleFromText } from "@/lib/clip-title";
import { withForm } from "@/lib/form";
import { repoIdentity } from "@/lib/git/repo-identity";
import { hasChordModifier } from "@/lib/hotkeys/binding";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import { asMcpServerArray, type McpServer } from "@/lib/settings/api";
import {
  effectiveMcpState,
  foldServerScopeKeys,
  isServerInScope,
  MCP_SCOPE_GLOBAL,
  type McpRepoState,
  mcpHostGateReason,
  serverScope,
} from "@/lib/settings/mcp";
import { useRepoKeys } from "@/lib/settings/queries";
import { repoNameFromPath } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";
import { BrowseRegistryDialog } from "./mcp/BrowseRegistryDialog";
import { GitDesktopAsServer } from "./mcp/GitDesktopAsServer";
import { ImportMcpDialog } from "./mcp/ImportMcpDialog";
import { McpServerDialog } from "./mcp/McpServerDialog";
import { PerRepoStateControl } from "./mcp/PerRepoStateControl";
import type { McpSecretsHandle, McpStagedSecret } from "./mcp/secret-ops";
import { settingsFormOpts } from "./settings-form";

/** The row's small warning chip, restyled from the Badge base it rides. Its
 *  hover/open tint is warning-keyed: the secondary variant's own tint matches
 *  this bg-muted in dark themes, so it would never show. Light uses /10 to keep
 *  the warning text's contrast on the tint, dark /20 so the tint stays visible. */
const MCP_CHIP_CLASS =
  "h-auto shrink-0 rounded border-0 bg-muted px-1.5 py-0.5 text-[10px] text-warning hover:bg-warning/10 aria-expanded:bg-warning/10 dark:hover:bg-warning/20 dark:aria-expanded:bg-warning/20";

export const McpServersSection = withForm({
  ...settingsFormOpts,
  props: {
    /** The screen's Save buffer for typed secret values. Required, so a missed
     *  wiring fails at the first stage rather than silently dropping values. */
    secrets: undefined as unknown as McpSecretsHandle,
  },
  render: function McpServersSectionRender({ form, secrets }) {
    // The registry as an array whatever the stored container is: `loadSettings`
    // preserves a corrupt non-array rather than destroying it, so this section
    // renders empty and every edit below BUILDS FROM this guarded view — writing a
    // real array back is the repair, and it only ever happens on a deliberate edit.
    const list = useSelector(form.store, (s) =>
      asMcpServerArray(s.values.mcpServers),
    );
    // The draft AI allow list, shared with the AI provider screen. Rows already
    // in the registry keep a warn-only "host not allowed" badge and go on
    // working. On REGISTRATION the seams explain the block in place and the
    // write funnel (admitServers) enforces it, so a route that skips a seam
    // still can't append an unchecked http server.
    const allowedHosts = useSelector(
      form.store,
      (s) => s.values.aiAllowedHosts,
    );
    const [editing, setEditing] = useState<McpServer | "new" | null>(null);
    const [importOpen, setImportOpen] = useState(false);
    const [activeIndex, setActiveIndex] = useState(-1);
    const listRef = useRef<HTMLDivElement>(null);
    const addRef = useRef<HTMLButtonElement>(null);
    // A removed row hands focus to the next row itself (Enter there edits),
    // else the previous one, else Add server; never to another Remove.
    const swapFocus = useConfirmSwapFocus();
    // An edit's Save lands focus on the saved row itself, after its write: a
    // scope change remounts the row in another group, so the dialog's own
    // return (which resolves at close, before the write) would find a node that
    // is about to leave. `saveClosing` tells that return to stand down.
    const saveClosing = useRef(false);
    const savedRowFocus = useRef<string | null>(null);
    useLayoutEffect(() => {
      const id = savedRowFocus.current;
      if (id === null) return;
      savedRowFocus.current = null;
      const listEl = listRef.current;
      // Claims only unclaimed focus: anything the user focused during the
      // write (another row, a switch) keeps it. The roving stop is index-keyed
      // and the write may have regrouped rows under it, so it re-syncs to the
      // row holding focus.
      const active = document.activeElement;
      if (active !== null && active !== document.body) {
        const row = active.closest("[data-mcp-row]");
        if (listEl === null || row === null || !listEl.contains(row)) return;
        const rows = Array.from(listEl.querySelectorAll("[data-mcp-row]"));
        setActiveIndex(rows.indexOf(row));
        return;
      }
      // Its onFocus makes it the roving tab stop.
      listEl
        ?.querySelector<HTMLElement>(`[data-mcp-row="${CSS.escape(id)}"]`)
        ?.focus();
    });
    const repoPath = useUiStore((s) => s.repoPath);
    const repoName = useUiStore((s) => s.repoName);
    // Scope/override lookup keys for the open repo: [repoPath] while the identity
    // resolves, [repoPath, identity] once it does. Matches a server scoped/overridden
    // under EITHER the raw checkout path (legacy) or the worktree-stable identity,
    // so a scope set from a sibling worktree is recognized here.
    const repoKeys = useRepoKeys(repoPath);
    // The single key writes land under (the resolved identity, or the raw path
    // while it's still resolving / unresolvable). PerRepoStateControl does an
    // exact-key override lookup, so it must read under this same key.
    const repoScopeKey = repoKeys.length ? repoKeys[repoKeys.length - 1] : null;
    // The registry browser's open state lives in the store so the command
    // palette can deep-link to it (see openMcpBrowse).
    const browseOpen = useUiStore((s) => s.mcpBrowseOpen);
    const setBrowseOpen = useUiStore((s) => s.setMcpBrowseOpen);

    function setServers(next: McpServer[]) {
      form.setFieldValue("mcpServers", next);
    }

    /** The host gate at the WRITE funnel, applied the moment a server would land
     *  in the registry. Every seam already explains and blocks its own case, so
     *  this never fires today; it exists so a new registration route can't append
     *  an unchecked http server silently. Returns the servers that may be written,
     *  naming the host in a refusal toast for any it drops. */
    function admitServers(incoming: McpServer[]): McpServer[] {
      const admitted: McpServer[] = [];
      for (const s of incoming) {
        const reason = mcpHostGateReason(s, allowedHosts);
        if (reason) toast.error(`"${s.name}" wasn't registered — ${reason}`);
        else admitted.push(s);
      }
      return admitted;
    }

    function addServers(added: McpServer[], writes: McpStagedSecret[]) {
      const admitted = admitServers(added);
      if (admitted.length) setServers([...list, ...admitted]);
      // Stage exactly what landed in the draft: a refused server's values would
      // only sit in the buffer until a Save pruned them.
      for (const server of admitted) {
        const own = writes.filter((w) => w.serverId === server.id);
        if (own.length)
          secrets.stage(
            server.id,
            own.map(({ key, value }) => ({ key, value })),
            server.secretKeys,
          );
      }
      setImportOpen(false);
    }

    // Append one server (registry browser), without closing — the dialog stays
    // open for adding several. Functional update so back-to-back adds compose.
    function appendServer(server: McpServer) {
      if (admitServers([server]).length === 0) return;
      form.setFieldValue("mcpServers", (prev) => [
        ...asMcpServerArray(prev),
        server,
      ]);
    }

    async function saveServer(
      server: McpServer,
      secretWrites: { key: string; value: string }[],
    ) {
      // Refuse before the optimistic close, so a rejected draft stays on screen
      // for the user to fix rather than vanishing with its edits.
      if (admitServers([server]).length === 0) return;
      const wasEdit = editing !== null && editing !== "new";
      if (wasEdit) saveClosing.current = true;
      // Close optimistically FIRST: foldServerScopeKeys' cold repoIdentity IPC
      // call would otherwise visibly delay the dialog closing. It never rejects,
      // and the write below composes via the functional setter, so closing before
      // the await is safe.
      setEditing(null);
      // Fold the dialog's scope/override keys onto the repo IDENTITY before
      // storing: the dialog's "This repo" option carries the raw checkout path,
      // and folding here (rather than editing the dialog) is what makes a
      // repo-scoped server cross the repo's worktrees. A no-op for global servers
      // and for paths git can't resolve.
      const folded = await foldServerScopeKeys(server);
      // Re-read via the functional setter so this async write composes with any
      // interleaving edit instead of clobbering it.
      // Armed in the same tick as the write, so the commit that renders it
      // (in the row's new group, for a scope change) is the one that lands.
      if (wasEdit) savedRowFocus.current = folded.id;
      form.setFieldValue("mcpServers", (prev) => {
        const cur = asMcpServerArray(prev);
        return cur.some((s) => s.id === folded.id)
          ? cur.map((s) => (s.id === folded.id ? folded : s))
          : [...cur, folded];
      });
      // Staged in the same tick as the row lands, so a Save pressed during the
      // fold above commits neither half and the next Save commits both: that
      // Save skips its post-write reset when the form changed during the write,
      // so a fold landing during it stays on screen like one landing after it.
      // A Discard during that write reverts the row (a new one leaves the
      // list); a secret staged after the Discard keeps the Save bar up, and the
      // next Save writes it only if the reverted row still names its key, else
      // drops it.
      secrets.stage(folded.id, secretWrites, folded.secretKeys);
    }

    function removeServer(server: McpServer) {
      setServers(list.filter((s) => s.id !== server.id));
      // Its saved secrets are deleted by the Save that commits the removal; its
      // unsaved typed values just leave the buffer.
      secrets.pruneServer(server.id);
      toast.success(`Removed "${server.name}"`);
    }

    // The edit dialog unmounts outright, so this runs with the props of its last
    // render. Only a row that is the tab stop: Base UI sends a non-tabbable
    // target on to its first tabbable child, an arbitrary control in the row.
    function closeFocusTarget(
      target: McpServer | "new",
    ): HTMLElement | null | false {
      if (target === "new") return addRef.current;
      // A Save lands on the saved row after its write (savedRowFocus).
      if (saveClosing.current) {
        saveClosing.current = false;
        return false;
      }
      const listEl = listRef.current;
      const row = listEl?.querySelector<HTMLElement>(
        `[data-mcp-row="${CSS.escape(target.id)}"]`,
      );
      if (row?.tabIndex === 0) return row;
      const stop = listEl?.querySelector<HTMLElement>(
        '[data-mcp-row][tabindex="0"]',
      );
      return stop ?? null;
    }

    function toggleEnabled(server: McpServer, enabled: boolean) {
      setServers(list.map((s) => (s.id === server.id ? { ...s, enabled } : s)));
    }

    /** Add a URL's host to the draft allow list — the one-click fix behind the
     *  host note in each registration seam. Mutates the shared settings draft, committed
     *  by the screen's Save bar, exactly like the AI URL fields. Dedups via
     *  `isHostAllowed` (not a bare `includes`), so a host already covered by a
     *  built-in/local entry or a no-port entry isn't added redundantly. */
    function allowHost(url: string) {
      const host = normalizeHost(url);
      if (host && !isHostAllowed(url, allowedHosts))
        form.setFieldValue("aiAllowedHosts", [...allowedHosts, host]);
    }

    // Set (or clear, when null = "follow the global default") a global server's
    // per-repo state override for the open repo. Writes under the repo's
    // worktree-stable IDENTITY key (resolved from the checkout path `rp`), and
    // folds the server's legacy raw-path keys onto their identities in the same
    // write, so an override set from any checkout is honored from its siblings.
    async function setRepoOverride(
      server: McpServer,
      rp: string,
      state: McpRepoState | null,
    ) {
      const key = await repoIdentity(rp);
      const folded = await foldServerScopeKeys(server);
      const overrides = { ...(folded.repoOverrides ?? {}) };
      if (state) overrides[key] = state;
      else delete overrides[key];
      const next: McpServer = { ...folded, repoOverrides: overrides };
      if (Object.keys(overrides).length === 0) next.repoOverrides = undefined;
      // Re-read `list` via the functional setter so this async write composes with
      // any interleaving edit rather than clobbering it.
      form.setFieldValue("mcpServers", (prev) =>
        asMcpServerArray(prev).map((s) => (s.id === server.id ? next : s)),
      );
    }

    // Group by scope so global vs repo-specific servers read as distinct sets.
    const groups: {
      key: string;
      label: string;
      hint?: string;
      servers: McpServer[];
    }[] = [
      {
        key: "global",
        label: "Global — all repositories",
        // With a repo open, the per-row control sets this repo's override.
        hint: repoPath
          ? "Set how each behaves in this repo, or Default to follow the global setting."
          : undefined,
        servers: list.filter((s) => serverScope(s) === MCP_SCOPE_GLOBAL),
      },
      {
        key: "repo",
        label: `This repo — ${repoName ?? (repoPath ? repoNameFromPath(repoPath) : "")}`,
        // "This repo" = scoped to any of the open repo's keys (identity or a
        // legacy raw checkout path), so a server scoped from a sibling worktree
        // groups here too.
        servers: repoPath
          ? list.filter(
              (s) =>
                serverScope(s) !== MCP_SCOPE_GLOBAL &&
                isServerInScope(s, repoKeys),
            )
          : [],
      },
      {
        key: "other",
        label: "Other repositories",
        servers: list.filter((s) => {
          const sc = serverScope(s);
          return sc !== MCP_SCOPE_GLOBAL && !isServerInScope(s, repoKeys);
        }),
      },
    ].filter((g) => g.servers.length > 0);
    // Flattened in display order, so arrow-key nav follows what's on screen.
    const ordered = groups.flatMap((g) => g.servers);
    const indexById = new Map(ordered.map((s, i) => [s.id, i]));
    const showHeaders = groups.length > 1;
    // Removing/adding rows changes `ordered`'s length but not `activeIndex`, so
    // clamp the stale value (keeping -1 = "nothing active yet") to avoid leaving
    // no row focusable when the active row is removed.
    const safeActive =
      activeIndex >= ordered.length ? ordered.length - 1 : activeIndex;

    const onKeyDown = listKeyboardNav<McpServer>({
      items: ordered,
      activeIndex: safeActive,
      onActivate: (_s, to) => setActiveIndex(to),
      rowKey: (s) => s.id,
      rowAttr: "data-mcp-row",
    });

    return (
      <section data-confirm-section className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-medium">MCP servers</h2>
            <p className="text-xs text-muted-foreground">
              Register Model Context Protocol servers that agent sessions can
              opt into. In a live session on this computer, Claude, Codex,
              Copilot and opencode get{" "}
              <strong className="font-medium">only</strong> the servers you
              pick, and none from their own settings. Secrets are stored in your
              OS keychain.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setBrowseOpen(true)}
              title="Browse the MCP registry and GitHub for servers"
            >
              <MagnifyingGlassIcon data-icon="inline-start" /> Browse
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setImportOpen(true)}
              title="Import servers you've already configured (.mcp.json / global)"
            >
              <DownloadSimpleIcon data-icon="inline-start" /> Import
            </Button>
            <Button
              ref={addRef}
              data-confirm-fallback
              variant="outline"
              size="sm"
              onClick={() => setEditing("new")}
              onKeyDown={ignoreHeldEnter}
            >
              <PlusIcon data-icon="inline-start" /> Add server
            </Button>
          </div>
        </div>

        {list.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No MCP servers yet. Add one to make it available in the tools menu
            of an agent session.
          </p>
        ) : (
          // A roving-focus list (arrow keys move between rows); grouped by scope.
          <div ref={listRef} onKeyDown={onKeyDown} className="space-y-3">
            {groups.map((g) => (
              <div
                key={g.key}
                role="group"
                aria-label={g.label}
                className="space-y-2"
              >
                {showHeaders && (
                  <div className="space-y-0.5">
                    <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                      {g.label}
                    </p>
                    {g.hint && (
                      <p className="text-[11px] text-muted-foreground">
                        {g.hint}
                      </p>
                    )}
                  </div>
                )}
                {g.servers.map((server) => {
                  const i = indexById.get(server.id) ?? 0;
                  const isGlobal = serverScope(server) === MCP_SCOPE_GLOBAL;
                  // A server with no command/url (e.g. a GitHub stub added
                  // without a manifest) can't run — surface it and block enabling.
                  const incomplete =
                    server.transport === "stdio"
                      ? !server.command.trim()
                      : !server.url.trim();
                  // An http server whose URL host isn't on the AI allowlist: the
                  // CLI still connects (outside GitDesktop's AI host gate), so
                  // flag it non-blockingly. Empty URLs are covered by `needs
                  // setup`; stdio/allowlisted/local hosts show nothing.
                  const hostNotAllowed =
                    server.transport === "http" &&
                    !!server.url.trim() &&
                    !isHostAllowed(server.url, allowedHosts);
                  return (
                    <div
                      key={server.id}
                      data-mcp-row={server.id}
                      data-confirm-row
                      data-confirm-swap
                      aria-label={`${server.name}, ${server.transport}, ${effectiveMcpState(
                        server,
                        repoKeys,
                      )}. Press Enter to edit.`}
                      tabIndex={
                        i === safeActive || (safeActive === -1 && i === 0)
                          ? 0
                          : -1
                      }
                      onFocus={() => setActiveIndex(i)}
                      onKeyDown={(e) => {
                        if (hasChordModifier(e)) return;
                        // Only the row itself edits on Enter — not when a child
                        // control (the state picker / switch / buttons) is focused.
                        // An auto-repeated Enter is still held from elsewhere.
                        if (e.key === "Enter" && e.target === e.currentTarget) {
                          e.preventDefault();
                          if (!e.repeat) setEditing(server);
                        }
                      }}
                      className="flex items-center gap-2 rounded border px-3 py-2 outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      {/* Truncatable, not shrink-0: an unbounded name is the
                          row's width floor, and the badges beside it are the
                          part that must never be clipped. */}
                      <span
                        className="min-w-0 truncate font-mono text-xs font-medium"
                        onMouseEnter={clipTitleFromText}
                      >
                        {server.name}
                      </span>
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground uppercase">
                        {server.transport}
                      </span>
                      {incomplete && (
                        <StatusDetailChip
                          variant="secondary"
                          className={MCP_CHIP_CLASS}
                          label="needs setup"
                          detail={`Set the ${server.transport === "stdio" ? "command" : "URL"} before enabling — edit this server.`}
                        />
                      )}
                      {hostNotAllowed && (
                        <StatusDetailChip
                          variant="secondary"
                          className={MCP_CHIP_CLASS}
                          label="host not allowed"
                          detail="The CLI connects to this host outside GitDesktop's AI host allowlist. Allow the host in AI settings to clear this."
                        />
                      )}
                      {server.description && (
                        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                          {server.description}
                        </span>
                      )}
                      <div className="ml-auto flex shrink-0 items-center gap-1">
                        {isGlobal && repoPath && repoScopeKey ? (
                          <PerRepoStateControl
                            server={server}
                            // Read the override across ALL the repo's keys (raw path
                            // AND identity) so a legacy raw-path override still shows;
                            // the write resolves identity from repoPath itself.
                            repoKeys={repoKeys}
                            disabled={incomplete}
                            onChange={(state) =>
                              void setRepoOverride(server, repoPath, state)
                            }
                          />
                        ) : (
                          <Switch
                            size="sm"
                            checked={server.enabled}
                            disabled={incomplete}
                            onCheckedChange={(v) => toggleEnabled(server, v)}
                            aria-label={`${server.enabled ? "Disable" : "Enable"} ${server.name}`}
                          />
                        )}
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`Edit ${server.name}`}
                          onClick={() => setEditing(server)}
                        >
                          <PencilSimpleIcon />
                        </Button>
                        <Button
                          ref={swapFocus(server.id)}
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`Remove ${server.name}`}
                          onClick={() => removeServer(server)}
                        >
                          <XIcon />
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        )}

        <GitDesktopAsServer repoPath={repoPath} />

        {editing !== null && (
          <McpServerDialog
            key={editing === "new" ? "new" : editing.id}
            initial={editing === "new" ? null : editing}
            others={list.filter(
              (s) => editing === "new" || s.id !== editing.id,
            )}
            repoPath={repoPath}
            repoName={repoName}
            allowedHosts={allowedHosts}
            onAllowHost={allowHost}
            onSave={saveServer}
            onClose={() => setEditing(null)}
            finalFocus={() => closeFocusTarget(editing)}
          />
        )}

        {importOpen && (
          <ImportMcpDialog
            repoPath={repoPath}
            existing={list}
            allowedHosts={allowedHosts}
            onAllowHost={allowHost}
            onImport={addServers}
            onClose={() => setImportOpen(false)}
          />
        )}

        {browseOpen && (
          <BrowseRegistryDialog
            existing={list}
            allowedHosts={allowedHosts}
            onAllowHost={allowHost}
            onAdd={appendServer}
            onClose={() => setBrowseOpen(false)}
          />
        )}
      </section>
    );
  },
});
