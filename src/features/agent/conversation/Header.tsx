import {
  CaretDownIcon,
  CubeIcon,
  DotsThreeIcon,
  EyeIcon,
  GitBranchIcon,
  type Icon,
  SidebarSimpleIcon,
  SparkleIcon,
} from "@phosphor-icons/react";
import { type ReactNode, useState } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { ElapsedTime } from "@/components/elapsed-time";
import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAgentNumber } from "@/features/agent/agentNumber";
import type { SessionSummary } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { useAskedName } from "@/features/agent/store/use-asked";
import { agentShown, sessionLabel } from "@/features/agent/words/copy";
import { rowStatus } from "@/features/agent/words/status";
import { CreateLocalIssueDialog } from "@/features/issues/CreateLocalIssueDialog";
import { useCloseSettled } from "@/features/repository/publish-confirm";
import { formatUsd } from "@/lib/ai/cost";
import { clipTitle, clipTitleFromText } from "@/lib/clip-title";
import { usePrAuditByBranch } from "@/lib/pulls/audit";
import { cn } from "@/lib/utils";
import { PrAuditChip } from "./PrAuditChip";
import { SessionOpenMenu } from "./SessionOpenMenu";
import { type EndAction, useEndActions } from "./use-end-actions";

function Chip({
  icon: ChipIcon,
  children,
  shrinks = false,
}: {
  icon?: Icon;
  children: ReactNode;
  shrinks?: boolean;
}) {
  return (
    <span
      className={cn(
        "flex items-center gap-1 whitespace-nowrap",
        shrinks ? "min-w-0 shrink-4" : "shrink-0",
      )}
    >
      {ChipIcon && <ChipIcon aria-hidden className="size-3 shrink-0" />}
      {children}
    </span>
  );
}

function Status({ summary }: { summary: SessionSummary }) {
  const { id, phase, since, approvals, questions } = summary;
  const busy = useAgentStore((s) => s.busy[id]);
  const request = useAgentStore((s) =>
    s.open[id]?.requests.find(({ type }) => type === "approval"),
  );
  const asked = useAskedName(id);
  const {
    icon: StatusIcon,
    weight,
    tone,
    note,
    spin,
  } = rowStatus(summary, { busy, request, asked });
  const works =
    phase !== "idle" && approvals + questions === 0 && !asked && !busy;
  return (
    <span className={cn("flex min-w-0 items-center gap-1", tone)}>
      <StatusIcon
        aria-hidden
        weight={weight}
        className={cn(
          "size-3 shrink-0",
          spin && "animate-spin motion-reduce:animate-none",
        )}
      />
      <span onMouseEnter={clipTitleFromText} className="min-w-0 truncate">
        {note}
        {works && since !== undefined && (
          <>
            {", "}
            <ElapsedTime since={since} />
          </>
        )}
      </span>
    </span>
  );
}

function Chips({
  summary,
  repoPath,
}: {
  summary: SessionSummary;
  repoPath: string;
}) {
  const { id, workspace, workingAgent, model, isolation, costUsd, kept } =
    summary;
  const number = useAgentNumber(id);
  const audit = usePrAuditByBranch(repoPath, kept).get(workspace.branch);
  const hasBranch = workspace.mode === "worktree";
  return (
    <div className="flex items-center gap-3 overflow-hidden text-[11px] leading-4 text-muted-foreground">
      <Status summary={summary} />
      {hasBranch ? (
        <Chip icon={GitBranchIcon} shrinks>
          <span onMouseEnter={clipTitleFromText} className="min-w-0 truncate">
            {workspace.branch}
          </span>
        </Chip>
      ) : (
        <Chip icon={SparkleIcon} shrinks>
          <span onMouseEnter={clipTitleFromText} className="min-w-0 truncate">
            {/* The model is the next turn's. */}
            {[agentShown(summary), !workingAgent && model]
              .filter(Boolean)
              .join(" ")}
          </span>
        </Chip>
      )}
      {workspace.mode === "none" && (
        <Chip icon={EyeIcon}>Read only so far</Chip>
      )}
      {isolation === "container" && <Chip icon={CubeIcon}>Container</Chip>}
      {audit && <PrAuditChip audit={audit} />}
      {costUsd !== undefined && costUsd > 0 && (
        <Chip>
          <span className="tabular-nums">{formatUsd(costUsd)}</span>
        </Chip>
      )}
      {number !== undefined && (
        <Chip>
          <span className="tabular-nums">{`#${number}`}</span>
        </Chip>
      )}
    </div>
  );
}

/** Once the menu knows its items, or the arrow keys would begin above them, and before it
 *  takes the focus itself. */
const takeFocus = (item: HTMLElement | null) =>
  queueMicrotask(() => item?.focus({ preventScroll: true }));

/** A menu whose items run once it has closed, so a prompt they open keeps its focus.
 *  `landOn` = the item a shortcut opened it on. */
