import { WarningIcon } from "@phosphor-icons/react";
import { useId } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { clipTitle } from "@/lib/clip-title";
import { useReopenHint } from "@/lib/last-checkout/hint";
import { cn } from "@/lib/utils";
import {
  MISSING_FOLDER,
  moreTabsLabel,
  moreTabsText,
  opensInWorktreeLabel,
} from "./strings";
import { dropHeldActivation, FOCUS_RING } from "./strip-focus";
import type { TabView } from "./tab-model";
import { WorktreeGlyph } from "./WorktreeGlyph";

/** The "N more" button: tab-model's MORE_REM (5), which the fold reserves. */
const MORE_CLASS = "w-20";

function OverflowItem({
  view,
  busy,
  missing,
  repoPath,
  onPick,
}: {
  view: TabView;
  busy: boolean;
  missing: boolean;
  repoPath: string | null;
  onPick: () => void;
}) {
  const descId = useId();
  // A folded tab is never the current one (the fold keeps that one visible), so
  // it previews where a pick lands, as an idle tab does.
  const hint = useReopenHint(view.rowPath, repoPath, busy);
  return (
    <DropdownMenuItem
      data-overflow-tab={view.identity}
      aria-busy={busy || undefined}
      aria-describedby={missing ? descId : undefined}
      onClick={onPick}
      onKeyDown={dropHeldActivation}
      className="gap-1.5"
    >
      {busy && <Spinner className="size-3 shrink-0" aria-hidden />}
      <span
        className="min-w-0 flex-1 truncate"
        onMouseEnter={clipTitle(view.name)}
      >
        {view.name}
      </span>
      {/* A space in the text, so the name reads "name suffix" however an
          engine joins the two spans; a flex container renders no box for
          white space alone. */}
      {view.suffix !== null && (
        <>
          {" "}
          <span
            className="max-w-24 shrink-0 truncate text-muted-foreground"
            onMouseEnter={clipTitle(view.suffix)}
          >
            {view.suffix}
          </span>
        </>
      )}
      {hint !== null && (
        <WorktreeGlyph label={opensInWorktreeLabel(hint.name)} />
      )}
      {missing && (
        <span
          className="shrink-0 text-warning"
          title={MISSING_FOLDER}
          aria-hidden
        >
          <WarningIcon className="size-3" weight="bold" aria-hidden />
        </span>
      )}
      {missing && (
        <span id={descId} hidden>
          {MISSING_FOLDER}
        </span>
      )}
    </DropdownMenuItem>
  );
}

/** The "N more" button and its menu of the folded tabs; a pick is a tab pick. */
export function TabOverflowMenu({
  views,
  openingId,
  missing,
  repoPath,
  tabIndex,
  onPick,
  onOpenChange,
}: {
  views: readonly TabView[];
  openingId: string | null;
  missing: ReadonlyMap<string, string>;
  repoPath: string | null;
  tabIndex: number;
  onPick: (identity: string) => void;
  onOpenChange?: (open: boolean) => void;
}) {
  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            data-strip-item="more"
            tabIndex={tabIndex}
            aria-label={moreTabsLabel(views.length)}
            className={cn(
              MORE_CLASS,
              "flex shrink-0 items-center justify-center border-r text-muted-foreground hover:bg-muted/60 hover:text-foreground data-popup-open:bg-muted/60 data-popup-open:text-foreground",
              FOCUS_RING,
            )}
          />
        }
      >
        {moreTabsText(views.length)}
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-64">
        {views.map((view) => (
          <OverflowItem
            key={view.identity}
            view={view}
            busy={openingId === view.identity}
            missing={missing.has(view.identity)}
            repoPath={repoPath}
            onPick={() => onPick(view.identity)}
          />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
