import {
  CubeIcon,
  DesktopIcon,
  FolderIcon,
  GitBranchIcon,
  TreeStructureIcon,
} from "@phosphor-icons/react";
import { useState } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Button } from "@/components/ui/button";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "@/components/ui/combobox";
import { useTypeToOpen } from "@/components/use-type-to-open";
import type {
  Isolation,
  NewWorkspace,
  SessionSummary,
} from "@/features/agent/contract";
import { newestCommitOf } from "@/features/agent/words/copy";
import { choicesHelp } from "@/features/agent/words/timeline";
import { clipTitleFromText } from "@/lib/clip-title";
import { useBranches } from "@/lib/git/queries";
import { isSessionBranchName } from "@/lib/git/ref-name";
import { cn } from "@/lib/utils";
import { PICK_CLASS, PickMenu } from "./PickMenu";
import { pullOf, sourceOf } from "./start-choices";

const WORKSPACE_LABEL = {
  worktree: "New worktree",
  checkout: "Current checkout",
} as const;
type Where = keyof typeof WORKSPACE_LABEL;

/** Where a session edits, and what its branch starts from. */
export function WorkspacePick({
  repoPath,
  value,
  currentBranch,
  source = null,
  held = null,
  checkoutHeld,
  onPick,
}: {
  repoPath: string;
  value: NewWorkspace;
  /** What a new worktree starts from when nothing is picked. */
  currentBranch: string;
  /** The session at whose newest commit a new worktree starts, whatever branch is picked. */
  source?: SessionSummary | null;
  /** Why none of it can be changed now. */
  held?: string | null;
  /** Why the current checkout can't be picked now. */
  checkoutHeld?: string;
  onPick: (workspace: NewWorkspace) => void;
}) {
  const picked = sourceOf(value);
  const where: Where = value.mode === "checkout" ? "checkout" : "worktree";
  return (
    <>
      <PickMenu
        name="Where it edits"
        text={WORKSPACE_LABEL[where]}
        icon={where === "checkout" ? FolderIcon : TreeStructureIcon}
        value={where}
        held={held}
        options={(["worktree", "checkout"] as const).map((one) => ({
          value: one,
          label: WORKSPACE_LABEL[one],
          detail: choicesHelp("edit", one, "unknown"),
          held: one === "checkout" ? checkoutHeld : undefined,
        }))}
        onPick={(one) =>
          onPick(
            one === "checkout"
              ? { mode: "checkout" }
              : { mode: "worktree", from: currentBranch },
          )
        }
      />
      {value.mode === "worktree" && source ? (
        <span
          onMouseEnter={clipTitleFromText}
          className="min-w-0 truncate px-1.5 text-muted-foreground"
        >
          from {newestCommitOf(source)}
        </span>
      ) : null}
      {value.mode === "worktree" && !source ? (
        <BasePick
          repoPath={repoPath}
          value={value.from}
          commitName={pullOf(value)?.ref ?? (picked && newestCommitOf(picked))}
          held={held}
          onPick={(from) => onPick({ mode: "worktree", from })}
        />
      ) : null}
    </>
  );
}

function BasePick({
  repoPath,
  value,
  commitName,
  held,
  onPick,
}: {
  repoPath: string;
  value: string;
  /** What `value`, where it is a commit, is for the user. */
  commitName?: string;
  held: string | null;
  onPick: (branch: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const typeToOpen = useTypeToOpen({
    open,
    onOpenChange: setOpen,
    canOpen: () => held === null,
  });
  const branches = useBranches(repoPath);
  const names = (branches.data ?? [])
    .filter(
      (one) =>
        one.name === value || (!one.archived && !isSessionBranchName(one.name)),
    )
    .map((one) => one.name);
  return (
    <Combobox
      items={names}
      value={value}
      onValueChange={(picked: string | null) => {
        if (picked) onPick(picked);
      }}
      open={open}
      onOpenChange={setOpen}
    >
      <ComboboxTrigger
        {...typeToOpen.trigger}
        aria-label={
          commitName
            ? `What it starts from: ${commitName}`
            : `Branch it starts from: ${value}`
        }
        className="[&>svg:last-child]:size-3 [&>svg:last-child]:opacity-60"
        render={
          <DisabledReasonButton
            variant="ghost"
            size="sm"
            disabled={held !== null}
            reason={held}
            wrapperClassName="max-w-full min-w-0"
            // A session's title comes last in it, and is what tells it apart.
            className={cn(PICK_CLASS, commitName && "max-w-full")}
          />
        }
      >
        <GitBranchIcon className="size-3.5" />
        <span className="truncate" onMouseEnter={clipTitleFromText}>
          from {commitName ?? value}
        </span>
      </ComboboxTrigger>
      <ComboboxContent className="w-64">
        <ComboboxInput
          {...typeToOpen.input}
          showTrigger={false}
          placeholder="Filter branches…"
        />
        <ComboboxEmpty>
          {branches.isPending ? "Loading branches…" : "No branches match"}
        </ComboboxEmpty>
        <ComboboxList aria-label="Branches to start from">
          {(name: string) => (
            <ComboboxItem key={name} value={name}>
              <span className="truncate" onMouseEnter={clipTitleFromText}>
                {name}
              </span>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

const ISOLATION_LABEL: Record<Isolation, string> = {
  host: "This computer",
  container: "Container",
  unknown: "This computer",
};

export function IsolationPick({
  value,
  containerHeld,
  onPick,
}: {
  value: Isolation;
  /** Why Container can't be picked now. */
  containerHeld?: string;
  onPick: (isolation: Isolation) => void;
}) {
  return (
    <PickMenu
      name="Where it runs"
      text={ISOLATION_LABEL[value]}
      icon={value === "container" ? CubeIcon : DesktopIcon}
      value={value}
      options={(["host", "container"] as const).map((one) => ({
        value: one,
        label: ISOLATION_LABEL[one],
        held: one === "container" ? containerHeld : undefined,
      }))}
      onPick={onPick}
      picksAgain
    />
  );
}

/** What can be done about the sentence beside it. */
export function LineButton(props: React.ComponentProps<typeof Button>) {
  return (
    <Button
      variant="link"
      size="xs"
      className="h-auto cursor-pointer px-0 text-[11px]"
      {...props}
    />
  );
}

/** The line under the picks: a sentence with an action beside it. */
export function PickLine({
  children,
  strong = false,
}: {
  children: React.ReactNode;
  /** Something is in the way. */
  strong?: boolean;
}) {
  return (
    <p
      className={cn(
        "flex max-w-160 flex-wrap items-center gap-x-2 text-[11px] text-pretty",
        strong ? "text-foreground" : "text-muted-foreground",
      )}
    >
      {children}
    </p>
  );
}