function ActionMenu({
  trigger,
  items,
  landOn = null,
  onLanded,
}: {
  trigger: ReactNode;
  items: Pick<EndAction, "label" | "run" | "hold" | "destructive">[];
  landOn?: string | null;
  onLanded?: () => void;
}) {
  const [isPressed, setIsPressed] = useState(false);
  const open = isPressed || landOn !== null;
  const setOpen = (next: boolean) => {
    setIsPressed(next);
    if (!next) onLanded?.();
  };
  const { onOpenChangeComplete, waitClosed } = useCloseSettled(open);
  return (
    <DropdownMenu
      open={open}
      onOpenChange={setOpen}
      onOpenChangeComplete={onOpenChangeComplete}
    >
      {trigger}
      <DropdownMenuContent align="end" className="w-auto min-w-44">
        {items.map(({ label, run, hold, destructive }) => (
          <DropdownMenuItem
            key={label}
            ref={label === landOn ? takeFocus : undefined}
            variant={destructive ? "destructive" : "default"}
            disabled={hold !== null}
            className={MENU_HELD_ROW_CLASS}
            onClick={() => void waitClosed().then(run)}
          >
            {hold ? `${label} (${hold.short})` : label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type Landing = Pick<Parameters<typeof ActionMenu>[0], "landOn" | "onLanded">;

function ActionButton({ action, ...landing }: { action: EndAction } & Landing) {
  const { label, icon: ActionIcon, variant, hold, run, choices } = action;
  const held = { disabled: hold !== null, reason: hold?.long };
  if (choices)
    return (
      <ActionMenu
        {...landing}
        items={choices.map((one) => ({ ...one, hold: null }))}
        trigger={
          <DropdownMenuTrigger
            render={
              <DisabledReasonButton size="sm" variant={variant} {...held} />
            }
          >
            {label}
            <CaretDownIcon aria-hidden className="size-3 opacity-60" />
          </DropdownMenuTrigger>
        }
      />
    );
  return (
    <DisabledReasonButton size="sm" variant={variant} {...held} onClick={run}>
      {label === "Copy" && <ActionIcon aria-hidden />}
      {label}
    </DisabledReasonButton>
  );
}

const asItems = (actions: EndAction[]) =>
  actions.flatMap(({ choices, ...action }) =>
    choices
      ? choices.map((choice) => ({
          ...choice,
          label:
            action.label === "Create issue"
              ? `Create ${choice.label.replace("Local", "local")}`
              : choice.label,
          hold: action.hold,
        }))
      : [action],
  );

/** What the session is, how it is doing, and how to end it. */
export function Header({
  repoPath,
  summary,
  narrow,
  onShowPanel,
}: {
  repoPath: string;
  summary: SessionSummary;
  /** Folds every action but Open into one menu. */
  narrow: boolean;
  /** Absent while the panel shows, or can't. */
  onShowPanel?: () => void;
}) {
  const { kept, workspace, isolation } = summary;
  const [landOn, setLandOn] = useState<string | null>(null);
  const { actions, stopAction, issueDraft, setIssueDraft } = useEndActions(
    repoPath,
    summary,
    setLandOn,
  );
  const landing = { landOn, onLanded: () => setLandOn(null) };
  const label = sessionLabel(summary);
  return (
    <header className="flex shrink-0 items-start gap-3 border-b px-3.5 py-2.25">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <h1
          dir="auto"
          onMouseEnter={clipTitle(label)}
          className="truncate text-[13px] leading-4.5 font-bold"
        >
          {label}
        </h1>
        <Chips summary={summary} repoPath={repoPath} />
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {workspace.mode === "worktree" && !kept && (
          <SessionOpenMenu
            worktreePath={workspace.path}
            isolation={isolation === "container" ? "container" : "worktree"}
          />
        )}
        {narrow ? (
          <ActionMenu
            {...landing}
            items={asItems(stopAction ? [stopAction, ...actions] : actions)}
            trigger={
              <DropdownMenuTrigger
                render={
                  <Button
                    size="icon-sm"
                    variant="outline"
                    aria-label="More actions"
                    title="More actions"
                  />
                }
              >
                <DotsThreeIcon weight="bold" />
              </DropdownMenuTrigger>
            }
          />
        ) : (
          actions.map((action) => (
            <ActionButton
              key={action.label}
              action={action}
              {...(action.label === "Keep" && landing)}
            />
          ))
        )}
        {onShowPanel && (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Show panel"
            title="Show panel"
            onClick={onShowPanel}
          >
            <SidebarSimpleIcon className="-scale-x-100" />
          </Button>
        )}
      </div>
      <CreateLocalIssueDialog
        repoPath={repoPath}
        open={issueDraft !== null}
        onOpenChange={(open) => {
          if (!open) setIssueDraft(null);
        }}
        initialDraft={issueDraft ?? undefined}
      />
    </header>
  );
}
