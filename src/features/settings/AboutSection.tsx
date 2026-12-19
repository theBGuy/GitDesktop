import {
  ArrowClockwiseIcon,
  ArrowSquareOutIcon,
  CheckCircleIcon,
  CloudSlashIcon,
  WarningCircleIcon,
} from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { getTauriVersion, getVersion } from "@tauri-apps/api/app";
import {
  currentMonitor,
  getCurrentWindow,
  type Monitor,
} from "@tauri-apps/api/window";
import { type ReactNode, useEffect, useState } from "react";
import { CopyIconButton } from "@/components/CopyIconButton";
import { PathText } from "@/components/path-text";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import type { AuthStatus } from "@/lib/ai/agent";
import { openExternalUrl } from "@/lib/open-external-url";
import {
  cliFloorWarning,
  recheckSystemHealth,
  type ToolStatus,
  useSystemHealth,
} from "@/lib/system/health";

/** Per-tool display metadata. `auth` marks tools that have a login concept;
 *  git (always local) doesn't. */
const TOOL_META: Record<
  string,
  { name: string; install: string; auth: boolean; role: string }
> = {
  git: {
    name: "Git",
    install: "https://git-scm.com/downloads",
    auth: false,
    role: "Required — powers every repository action.",
  },
  gh: {
    name: "GitHub CLI",
    install: "https://cli.github.com",
    auth: true,
    role: "GitHub pull requests, issues, discussions & Actions.",
  },
  glab: {
    name: "GitLab CLI",
    install: "https://gitlab.com/gitlab-org/cli",
    auth: true,
    role: "GitLab support.",
  },
  claude: {
    name: "Claude Code",
    install: "https://docs.anthropic.com/en/docs/claude-code/overview",
    auth: true,
    role: "Keyless AI review via your Claude subscription.",
  },
  codex: {
    name: "Codex CLI",
    install: "https://developers.openai.com/codex/cli/",
    auth: true,
    role: "Keyless AI review via your ChatGPT plan.",
  },
  copilot: {
    name: "GitHub Copilot CLI",
    install: "https://github.com/github/copilot-cli",
    // No non-interactive auth-status command, so login state stays Unknown.
    auth: false,
    role: "Keyless agent sessions via your Copilot subscription.",
  },
  opencode: {
    name: "opencode",
    install: "https://opencode.ai",
    // No non-interactive auth-status command, so login state stays Unknown.
    auth: false,
    role: "Agent sessions + review; keyless via opencode's free hosted models.",
  },
  antigravity: {
    name: "Google Antigravity CLI",
    install: "https://antigravity.google/docs/cli",
    // Sign-in sits in the OS keyring and no status command is wired, so login
    // state stays Unknown.
    auth: false,
    role: "Keyless agent sessions, review and generation via your Google account.",
  },
};

/** Sign-in line per status; `null` renders nothing. `unreachable` names no host:
 *  gh's reading spans every host it holds a login for. */
const AUTH_STATE: Record<
  AuthStatus,
  { icon: ReactNode; label: string } | null
> = {
  authed: {
    icon: <CheckCircleIcon weight="fill" className="size-3 text-success" />,
    label: "Signed in",
  },
  notAuthed: {
    icon: <WarningCircleIcon weight="fill" className="size-3 text-warning" />,
    label: "Not signed in",
  },
  unreachable: {
    icon: <CloudSlashIcon className="size-3" />,
    label: "Can't reach the server to check sign-in",
  },
  unknown: null,
};

function AuthState({ authed }: { authed: AuthStatus }) {
  const state = AUTH_STATE[authed];
  if (!state) return null;
  return (
    <span className="inline-flex items-center gap-1 text-muted-foreground">
      {state.icon}
      {state.label}
    </span>
  );
}

type ToolState = "missing" | "unsupported" | "installed";

