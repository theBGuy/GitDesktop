import { ArrowLeftIcon } from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { BranchCiBadge } from "@/features/actions/BranchCiBadge";
import { BranchJiraBadge } from "@/features/actions/BranchJiraBadge";
import { ActivityDock } from "@/features/activity/ActivityDock";
import { useUiStore } from "@/lib/stores/ui";
import { BranchSwitcher } from "./BranchSwitcher";
import { HeaderHelpSettings } from "./HeaderHelpSettings";
import { RepoSwitcher } from "./RepoSwitcher";
import { RepositoryMenu } from "./RepositoryMenu";
import { SyncControls } from "./SyncControls";

export function RepoHeader({ repoPath }: { repoPath: string }) {
  const closeRepo = useUiStore((s) => s.closeRepo);

  return (
    // The named container drives four thresholds of header content: 64rem (gaps,
    // Help and settings, the bell's finished count, the name's padding), 56rem
    // (the branch button, the badges, the name's shrink), 50rem (the sync words)
    // and 48rem (Publish). An element never answers its own container query, so
    // the row that folds its gap is an inner element.
    <header className="@container/repo-header border-b px-3 py-2">
      <div className="flex items-center gap-2 @max-5xl/repo-header:gap-1">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Back to repositories"
          title="Back to repositories"
          onClick={closeRepo}
        >
          <ArrowLeftIcon />
        </Button>
        <RepoSwitcher />
        <RepositoryMenu repoPath={repoPath} />
        <Separator orientation="vertical" className="my-1" />
        <BranchSwitcher repoPath={repoPath} />
        <BranchCiBadge repoPath={repoPath} />
        <BranchJiraBadge repoPath={repoPath} />
        <div className="flex-1" />
        <SyncControls repoPath={repoPath} />
        <ActivityDock />
        <HeaderHelpSettings />
      </div>
    </header>
  );
}
