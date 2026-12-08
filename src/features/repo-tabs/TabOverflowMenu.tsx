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
  changedFilesLabel,
  MISSING_FOLDER,
  moreTabsLabel,
  moreTabsText,
  NOT_WATCHED,
  opensInWorktreeLabel,
  tabDotText,
  tabMarksText,
} from "./strings";
import { dropHeldActivation, FOCUS_RING } from "./strip-focus";
import { countMarkText, type TabMark, type TabView } from "./tab-model";
import { WorktreeGlyph } from "./WorktreeGlyph";

/** The "N more" button: tab-model's MORE_REM (5), which the fold reserves. */
const MORE_CLASS = "w-20";

function OverflowItem({
  view,
  busy,
  missing,
  mark,
  unwatched,
  notWatchedId,
  repoPath,
  onPick,
}: {
  view: TabView;
  busy: boolean;
  missing: boolean;
  /** The watcher's marks; null for a row with none to show, such as an opening,
   *  missing or past-cap one, or a watched one before its watcher's first write. */
  mark: TabMark | null;
  /** Past the watch cap: described by the menu's shared span. */
  unwatched: boolean;
  notWatchedId: string;
  repoPath: string | null;
  onPick: () => void;
}) {
  const descId = useId();
  // A folded tab is never the current one (the fold keeps that one visible), so
  // it previews where a pick lands, as an idle tab does.
  const hint = useReopenHint(view.rowPath, repoPath, busy);
  const count = mark?.count ?? 0;
  const dot =
    mark === null ? null : tabDotText(mark.unread, mark.tasksFinished);
  // At most one description, in the strip cell's order: the missing folder,
  // past the cap, the marks. The first and last use the row's own span.
  const ownText = missing ? MISSING_FOLDER : tabMarksText(mark);
  const describedBy = (() => {
    switch (true) {
      case missing:
        return descId;
      case unwatched:
        return notWatchedId;
      case ownText !== null:
        return descId;
      default:
        return undefined;
    }
  })();
  return (
    <DropdownMenuItem
      data-overflow-tab={view.identity}
      aria-busy={busy || undefined}
      aria-describedby={describedBy}
      title={unwatched ? NOT_WATCHED : undefined}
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
      {count > 0 && (
        <span
          className="shrink-0 tabular-nums text-muted-foreground"
          title={changedFilesLabel(count)}
          aria-hidden
        >
          {countMarkText(count)}
        </span>
      )}
      {dot !== null && (
        <span
          className="size-1.5 shrink-0 rounded-full bg-primary"
          title={dot}
          aria-hidden
        />
      )}
      {ownText !== null && (
        <span id={descId} hidden>
          {ownText}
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
  marks,
  unwatched,
  repoPath,
  tabIndex,
  onPick,
  onOpenChange,
}: {
  views: readonly TabView[];
  openingId: string | null;
  missing: ReadonlyMap<string, string>;
  /** Each folded watched row's marks, by identity; the strip decides who has one. */
  marks: ReadonlyMap<string, TabMark>;
  /** The folded identities past the watch cap. */
  unwatched: ReadonlySet<string>;
  repoPath: string | null;
  tabIndex: number;
  onPick: (identity: string) => void;
  onOpenChange?: (open: boolean) => void;
}) {
  const notWatchedId = useId();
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
        {views.map((view) => {
          const isMissing = missing.has(view.identity);
          const isUnwatched = !isMissing && unwatched.has(view.identity);
          const busy = openingId === view.identity;
          return (
            <OverflowItem
              key={view.identity}
              view={view}
              busy={busy}
              missing={isMissing}
              mark={
                isMissing || isUnwatched || busy
                  ? null
                  : (marks.get(view.identity) ?? null)
              }
              unwatched={isUnwatched}
              notWatchedId={notWatchedId}
              repoPath={repoPath}
              onPick={() => onPick(view.identity)}
            />
          );
        })}
        {/* One span for every past-cap row, outside them all, so a row's text
            stays its label and a row keeps one description of its own. */}
        {views.some(
          (v) => !missing.has(v.identity) && unwatched.has(v.identity),
        ) && (
          <span id={notWatchedId} hidden>
            {NOT_WATCHED}
          </span>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
