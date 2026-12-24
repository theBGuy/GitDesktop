import {
  CaretDownIcon,
  ChatCenteredTextIcon,
  CircleNotchIcon,
  FunnelIcon,
} from "@phosphor-icons/react";
import type { ReactNode, Ref } from "react";
import { DiffStat } from "@/components/diff-stat";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { RangeFile } from "@/lib/git/types";
import { cn, PLACEHOLDER_FADE } from "@/lib/utils";
import {
  type FixedScope,
  offeredScopes,
  type Scope,
  type ScopePlace,
  scopeKey,
  scopeLabel,
  type TurnMark,
} from "./scopes";

function Totals({ files, stale }: { files: RangeFile[]; stale: boolean }) {
  let [added, deleted] = [0, 0];
  for (const file of files) {
    added += file.added;
    deleted += file.deleted;
  }
  return (
    <span
      className={cn(
        "flex shrink-0 items-center gap-2 text-muted-foreground @max-[22rem]/panel:hidden",
        PLACEHOLDER_FADE,
        stale && "opacity-80",
      )}
    >
      {files.length === 1 ? "1 file" : `${files.length} files`}
      <DiffStat
        added={added}
        deleted={deleted}
        className="hidden @min-[35rem]/panel:inline"
      />
    </span>
  );
}

export interface LineButton {
  /** Why lines can't be picked now, or null. */
  held: string | null;
  pressed: boolean;
  ref: Ref<HTMLButtonElement>;
  onPress: () => void;
}

/** What is compared, whether it still changes, and what can be done with it. */
export function ScopeBar({
  scope,
  place,
  turns,
  onPick,
  scopeRef,
  live,
  comments,
  filter,
  lines,
  files,
  stale = false,
}: {
  scope: Scope;
  place: ScopePlace;
  turns: readonly TurnMark[];
  onPick: (scope: Scope) => void;
  scopeRef: Ref<HTMLButtonElement>;
  live: boolean;
  /** The comments menu, while there are comments. */
  comments: ReactNode;
  /** Absent where the list shows its own field, or has no files. */
  filter?: {
    shown: boolean;
    active: boolean;
    onToggle: () => void;
    ref: Ref<HTMLButtonElement>;
  };
  /** Absent while no file is open. */
  lines?: LineButton;
  files?: RangeFile[];
  stale?: boolean;
}) {
  const fixed = offeredScopes(place);
  const values = new Map<string, Scope>(
    [...fixed, ...(typeof scope === "string" ? [] : [scope])].map((one) => [
      scopeKey(one),
      one,
    ]),
  );
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b pr-2 pl-3 text-[11px]">
      <DropdownMenu>
        <DropdownMenuTrigger
          ref={scopeRef}
          render={<Button type="button" size="xs" variant="outline" />}
          className="shrink-0"
        >
          <span className="sr-only">Changes shown: </span>
          {scopeLabel(turns, scope)}
          <CaretDownIcon aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent className="w-auto min-w-40">
          <DropdownMenuRadioGroup
            value={scopeKey(scope)}
            onValueChange={(key: string) => {
              const picked = values.get(key);
              if (picked) onPick(picked);
            }}
          >
            {[...values].map(([key, one]) => (
              <DropdownMenuRadioItem key={key} value={key} closeOnClick>
                {scopeLabel(turns, one as FixedScope)}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      {live ? (
        <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
          <CircleNotchIcon
            aria-hidden
            weight="bold"
            className="size-3 shrink-0 animate-spin text-primary motion-reduce:animate-none"
          />
          <span className="truncate @max-[23.75rem]/panel:sr-only">
            Updating as it works
          </span>
        </span>
      ) : null}
      {comments}
      <span className="flex-1" />
      {filter ? (
        <Button
          ref={filter.ref}
          type="button"
          size="icon-xs"
          variant={filter.shown ? "secondary" : "ghost"}
          aria-pressed={filter.shown}
          aria-label="Filter files"
          title="Filter files"
          onClick={filter.onToggle}
        >
          <FunnelIcon
            weight={filter.active ? "fill" : "regular"}
            className={filter.active ? "text-primary" : undefined}
          />
        </Button>
      ) : null}
      {lines ? (
        <DisabledReasonButton
          ref={lines.ref}
          type="button"
          size="icon-xs"
          variant={lines.pressed ? "secondary" : "ghost"}
          aria-pressed={lines.pressed}
          aria-label="Comment on a line"
          title="Comment on a line"
          disabled={lines.held !== null}
          reason={lines.held}
          onClick={lines.onPress}
        >
          <ChatCenteredTextIcon />
        </DisabledReasonButton>
      ) : null}
      {files && files.length > 0 ? (
        <Totals files={files} stale={stale} />
      ) : null}
    </div>
  );
}