const TOOL_STATE: Record<ToolState, { word: string; icon: ReactNode }> = {
  missing: {
    word: "Not found",
    icon: (
      <WarningCircleIcon
        weight="fill"
        className="size-3.5 shrink-0 text-warning"
      />
    ),
  },
  unsupported: {
    word: "Not supported",
    icon: (
      <WarningCircleIcon
        weight="fill"
        className="size-3.5 shrink-0 text-warning"
      />
    ),
  },
  installed: {
    word: "Installed",
    icon: (
      <CheckCircleIcon
        weight="fill"
        className="size-3.5 shrink-0 text-success"
      />
    ),
  },
};

// A platform refusal comes with found false; it reads as unsupported, not missing.
function toolState(tool: ToolStatus, unsupported: string | null): ToolState {
  if (unsupported) return "unsupported";
  if (!tool.found) return "missing";
  return "installed";
}

function ToolRow({ tool }: { tool: ToolStatus }) {
  const meta = TOOL_META[tool.id];
  if (!meta) return null;
  // The backend's sentence for a tool it won't run, shown as sent (presence test
  // only), found or not. It carries its own remedy, so the row offers no
  // Install/Update link.
  const unsupported = tool.unsupported?.trim() ? tool.unsupported : null;
  // An installed-but-too-old tool gets the same install link as a missing one,
  // since the fix is the same download.
  const floorWarning =
    tool.found && !unsupported ? cliFloorWarning(tool.id, tool.version) : null;
  const state = TOOL_STATE[toolState(tool, unsupported)];
  const warning = unsupported ?? floorWarning;
  return (
    <li className="flex items-start justify-between gap-3 py-2">
      <div className="min-w-0 space-y-0.5">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
          {state.icon}
          <span className="font-medium">{meta.name}</span>
          <span className="text-muted-foreground">{state.word}</span>
          {meta.auth && tool.found && <AuthState authed={tool.authed} />}
        </p>
        {tool.found ? (
          // Flex row, not one truncating line: PathText is a flex box, so the
          // version has to be a sibling item rather than inline text. Spacing
          // rides `gap-1` because a flex line box trims a collapsible space,
          // and both text items shrink so a long version banner truncates
          // rather than pushing the path out of the row.
          <p className="flex min-w-0 gap-1 text-[11px] text-muted-foreground">
            <span className="min-w-0 truncate">
              {tool.version ?? "version unknown"}
            </span>
            {tool.path ? (
              <>
                <span className="shrink-0">·</span>
                <PathText path={tool.path} className="font-mono" />
              </>
            ) : null}
          </p>
        ) : (
          <p className="truncate text-[11px] text-muted-foreground">
            {meta.role}
          </p>
        )}
        {warning ? <p className="text-[11px] text-warning">{warning}</p> : null}
      </div>
      {(!tool.found && !unsupported) || floorWarning ? (
        <Button
          variant="outline"
          size="xs"
          className="shrink-0 cursor-pointer"
          onClick={() => openExternalUrl(meta.install)}
        >
          {tool.found ? "Update" : "Install"}
          <ArrowSquareOutIcon data-icon="inline-end" />
        </Button>
      ) : null}
    </li>
  );
}

interface WindowGeo {
  x: number;
  y: number;
  width: number;
  height: number;
  monitor: Monitor | null;
}

/**
 * The window's live outer position, size, and monitor — physical (device)
 * pixels, which is what the OS reports and what a multi-monitor user would paste
 * back to position the app. Updates as the window is moved or resized; the
 * monitor is re-read on move since dragging across displays changes it.
 */
function useWindowGeometry(): WindowGeo | null {
  const [geo, setGeo] = useState<WindowGeo | null>(null);
  useEffect(() => {
    const win = getCurrentWindow();
    let active = true;
    const unlisteners: Array<() => void> = [];
    const track = (p: Promise<() => void>) =>
      p
        .then((u) => (active ? unlisteners.push(u) : u()))
        .catch(() => undefined);

    Promise.all([win.outerPosition(), win.outerSize(), currentMonitor()])
      .then(([pos, size, monitor]) => {
        if (active)
          setGeo({
            x: pos.x,
            y: pos.y,
            width: size.width,
            height: size.height,
            monitor,
          });
      })
      .catch(() => undefined);

    track(
      win.onMoved(({ payload }) => {
        setGeo((g) => (g ? { ...g, x: payload.x, y: payload.y } : g));
        // Crossing displays changes the active monitor (and its scale factor).
        currentMonitor()
          .then((m) => active && setGeo((g) => (g ? { ...g, monitor: m } : g)))
          .catch(() => undefined);
      }),
    );
    track(
      win.onResized(({ payload }) => {
        setGeo((g) =>
          g ? { ...g, width: payload.width, height: payload.height } : g,
        );
      }),
    );

    return () => {
      active = false;
      for (const u of unlisteners) u();
    };
  }, []);
  return geo;
}

