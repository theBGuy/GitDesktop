import { Popover } from "@base-ui/react/popover";
import {
  CaretDownIcon,
  DownloadSimpleIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  TreeStructureIcon,
} from "@phosphor-icons/react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { clipTitle } from "@/lib/clip-title";
import { dispatchAction, useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import type { RecentRepo } from "@/lib/settings/api";
import { cn } from "@/lib/utils";
import { RemoveRepoDialog, RepoAliasDialog } from "./RepoDialogs";
import { RepoList } from "./RepoList";
import { useOpenRepoLabel } from "./use-open-repo-label";

/** A repository action row in the switcher footer (open / clone / create). */
function ActionRow({
  icon: Icon,
  onClick,
  children,
}: {
  icon: React.ComponentType<{ className?: string }>;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-none"
    >
      <Icon className="size-3.5 shrink-0 text-muted-foreground" />
      {children}
    </button>
  );
}

export function RepoSwitcher() {
  const {
    label: repoLabel,
    worktreeName,
    pickerCurrentPath,
  } = useOpenRepoLabel();
  const [open, setOpen] = useState(false);
  // Dialogs live outside the popover: closing it unmounts its contents.
  const [aliasTarget, setAliasTarget] = useState<RecentRepo | null>(null);
  const [removeTarget, setRemoveTarget] = useState<RecentRepo | null>(null);

  useHotkeyAction("show-repositories", () => setOpen(true));

  return (
    <>
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger
          render={
            <Button
              variant="ghost"
              size="sm"
              data-repo-picker-trigger
              // A wide header never shrinks the repo name (the vendored
              // Button's shrink-0). A compact one caps it at 12 characters and
              // lets it shrink at weight 1 down to its chrome; shrink is
              // proportional, so beside the branch label's 20 it can lose a
              // character before that label reaches its floor, and it takes all
              // the pressure after. The fixed h-7 can't hold two lines: the
              // worktree line grows the button, which the header re-centers.
              className={cn(
                "max-w-56 min-w-0 gap-1.5 @max-4xl/repo-header:max-w-36 @max-4xl/repo-header:min-w-10.5 @max-4xl/repo-header:shrink",
                worktreeName && "h-auto py-1",
              )}
            >
              {/* Default (stretch) alignment on purpose: a non-stretched column
                  child keeps its intrinsic width, so `truncate` never engages
                  and long names paint past the button (measured). */}
              <span className="flex min-w-0 flex-col">
                <span
                  className="min-w-0 truncate text-sm font-medium leading-tight"
                  onMouseEnter={clipTitle(repoLabel)}
                >
                  {repoLabel}
                </span>
                {worktreeName ? (
                  <span className="flex min-w-0 items-center gap-1 text-[10px] leading-tight text-muted-foreground">
                    <TreeStructureIcon
                      className="size-3 shrink-0"
                      weight="bold"
                      aria-hidden
                    />
                    <span className="sr-only">worktree </span>
                    <span
                      className="min-w-0 truncate"
                      onMouseEnter={clipTitle(worktreeName)}
                    >
                      {worktreeName}
                    </span>
                  </span>
                ) : null}
              </span>
              <CaretDownIcon className="shrink-0 text-muted-foreground" />
            </Button>
          }
        />
        <Popover.Portal>
          <Popover.Positioner
            align="start"
            sideOffset={4}
            className="isolate z-50"
          >
            <Popover.Popup className="w-80 rounded-none bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/10">
              <RepoList
                currentPath={pickerCurrentPath}
                onOpened={() => setOpen(false)}
                onAliasRepo={(repo) => {
                  setOpen(false);
                  setAliasTarget(repo);
                }}
                onRemoveRepo={(repo) => {
                  setOpen(false);
                  setRemoveTarget(repo);
                }}
              />
              <div className="border-t py-1">
                <ActionRow
                  icon={FolderOpenIcon}
                  onClick={() => {
                    setOpen(false);
                    dispatchAction("add-local-repository");
                  }}
                >
                  Open repository…
                </ActionRow>
                <ActionRow
                  icon={DownloadSimpleIcon}
                  onClick={() => {
                    setOpen(false);
                    dispatchAction("clone-repository");
                  }}
                >
                  Clone repository…
                </ActionRow>
                <ActionRow
                  icon={FolderPlusIcon}
                  onClick={() => {
                    setOpen(false);
                    dispatchAction("new-repository");
                  }}
                >
                  Create repository…
                </ActionRow>
              </div>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
      <RepoAliasDialog
        key={aliasTarget?.path ?? "none"}
        repo={aliasTarget}
        onClose={() => setAliasTarget(null)}
      />
      <RemoveRepoDialog
        repo={removeTarget}
        onClose={() => setRemoveTarget(null)}
      />
    </>
  );
}
