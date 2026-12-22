import { DotsThreeIcon, GearIcon, QuestionIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useHiddenTriggerFocus } from "@/features/diff/use-hidden-trigger-focus";
import { dropHeldActivation } from "@/features/repo-tabs/strip-focus";
import { useUpdateCheck } from "@/features/updates/useUpdateCheck";
import {
  bindingToAriaKeyshortcuts,
  formatBinding,
} from "@/lib/hotkeys/binding";
import { useEffectiveBindings } from "@/lib/hotkeys/hotkeys";
import { useUiStore } from "@/lib/stores/ui";
import { cn } from "@/lib/utils";

function UpdateDot() {
  return (
    <span
      aria-hidden
      className="absolute top-1 right-1 size-1.5 rounded-full bg-primary ring-2 ring-background animate-in fade-in motion-reduce:animate-none"
    />
  );
}

function MenuRow({
  label,
  binding,
  onPick,
}: {
  label: string;
  /** The action's effective binding (null = unbound). */
  binding: string | null;
  onPick: () => void;
}) {
  return (
    <DropdownMenuItem
      onClick={onPick}
      onKeyDown={dropHeldActivation}
      aria-keyshortcuts={
        binding === null ? undefined : bindingToAriaKeyshortcuts(binding)
      }
    >
      {label}
      {binding !== null && (
        <DropdownMenuShortcut aria-hidden>
          {formatBinding(binding)}
        </DropdownMenuShortcut>
      )}
    </DropdownMenuItem>
  );
}

/**
 * The repo header's last two flex items: User guide and Settings as buttons
 * from 64rem of header content, one menu button below it. Each collapses in
 * flow, its negative margin taking back the row's gap on its side. The vendored
 * `transition-all` would keep a hidden button tabbable while it animates the
 * inherited visibility, hence `transition-colors`.
 */
export function HeaderHelpSettings() {
  const openSettings = useUiStore((s) => s.openSettings);
  const openHelp = useUiStore((s) => s.openHelp);
  const updateAvailable = Boolean(useUpdateCheck().data);
  const bindings = useEffectiveBindings();
  const helpBinding = bindings.get("show-help") ?? null;
  const [menuOpen, setMenuOpen] = useState(false);
  // Whichever side hides, focus lands on the control that replaced it.
  const { wrapRef: pairWrapRef, controlsRef: menuButtonRef } =
    useHiddenTriggerFocus({ open: false, close: () => undefined });
  const {
    wrapRef: menuWrapRef,
    controlsRef: settingsButtonRef,
    returnFocusIfTriggerHidden,
  } = useHiddenTriggerFocus({
    open: menuOpen,
    close: () => setMenuOpen(false),
  });
  const settingsLabel = updateAvailable
    ? "Settings — update available"
    : "Settings";

  return (
    <>
      <span
        ref={pairWrapRef}
        className="flex items-center gap-2 @max-5xl/repo-header:invisible @max-5xl/repo-header:-ms-1 @max-5xl/repo-header:size-0 @max-5xl/repo-header:overflow-hidden"
      >
        <Button
          variant="ghost"
          size="icon-sm"
          className="transition-colors"
          aria-label="User guide"
          title={
            helpBinding === null
              ? "User guide"
              : `User guide (${formatBinding(helpBinding)})`
          }
          onClick={openHelp}
        >
          <QuestionIcon />
        </Button>
        <Button
          ref={(el) => {
            settingsButtonRef.current = el;
          }}
          variant="ghost"
          size="icon-sm"
          className="relative transition-colors"
          aria-label={settingsLabel}
          title={settingsLabel}
          onClick={() => openSettings()}
        >
          <GearIcon />
          {updateAvailable && <UpdateDot />}
        </Button>
      </span>
      <span
        ref={menuWrapRef}
        className="flex @5xl/repo-header:invisible @5xl/repo-header:-ms-2 @5xl/repo-header:size-0 @5xl/repo-header:overflow-hidden"
      >
        <DropdownMenu
          open={menuOpen}
          onOpenChange={(open) => {
            setMenuOpen(open);
            if (!open) returnFocusIfTriggerHidden();
          }}
        >
          <DropdownMenuTrigger
            render={
              <Button
                ref={(el) => {
                  menuButtonRef.current = el;
                }}
                variant="ghost"
                size="icon-sm"
                className="relative transition-colors"
                title={
                  updateAvailable
                    ? "Help and settings — update available"
                    : "Help and settings"
                }
              >
                <DotsThreeIcon />
                {updateAvailable && <UpdateDot />}
              </Button>
            }
          />
          {/* The vendored popup pins its width to the anchor and clips
              sideways overflow, so a long rebound shortcut would be cut. */}
          <DropdownMenuContent
            align="end"
            className={cn(
              "w-auto max-w-(--available-width)",
              updateAvailable ? "min-w-72" : "min-w-56",
            )}
          >
            <MenuRow
              label="User guide"
              binding={helpBinding}
              onPick={openHelp}
            />
            <MenuRow
              label={settingsLabel}
              binding={bindings.get("open-settings") ?? null}
              onPick={() => openSettings()}
            />
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    </>
  );
}