/**
 * Settings → About: app/OS info plus the status of every external CLI
 * GitDesktop relies on (installed?, version, path, sign-in), with a download
 * link for any that are missing or too old for a feature that needs them.
 */
export function AboutSection() {
  const health = useSystemHealth();
  const geo = useWindowGeometry();
  const appInfo = useQuery({
    queryKey: ["app-info"] as const,
    queryFn: async () => ({
      version: await getVersion(),
      tauri: await getTauriVersion(),
    }),
    staleTime: Number.POSITIVE_INFINITY,
    // A local read: react-query's default "online" mode would park it offline.
    networkMode: "always",
  });

  const sys = health.data?.system;

  return (
    <section className="space-y-6">
      <div>
        <h2 className="text-sm font-semibold">About</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          Your environment and the tools GitDesktop depends on. Several features
          quietly degrade when a CLI is missing, outdated, or signed out.
        </p>
      </div>

      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs">
        <dt className="text-muted-foreground">App version</dt>
        <dd className="font-mono">{appInfo.data?.version ?? "…"}</dd>
        <dt className="text-muted-foreground">Operating system</dt>
        <dd>{sys ? `${sys.os} ${sys.osVersion} (${sys.arch})` : "…"}</dd>
        <dt className="text-muted-foreground">Tauri runtime</dt>
        <dd className="font-mono">{appInfo.data?.tauri ?? "…"}</dd>
        <dt className="text-muted-foreground">Window position</dt>
        <dd className="flex items-center gap-1.5 font-mono">
          {geo ? `${geo.x}, ${geo.y}` : "…"}
          {geo && (
            <CopyIconButton
              text={`x=${geo.x} y=${geo.y} w=${geo.width} h=${geo.height}`}
              label="Copy window coordinates"
              toast="Window coordinates copied"
              // Pulls the 24px hit target back to the row's 16px text line so the
              // value keeps its label's baseline and the grid's row rhythm.
              className="-my-1"
            />
          )}
        </dd>
        <dt className="text-muted-foreground">Window size</dt>
        <dd className="font-mono">
          {geo ? `${geo.width} × ${geo.height}` : "…"}
        </dd>
        <dt className="text-muted-foreground">Display</dt>
        <dd>
          {geo?.monitor ? (
            <>
              {geo.monitor.name || "Primary"}
              <span className="text-muted-foreground">
                {" · scale ×"}
                {geo.monitor.scaleFactor}
              </span>
            </>
          ) : (
            "…"
          )}
        </dd>
      </dl>

      <div>
        <div className="mb-1 flex items-center justify-between">
          <h3 className="text-xs font-medium text-muted-foreground">
            Components
          </h3>
          <Button
            variant="ghost"
            size="xs"
            disabled={health.isFetching}
            onClick={() => recheckSystemHealth(health)}
          >
            {health.isFetching ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <ArrowClockwiseIcon data-icon="inline-start" />
            )}
            Re-check
          </Button>
        </div>
        {health.isPending ? (
          <div className="space-y-2 py-2">
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
          </div>
        ) : health.isError && !health.data ? (
          // A failed Re-check keeps the list it already has.
          <p className="py-2 text-xs text-muted-foreground">
            Couldn't check installed tools.
          </p>
        ) : (
          <ul className="divide-y">
            {health.data?.tools.map((tool) => (
              <ToolRow key={tool.id} tool={tool} />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
