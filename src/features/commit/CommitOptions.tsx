import { CaretDownIcon, WarningIcon } from "@phosphor-icons/react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { CommitOptionsRead } from "@/lib/commit-options/queries";
import { HotkeyAction } from "@/lib/hotkeys/HotkeyAction";
import { cn } from "@/lib/utils";
import type { CommitOptionsControl } from "./commit-options";
import { attemptsPush, pushSkipReason } from "./push-after-commit";
import { usePushPlan } from "./push-facts";

const LABEL = "Commit options";

/** Why the remembered items hold, by what their read answered. */
const READ_HOLD: Record<CommitOptionsRead["status"], string | null> = {
  pending: "still reading it",
  failed: "couldn't read it",
  ready: null,
};

/** A held item's reason rides its label: a disabled menu item carries no
 *  tooltip. */
const heldLabel = (label: string, reason: string | null) =>
  reason === null ? label : `${label} (${reason})`;

/** The caret at Commit's right end and its menu. `size` is Commit's own. It
 *  holds only while a commit runs, so the options can be set before Commit can
 *  be pressed. */
export function CommitOptionsMenu({
  options,
  size,
}: {
  options: CommitOptionsControl;
  size: "sm" | "default";
}) {
  const runHold = options.running ? "a commit is running" : null;
  const savedHold = runHold ?? READ_HOLD[options.read];
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) options.retryRead();
      }}
    >
      <DropdownMenuTrigger
        render={
          <DisabledReasonButton
            size={size === "sm" ? "icon-sm" : "icon"}
            // Both borders are transparent, so overlapping one pixel leaves a
            // one-pixel gap between the two fills.
            wrapperClassName="-ml-px"
            className="w-6"
            aria-label={LABEL}
            title={LABEL}
            disabled={options.running}
            reason="A commit is running"
          />
        }
      >
        <CaretDownIcon className="size-3" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-auto min-w-56 max-w-(--available-width)"
      >
        <DropdownMenuCheckboxItem
          className={MENU_HELD_ROW_CLASS}
          checked={options.skipHooks}
          disabled={runHold !== null}
          onCheckedChange={options.setSkipHooks}
        >
          {heldLabel("Skip pre-commit and commit-msg hooks", runHold)}
        </DropdownMenuCheckboxItem>
        <DropdownMenuCheckboxItem
          className={MENU_HELD_ROW_CLASS}
          checked={options.signoff}
          disabled={savedHold !== null}
          onCheckedChange={(on) => void options.setSignoff(on)}
        >
          {heldLabel("Add Signed-off-by", savedHold)}
        </DropdownMenuCheckboxItem>
        <DropdownMenuSeparator />
        <PushAfterCommitItem options={options} hold={savedHold} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Its own component so that, with the option off, the plan's reads run only while
 *  the menu is open. A push that can't follow the next commit is named, never held:
 *  the setting is the repository's, not this branch's. */
function PushAfterCommitItem({
  options,
  hold,
}: {
  options: CommitOptionsControl;
  hold: string | null;
}) {
  const plan = usePushPlan(options.pushSubject, true);
  return (
    <DropdownMenuCheckboxItem
      // A branch name in the reason has no break of its own.
      className={cn(MENU_HELD_ROW_CLASS, "wrap-anywhere")}
      checked={options.pushAfterCommit}
      disabled={hold !== null}
      onCheckedChange={(on) => void options.setPushAfterCommit(on)}
    >
      {heldLabel("Push after commit", hold ?? pushSkipReason(plan))}
    </DropdownMenuCheckboxItem>
  );
}

/** What the next commit will do, one entry per option that is on. A failed read
 *  takes the remembered options' place: they act as off, which nobody chose. */
function lineParts(options: CommitOptionsControl) {
  const parts: { key: string; text: string; warning?: boolean }[] = [];
  if (options.skipHooks)
    parts.push({ key: "hooks", text: "Skipping hooks", warning: true });
  if (options.signoff) parts.push({ key: "signoff", text: "Signed off" });
  const { pushPlan } = options;
  if (pushPlan !== null && attemptsPush(pushPlan))
    parts.push({
      key: "push",
      text:
        pushPlan.target === null
          ? "Then push"
          : `Then push to ${pushPlan.target}`,
    });
  if (options.read === "failed")
    parts.push({
      key: "unread",
      text: "Couldn't read this repository's commit options, so sign-off and push after commit are off.",
    });
  return parts;
}

/** Whether {@link CommitOptionsLine} renders, for Commit's `aria-describedby`. */
export const hasOptionsLine = (options: CommitOptionsControl) =>
  lineParts(options).length > 0;

export function CommitOptionsLine({
  id,
  options,
  className,
}: {
  id: string;
  options: CommitOptionsControl;
  className?: string;
}) {
  const parts = lineParts(options);
  if (parts.length === 0) return null;
  return (
    <div
      id={id}
      className={cn(
        "flex flex-wrap gap-x-1.5 text-xs text-muted-foreground",
        className,
      )}
    >
      {parts.map(({ key, text, warning }, i) => (
        // Text and separator share one inline flow, so the separator ends the
        // part's last row and a wrapped part starts with its own text.
        <span key={key} className="min-w-0 wrap-anywhere">
          <span className={cn(warning && "text-warning")}>
            {warning && (
              <WarningIcon
                className="relative -top-px me-1 inline size-3.5 align-text-bottom"
                aria-hidden
              />
            )}
            {text}
          </span>
          {i < parts.length - 1 && (
            <>
              {/* Commit's description reads this line as one string. */}
              <span className="sr-only">, </span>
              <span aria-hidden className="ms-1.5">
                ·
              </span>
            </>
          )}
        </span>
      ))}
    </div>
  );
}

/** The palette's toggles. The dialog mounts it twice: at page level, for every
 *  tab, and inside its content, since a page-level entry is inert under the
 *  dialog's own modal. */
export function CommitOptionHotkeys({
  options,
  enabled = true,
}: {
  options: CommitOptionsControl;
  enabled?: boolean;
}) {
  const free = enabled && !options.running;
  return (
    <>
      <HotkeyAction
        id="toggle-commit-skip-hooks"
        run={options.toggleSkipHooks}
        enabled={free}
      />
      <HotkeyAction
        id="toggle-commit-signoff"
        run={options.toggleSignoff}
        enabled={free && options.read === "ready"}
      />
      <HotkeyAction
        id="toggle-push-after-commit"
        run={options.togglePushAfterCommit}
        enabled={free && options.read === "ready"}
      />
    </>
  );
}
