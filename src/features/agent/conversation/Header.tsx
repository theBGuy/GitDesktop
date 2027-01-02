import {
  CaretDownIcon,
  CubeIcon,
  DotsThreeIcon,
  EyeIcon,
  GitBranchIcon,
  type Icon,
  PencilSimpleIcon,
  SidebarSimpleIcon,
  SparkleIcon,
} from "@phosphor-icons/react";
import { type ReactNode, useRef, useState } from "react";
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
import type { PrAudit } from "@/lib/pulls/audit";
import { useUiStore } from "@/lib/stores/ui";
import { cn } from "@/lib/utils";
import { PrAuditChip } from "./PrAuditChip";
import { SessionOpenMenu } from "./SessionOpenMenu";
import { type EndAction, useEndActions } from "./use-end-actions";
import { useCutControls, WHOLE_ATTR } from "./whole";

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
        // Never below its icon: what stands close to it would cover that.
        shrinks ? "min-w-3 shrink-4" : "shrink-0",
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
    <span className={cn("flex min-w-3 items-center gap-1", tone)}>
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
  audit,
  rename,
  openPull,
}: {
  summary: SessionSummary;
  /** The pull request on its branch. */
  audit: PrAudit | undefined;
  /** Null for a branch whose name is the app's. */
  rename: EndAction | null;
  /** Null without a pull request to open. */
  openPull: EndAction | null;
}) {
  const { id, workspace, workingAgent, model, isolation, costUsd } = summary;
  const number = useAgentNumber(id);
  const hasBranch = workspace.mode === "worktree";
  const rowRef = useRef<HTMLDivElement>(null);
  const cut = useCutControls(rowRef).split(" ");
  return (
    <div
      ref={rowRef}
      // The padding is what shows of a focus ring.
      className="-my-0.5 flex items-center gap-3 overflow-hidden py-0.5 text-[11px] leading-4 text-muted-foreground"
    >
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
      {rename && (
        <span
          {...{ [WHOLE_ATTR]: "rename" }}
          inert={cut.includes("rename")}
          // Close to the name it changes.
          className="relative -ms-2 inline-flex shrink-0"
        >
          <DisabledReasonButton
            variant="ghost"
            size="icon-xs"
            className="-my-px h-4.5 w-5"
            aria-label={rename.label}
            title={rename.label}
            disabled={rename.hold !== null}
            reason={rename.hold?.long}
            onClick={rename.run}
          >
            <PencilSimpleIcon />
          </DisabledReasonButton>
        </span>
      )}
      {workspace.mode === "none" && (
        <Chip icon={EyeIcon}>Read only so far</Chip>
      )}
      {isolation === "container" && <Chip icon={CubeIcon}>Container</Chip>}
      {audit && (
        <span
          // Plain text can be read while it is cut off.
          {...(openPull && { [WHOLE_ATTR]: "pull" })}
          inert={cut.includes("pull")}
          className="inline-flex shrink-0"
        >
          <PrAuditChip audit={audit} open={openPull} />
        </span>
      )}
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

/** A menu whose items run once it has closed, so a prompt they open keeps its focus, and only
 *  in the repository they were picked in: what they run reads the open one. `landOn` = the item a
 *  shortcut opened it on. */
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
  // Picked once per opening: an item that becomes free meanwhile takes no focus.
  const [landsOn, setLandsOn] = useState(landOn);
  if ((landsOn === null) !== (landOn === null)) setLandsOn(landOn);
  const setOpen = (next: boolean) => {
    setIsPressed(next);
    if (!next) onLanded?.();
  };
  const { onOpenChangeComplete, waitClosed } = useCloseSettled(open);
  const runOnceClosed = async (run: () => void) => {
    const { repoPath } = useUiStore.getState();
    await waitClosed();
    if (useUiStore.getState().repoPath === repoPath) run();
  };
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
            ref={label === landsOn ? takeFocus : undefined}
            variant={destructive ? "destructive" : "default"}
            disabled={hold !== null}
            className={MENU_HELD_ROW_CLASS}
            onClick={() => void runOnceClosed(run)}
          >
            {hold ? `${label} (${hold.short})` : label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The choices of an action, which a hold on all of it holds too. */
const asItems = (
  choices: NonNullable<EndAction["choices"]>,
  hold: EndAction["hold"] = null,
) => choices.map((one) => ({ ...one, hold: hold ?? one.hold ?? null }));

const firstFree = (items: ReturnType<typeof asItems>) =>
  items.find(({ hold }) => hold === null)?.label ?? null;

type Landing = Pick<Parameters<typeof ActionMenu>[0], "landOn" | "onLanded">;

function ActionButton({
  action,
  isAsked,
  onLanded,
}: {
  action: EndAction;
  /** A shortcut asks for its choices. */
  isAsked: boolean;
} & Pick<Landing, "onLanded">) {
  const { label, icon: ActionIcon, variant, hold, run, choices } = action;
  const held = { disabled: hold !== null, reason: hold?.long };
  if (choices) {
    // A menu can be open when the hold comes.
    const items = asItems(choices, hold);
    return (
      <ActionMenu
        landOn={isAsked ? firstFree(items) : null}
        onLanded={onLanded}
        items={items}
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
  }
  return (
    <DisabledReasonButton size="sm" variant={variant} {...held} onClick={run}>
      {label === "Copy" && <ActionIcon aria-hidden />}
      {label}
    </DisabledReasonButton>
  );
}

/** The same in the narrow menu, where no button says what the choices are of. */
const inMenu = ({ choices, ...action }: EndAction) =>
  choices
    ? asItems(choices, action.hold).map((choice) => ({
        ...choice,
        label: `Create ${choice.label.replace(/^(Local|Remote)/, (word) => word.toLowerCase())}`,
      }))
    : [action];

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
  /** The label of the action whose choices a shortcut asked for. */
  const [asked, setAsked] = useState<string | null>(null);
  const {
    actions,
    stopAction,
    audit,
    rename,
    openPull,
    issueDraft,
    setIssueDraft,
  } = useEndActions(repoPath, summary, setAsked);
  const onLanded = () => setAsked(null);
  const askedFor = actions.find((action) => action.label === asked);
  // Its button went with the menu open, or is held: one that is back opens nothing by itself.
  if (asked !== null && (!askedFor || askedFor.hold !== null)) setAsked(null);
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
        <Chips
          summary={summary}
          audit={audit}
          rename={rename}
          openPull={openPull}
        />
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
            // The chips' own two last: their row may have no room for them.
            items={[stopAction, ...actions, rename, openPull]
              .filter((one) => one !== null)
              .flatMap(inMenu)}
            landOn={askedFor ? firstFree(inMenu(askedFor)) : null}
            onLanded={onLanded}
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
              key={action.key ?? action.label}
              action={action}
              isAsked={action === askedFor}
              onLanded={onLanded}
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
