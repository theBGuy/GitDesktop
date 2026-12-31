import { CheckCircleIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import {
  buildCustomImage,
  type ContainerStatus,
  type CustomImageStatus,
  customImageStatus,
  OPENCODE_IMAGE_OUTDATED_DETAIL,
  prepareContainerSandbox,
  scaffoldCustomDockerfile,
} from "@/lib/ai/sandbox";
import { useContainerStatus } from "@/lib/ai/sandbox-queries";
import {
  type AGENT_ISOLATIONS,
  IMAGE_AGENT_IDS,
  NODE_VERSIONS,
} from "@/lib/settings/api";
import { toastError } from "@/lib/toast";

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

type AgentId = (typeof IMAGE_AGENT_IDS)[number];
type NodeVersion = (typeof NODE_VERSIONS)[number];
type AgentIsolation = (typeof AGENT_ISOLATIONS)[number];

/** Trigger labels — without them Base UI shows the raw version, dropping the
 *  "(LTS)" note the popup carries. Record-typed against NODE_VERSIONS, which
 *  `loadSettings` also heals against, so an added version can't reach one
 *  without the other. */
const NODE_VERSION_ITEMS: Record<NodeVersion, string> = {
  "24": "24 (LTS)",
  "22": "22",
  "20": "20",
};
/** Container-capable agents installed into the managed image. Record-typed against
 *  IMAGE_AGENT_IDS, which the checkbox row renders from, so a new agent can't reach
 *  the settings type without a label here. */
const IMAGE_AGENT_LABELS: Record<AgentId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "opencode",
  copilot: "GitHub Copilot",
};

/**
 * Opt-in control for running agent sessions inside a Docker/Podman container
 * (kernel-enforced filesystem confinement) instead of the host. When enabled it
 * also configures the managed image — the Node base version and which agent CLIs
 * to install — and offers Build / Rebuild (Rebuild pulls a fresh base + CLIs to
 * pick up updates). The image is stamped with its config so a stale one is
 * flagged for rebuild.
 */
export function AgentSandboxField({
  value,
  onChange,
  nodeVersion,
  onNodeVersion,
  providers,
  onProviders,
  repoPath,
}: {
  value: AgentIsolation;
  onChange: (value: AgentIsolation) => void;
  nodeVersion: NodeVersion;
  onNodeVersion: (v: NodeVersion) => void;
  providers: AgentId[];
  onProviders: (v: AgentId[]) => void;
  /** The open repo, for the per-repo custom-image row (null = no repo open). */
  repoPath: string | null;
}) {
  const enabled = value === "container";
  const status = useContainerStatus({ nodeVersion, providers, enabled });
  const queryClient = useQueryClient();
  const [building, setBuilding] = useState(false);

  async function buildImage(force: boolean) {
    setBuilding(true);
    try {
      await prepareContainerSandbox(nodeVersion, providers, force);
      toast.success(force ? "Agent image rebuilt" : "Agent image built");
      // A repo's custom image is tagged by the base image's id, so a new base can
      // leave it behind.
      await Promise.all(
        ["agentContainerStatus", "agentCustomImage"].map((key) =>
          queryClient.invalidateQueries({ queryKey: [key] }),
        ),
      );
    } catch (e) {
      toastError(e);
    } finally {
      setBuilding(false);
    }
  }

  const toggleProvider = (id: AgentId, on: boolean) => {
    const next = on
      ? Array.from(new Set([...providers, id]))
      : providers.filter((p) => p !== id);
    if (next.length === 0) return; // keep at least one agent in the image
    onProviders(next);
  };

  return (
    <div className="space-y-1.5">
      <label className="flex cursor-pointer items-center gap-2 text-xs">
        <Checkbox
          checked={enabled}
          onCheckedChange={(c) =>
            onChange(c === true ? "container" : "worktree")
          }
        />
        Run agent sessions in an isolated container
      </label>
      <p className="text-xs text-muted-foreground">
        Turn this on to start sessions that edit in a Docker or Podman container
        of their own. The agent can then change only its container and its
        session's worktree, which is the strongest isolation. It runs one turn
        at a time there and doesn't ask. Research and Plan always run on this
        computer. Applies to sessions started afterward; needs Docker or Podman
        installed, and each agent added to the image below.
      </p>
      {enabled && (
        <div className="space-y-2 pt-1">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
            <label className="flex items-center gap-1.5">
              <span className="text-muted-foreground">Node version</span>
              <Select
                items={NODE_VERSION_ITEMS}
                value={nodeVersion}
                onValueChange={(v) => v && onNodeVersion(v as NodeVersion)}
              >
                <SelectTrigger
                  size="sm"
                  aria-label="Node version"
                  className="w-auto"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {NODE_VERSIONS.map((v) => (
                    <SelectItem key={v} value={v}>
                      {NODE_VERSION_ITEMS[v]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <div className="flex items-center gap-3">
              <span className="text-muted-foreground">Agents</span>
              {IMAGE_AGENT_IDS.map((id) => {
                const on = providers.includes(id);
                return (
                  <label
                    key={id}
                    className="flex cursor-pointer items-center gap-1.5"
                  >
                    <Checkbox
                      checked={on}
                      // Can't uncheck the last remaining agent.
                      disabled={on && providers.length === 1}
                      onCheckedChange={(c) => toggleProvider(id, c === true)}
                    />
                    {IMAGE_AGENT_LABELS[id]}
                  </label>
                );
              })}
            </div>
          </div>
          <StatusLine
            status={status.data}
            providers={providers}
            loading={status.isLoading}
            building={building}
            onBuild={buildImage}
          />
          {repoPath && (
            <CustomImageSection
              repoPath={repoPath}
              basePresent={!status.data?.ready || status.data.imagePresent}
            />
          )}
        </div>
      )}
    </div>
  );
}

function StatusLine({
  status,
  providers,
  loading,
  building,
  onBuild,
}: {
  status: ContainerStatus | undefined;
  /** The image agents selected in the Settings draft. */
  providers: AgentId[];
  loading: boolean;
  building: boolean;
  onBuild: (force: boolean) => void;
}) {
  const buildBtn = (label: string, force: boolean) => (
    <Button
      type="button"
      size="xs"
      variant="outline"
      disabled={building}
      onClick={() => onBuild(force)}
      className="ml-2"
    >
      {building ? (
        <>
          <Spinner className="size-3" />
          {force ? "Rebuilding…" : "Building…"}
        </>
      ) : (
        label
      )}
    </Button>
  );

  if (loading) {
    return <Row tone="muted">Checking for Docker / Podman…</Row>;
  }
  // A failed probe proves nothing about the runtime, and the composer still
  // starts a container session then, so this arm claims neither.
  if (!status) {
    return <Row tone="warn">Couldn't check for Docker or Podman.</Row>;
  }
  // Must agree with the composer, which blocks Start on this answer.
  if (!status.runtime) {
    return (
      <Row tone="warn">
        No Docker or Podman found, so sessions can't start in a container.
        Install Docker or Podman, or turn this off to run sessions on this
        computer, where only Codex's OS sandbox confines an agent's commands.
      </Row>
    );
  }
  if (!status.ready) {
    return (
      <Row tone="warn">
        {cap(status.runtime)} is installed but its engine isn't running. Start
        it, then reopen Settings.
      </Row>
    );
  }
  if (!status.imagePresent) {
    return (
      <Row tone="muted">
        {cap(status.runtime)} ready — build the agent image once.
        {buildBtn("Build image", false)}
      </Row>
    );
  }
  // Replaces the generic row while opencode is among the DRAFT's image agents: one
  // rebuild fixes both, and the generic claim is false when the selection didn't change.
  if (status.opencodeOutdated && providers.includes("opencode")) {
    return (
      <Row tone="warn">
        {OPENCODE_IMAGE_OUTDATED_DETAIL}
        {buildBtn("Rebuild", true)}
      </Row>
    );
  }
  if (!status.imageMatches) {
    return (
      <Row tone="warn">
        The built image doesn't match this Node version / agent selection —
        rebuild to apply.
        {buildBtn("Rebuild", true)}
      </Row>
    );
  }
  return (
    <Row tone="ok">
      {cap(status.runtime)} ready, image built — new sessions that edit run in a
      container.
      {buildBtn("Rebuild to update", true)}
    </Row>
  );
}

type Tone = "ok" | "warn" | "muted";

/** Tone → semantic token. Success uses the app's green (matching the provider
 *  "Connected" line); warnings stay full-contrast; informational lines are muted. */
const TONE_CLASS: Record<Tone, string> = {
  ok: "text-success",
  warn: "text-foreground",
  muted: "text-muted-foreground",
};

/** A status line: icon + text (never color alone). */
function Row({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  const Icon = tone === "ok" ? CheckCircleIcon : WarningCircleIcon;
  return (
    <p className={`flex items-center gap-1.5 text-[11px] ${TONE_CLASS[tone]}`}>
      {tone !== "muted" && (
        <Icon weight="fill" className="size-3.5 shrink-0" aria-hidden />
      )}
      <span>{children}</span>
    </p>
  );
}

/** A compact `size="xs"` action button matching the base-image line's build buttons. */
function ActionButton({
  label,
  busyLabel,
  loading,
  disabled,
  reason,
  onClick,
}: {
  label: string;
  busyLabel?: string;
  loading?: boolean;
  disabled?: boolean;
  /** Why it is disabled. With one it keeps its focus. */
  reason?: string | null;
  onClick: () => void;
}) {
  return (
    <DisabledReasonButton
      type="button"
      size="xs"
      variant="outline"
      wrapperClassName="ml-2"
      disabled={disabled}
      reason={reason}
      onClick={onClick}
    >
      {loading ? (
        <>
          <Spinner className="size-3" />
          {busyLabel ?? "Working…"}
        </>
      ) : (
        label
      )}
    </DisabledReasonButton>
  );
}

/**
 * A per-repo custom-image status line, shown below the base-image line when the active repo
 * ships a `.gitdesktop/agent.Dockerfile`. Mirrors the `Row` idiom (icon + text, never color
 * alone). The build runs the Dockerfile's arbitrary commands, so it is gated behind a review
 * dialog — the confirm-to-build guard against an untrusted repo.
 */
function CustomImageSection({
  repoPath,
  basePresent,
}: {
  repoPath: string;
  /** False only once a ready engine says that the managed base image is missing: the custom
   *  image is `FROM` it, so a build can't run. Without a ready engine nothing is known, and
   *  the build's own error names the cause. */
  basePresent: boolean;
}) {
  const queryClient = useQueryClient();
  const queryKey = ["agentCustomImage", repoPath];
  const read = queryOptions({
    queryKey,
    queryFn: () => customImageStatus(repoPath),
    staleTime: 30_000,
    // A local file + container-runtime probe: react-query's default "online" mode
    // would park it offline.
    networkMode: "always",
  });
  const status = useQuery(read);
  // "check" reads the status again after a failed build. It asks the container
  // engine several times, which can take minutes, so it holds the build alone.
  const [busy, setBusy] = useState<"scaffold" | "build" | "check" | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  // The status the review shows: taken as it opens, so a later read never puts
  // another text above the build button, and kept while the dialog closes.
  const [reviewed, setReviewed] = useState<CustomImageStatus | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey });

  async function scaffold() {
    setBusy("scaffold");
    try {
      const created = await scaffoldCustomDockerfile(repoPath);
      toast.success(
        created
          ? "Added .gitdesktop/agent.Dockerfile — edit it to add tools, then build the image"
          : ".gitdesktop/agent.Dockerfile already exists",
      );
      await refresh();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(null);
    }
  }

  async function build(shown: CustomImageStatus) {
    // The closing dialog still takes a press.
    if (busy !== null || !reviewOpen) return;
    const force = shown.state === "built";
    setBusy("build");
    try {
      // Pass the reviewed contents so the backend refuses to build if the file changed on
      // disk since the dialog opened (only ever build what the user actually saw).
      await buildCustomImage(repoPath, shown.dockerfile ?? "", force);
      toast.success(force ? "Custom image rebuilt" : "Custom image built");
      setReviewOpen(false);
      await refresh();
    } catch (e) {
      toastError(e);
      setBusy("check");
      // A read that was already running may have seen the file before it changed.
      await queryClient.cancelQueries({ queryKey });
      // Only an answer proves the text is still the reviewed one. A failed read
      // leaves the old text in the cache, so that goes too.
      const now = await queryClient
        .fetchQuery({ ...read, staleTime: 0 })
        .catch(() => null);
      if (!now) void queryClient.resetQueries({ queryKey });
      if (now && isBuildable(now) && now.dockerfile === shown.dockerfile) {
        setReviewed(now);
      } else {
        setReviewOpen(false);
      }
    } finally {
      setBusy(null);
    }
  }

  const data = status.data;
  if (!data) return null; // first load — the base line above already carries the state

  const shown = reviewed ?? data;
  return (
    <>
      {data.state === "none" ? (
        <Row tone="muted">
          This repo uses the base image. Add a custom Dockerfile to layer extra
          tools (e.g. Playwright) into its container sessions.
          <ActionButton
            label="Add custom tools…"
            busyLabel="Adding…"
            loading={busy === "scaffold"}
            disabled={busy !== null}
            onClick={scaffold}
          />
        </Row>
      ) : (
        <Row tone={DOCKERFILE_COPY[data.state].tone}>
          {DOCKERFILE_COPY[data.state].line}
          <ActionButton
            label={DOCKERFILE_COPY[data.state].action}
            disabled={busy !== null}
            reason={busy === "check" ? CHECKING : null}
            onClick={() => {
              setReviewed(data);
              setReviewOpen(true);
            }}
          />
        </Row>
      )}
      {/* Beside the row, not in one of its states: a file that is gone after a
          refused build still lets the review close the usual way. */}
      {shown.state !== "none" && (
        <ReviewDialog
          open={reviewOpen}
          onOpenChange={(o) => {
            if (busy !== "build") setReviewOpen(o);
          }}
          title={DOCKERFILE_COPY[shown.state].title}
          dockerfile={shown.dockerfile ?? ""}
          error={shown.error}
          canBuild={isBuildable(shown)}
          basePresent={basePresent}
          built={shown.state === "built"}
          building={busy === "build"}
          checking={busy === "check"}
          onBuild={() => build(shown)}
        />
      )}
    </>
  );
}

const CHECKING = "Checking the Dockerfile again…";
const BASE_MISSING = "Build the base agent image first.";

const isBuildable = (s: CustomImageStatus) =>
  s.state === "needsBuild" || s.state === "built";

/** What the row and the review say about a repo's agent Dockerfile, by its state. */
const DOCKERFILE_COPY: Record<
  Exclude<CustomImageStatus["state"], "none">,
  { tone: Tone; line: string; action: string; title: string }
> = {
  invalid: {
    tone: "warn",
    line: "This repo's .gitdesktop/agent.Dockerfile can't be used.",
    action: "See why",
    title: "This Dockerfile can't be used",
  },
  needsBuild: {
    tone: "muted",
    line: "This repo has a custom Dockerfile that isn't built yet.",
    action: "Review & build…",
    title: "Build custom agent image",
  },
  built: {
    tone: "ok",
    line: "Container sessions for this repo run in its custom image.",
    action: "View / Rebuild…",
    title: "Rebuild custom agent image",
  },
};

/** The confirm-to-build review dialog: shows the Dockerfile (read-only) + a trust caution
 *  before running its build commands. For a file that can't be used it says why and what
 *  happens meanwhile, and nothing about building. */
function ReviewDialog({
  open,
  onOpenChange,
  title,
  dockerfile,
  error,
  canBuild,
  basePresent,
  built,
  building,
  checking,
  onBuild,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  dockerfile: string;
  error: string | null;
  canBuild: boolean;
  basePresent: boolean;
  built: boolean;
  building: boolean;
  /** The status is read again after a failed build: only the build is held. */
  checking: boolean;
  onBuild: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="pr-8">{title}</DialogTitle>
          <DialogDescription>
            {canBuild
              ? "This builds a per-repo image from .gitdesktop/agent.Dockerfile and runs the commands in it. Only build repositories you trust."
              : "Container sessions for this repo run in the base image until it's fixed."}
          </DialogDescription>
        </DialogHeader>
        {error && (
          <p className="flex items-start gap-1.5 text-xs text-foreground">
            <WarningCircleIcon
              weight="fill"
              className="mt-0.5 size-3.5 shrink-0"
              aria-hidden
            />
            <span>{error}</span>
          </p>
        )}
        {dockerfile && (
          <pre className="max-h-72 overflow-auto whitespace-pre rounded-md border border-border bg-muted/50 p-3 font-mono text-[11px] leading-relaxed">
            {dockerfile}
          </pre>
        )}
        {canBuild && !basePresent && (
          <p className="flex items-start gap-1.5 text-xs text-foreground">
            <WarningCircleIcon
              weight="fill"
              className="mt-0.5 size-3.5 shrink-0"
              aria-hidden
            />
            <span>
              Build the base agent image first (the line above this one in
              Settings), then build this custom image.
            </span>
          </p>
        )}
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={building}
            onClick={() => onOpenChange(false)}
          >
            {canBuild ? "Cancel" : "Close"}
          </Button>
          {canBuild && (
            <DisabledReasonButton
              type="button"
              size="sm"
              disabled={building || checking || !basePresent}
              reason={(() => {
                switch (true) {
                  case checking:
                    return CHECKING;
                  case !building && !basePresent:
                    return BASE_MISSING;
                  default:
                    return null;
                }
              })()}
              onClick={onBuild}
            >
              {building ? (
                <>
                  <Spinner className="size-3" />
                  {built ? "Rebuilding…" : "Building…"}
                </>
              ) : built ? (
                "Rebuild (no cache)"
              ) : (
                "Build image"
              )}
            </DisabledReasonButton>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
