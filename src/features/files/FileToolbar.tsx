import { DotsThreeIcon, MagnifyingGlassIcon } from "@phosphor-icons/react";
import { type KeyboardEvent, useRef, useState } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { workingFilePath } from "@/features/repository/open-changed-file";
import { clipTitleFromText } from "@/lib/clip-title";
import { copyText } from "@/lib/clipboard";
import { eventToBinding, isWindows } from "@/lib/hotkeys/binding";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { useDisabledReason } from "@/lib/use-disabled-reason";
import type { FileOpens } from "./FileStates";
import { digitsOf } from "./line-positions";

/** The two sides of a picture that is written as text. */
export type SvgSide = "raw" | "preview";

/** A control that can be held: null while it works, else the sentence that says why not. */
export type HeldReason = string | null;

const NOT_ON_DISK = "This file isn't in your working tree.";
const NOT_ON_DISK_LABEL = " (not in your working tree)";

/** A sentence as the end of a menu item's label, since a held item can't carry a tooltip. */
const inLabel = (reason: HeldReason) =>
  reason === null ? "" : ` (${reason.replace(/\.$/, "")})`;

function LineField({
  value,
  total,
  held,
  onType,
  onGo,
}: {
  value: string;
  total: string;
  held: HeldReason;
  onType: (digits: string) => void;
  onGo: () => void;
}) {
  const { blockedReason, reasonId, wrapperTitle, describedBy } =
    useDisabledReason({ disabled: held !== null, reason: held });
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (eventToBinding(e) !== "enter") return;
    e.preventDefault();
    if (!e.repeat && held === null) onGo();
  };
  return (
    <span
      className="flex shrink-0 items-center gap-2 text-muted-foreground"
      title={wrapperTitle}
    >
      <span aria-hidden>Line</span>
      <Input
        aria-label="Go to line"
        aria-describedby={describedBy}
        aria-disabled={held !== null || undefined}
        readOnly={held !== null}
        inputMode="numeric"
        autoComplete="off"
        value={value}
        onChange={(e) => onType(digitsOf(e.target.value))}
        onKeyDown={onKeyDown}
        className="h-7 w-18 px-2 text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:focus-visible:opacity-100"
      />
      <span className="whitespace-nowrap">of {total}</span>
      {blockedReason ? (
        <span id={reasonId} className="sr-only">
          {blockedReason}
        </span>
      ) : null}
    </span>
  );
}

function SvgSideSwitch({
  side,
  onChange,
}: {
  side: SvgSide;
  onChange: (side: SvgSide) => void;
}) {
  return (
    <ButtonGroup aria-label="SVG view" className="shrink-0">
      <Button
        type="button"
        variant={side === "raw" ? "secondary" : "ghost"}
        size="xs"
        aria-pressed={side === "raw"}
        className="focus-visible:relative focus-visible:z-10"
        onClick={() => onChange("raw")}
      >
        Raw
      </Button>
      <Button
        type="button"
        variant={side === "preview" ? "secondary" : "ghost"}
        size="xs"
        aria-pressed={side === "preview"}
        className="border-l-0 focus-visible:relative focus-visible:z-10"
        onClick={() => onChange("preview")}
      >
        Preview
      </Button>
    </ButtonGroup>
  );
}

export function FileToolbar({
  repoPath,
  path,
  lineText,
  lineTotal,
  lineHeld,
  onLineText,
  onGoToLine,
  note,
  svgSide,
  onSvgSide,
  findHeld,
  findKeys,
  history,
  blameHeld,
  onBlame,
  onHistory,
  workingTree,
  opens,
  hasFile,
  onCopyFile,
  copyHeld,
}: {
  repoPath: string;
  path: string;
  lineText: string;
  lineTotal: string;
  lineHeld: HeldReason;
  onLineText: (digits: string) => void;
  onGoToLine: () => void;
  /** What just happened to the marked line; empty most of the time. */
  note: string | null;
  /** Null for everything but an SVG. */
  svgSide: SvgSide | null;
  onSvgSide: (side: SvgSide) => void;
  findHeld: HeldReason;
  /** The keys that open find, as written on this system; null when there are none. */
  findKeys: string | null;
  /** Whether git has a history of the file. */
  history: boolean;
  blameHeld: HeldReason;
  onBlame: () => void;
  onHistory: () => void;
  /** Whether the working tree was asked for: only then is there a file to open. */
  workingTree: boolean;
  /** What opens the file, and whether it may now. */
  opens: FileOpens & { held: boolean };
  /** False for what no program opens as a file: a link, a folder, a submodule. */
  hasFile: boolean;
  onCopyFile: () => void;
  /** The words after "Copy file" while it is held. */
  copyHeld: string | null;
}) {
  const foldable = useRef<HTMLSpanElement>(null);
  // Read as the menu opens: whether the narrow row put its three buttons away.
  const [folded, setFolded] = useState(false);
  const onMenuOpen = (open: boolean) => {
    if (!open || !foldable.current) return;
    setFolded(getComputedStyle(foldable.current).visibility === "hidden");
  };
  const editor = workingTree && hasFile ? opens.editor : null;
  const openHeld = opens.held ? NOT_ON_DISK : null;
  const held = (reason: string | null) => ({
    className: MENU_HELD_ROW_CLASS,
    disabled: reason !== null,
  });
  return (
    <div className="flex shrink-0 items-center gap-1.5 border-b px-3 py-1.5">
      <LineField
        value={lineText}
        total={lineTotal}
        held={lineHeld}
        onType={onLineText}
        onGo={onGoToLine}
      />
      <span
        className="min-w-0 flex-1 truncate text-muted-foreground"
        onMouseEnter={clipTitleFromText}
      >
        {note}
      </span>
      {svgSide === null ? null : (
        <SvgSideSwitch side={svgSide} onChange={onSvgSide} />
      )}
      <DisabledReasonButton
        type="button"
        variant="outline"
        size="icon-sm"
        aria-label="Find in this file"
        title={`Find in this file${findKeys ? ` (${findKeys})` : ""}`}
        disabled={findHeld !== null}
        reason={findHeld}
        onClick={() => dispatchAction("find-in-page")}
      >
        <MagnifyingGlassIcon className="size-3.5" />
      </DisabledReasonButton>
      {history || editor ? (
        // Folded, it stays in flow at no size: WebKit on macOS keeps the row's old width when a
        // child returns from `absolute` or `hidden`.
        <span
          ref={foldable}
          className="invisible -me-1.5 flex size-0 items-center gap-1.5 overflow-hidden @min-[54rem]/file-view:visible @min-[54rem]/file-view:me-0 @min-[54rem]/file-view:size-auto @min-[54rem]/file-view:overflow-visible"
        >
          {history ? (
            <>
              <DisabledReasonButton
                type="button"
                variant="outline"
                size="sm"
                className="transition-none"
                disabled={blameHeld !== null}
                reason={blameHeld}
                onClick={onBlame}
              >
                Blame…
              </DisabledReasonButton>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="transition-none"
                onClick={onHistory}
              >
                File history…
              </Button>
            </>
          ) : null}
          {editor ? (
            <DisabledReasonButton
              type="button"
              variant="outline"
              size="sm"
              className="gap-[1ch] transition-none"
              disabled={openHeld !== null}
              reason={openHeld}
              onClick={editor.open}
            >
              Open in{" "}
              <span
                className="max-w-40 truncate"
                onMouseEnter={clipTitleFromText}
              >
                {editor.name}
              </span>
            </DisabledReasonButton>
          ) : null}
        </span>
      ) : null}
      <DropdownMenu onOpenChange={onMenuOpen}>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              aria-label="More actions"
              title="More actions"
            />
          }
        >
          <DotsThreeIcon className="size-4" weight="bold" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-auto max-w-(--available-width) min-w-56"
        >
          {folded ? (
            <>
              {history ? (
                <>
                  <DropdownMenuItem {...held(blameHeld)} onClick={onBlame}>
                    Blame…{inLabel(blameHeld)}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={onHistory}>
                    File history…
                  </DropdownMenuItem>
                </>
              ) : null}
              {editor ? (
                <DropdownMenuItem {...held(openHeld)} onClick={editor.open}>
                  Open in {editor.name}
                  {opens.held ? NOT_ON_DISK_LABEL : ""}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuSeparator />
            </>
          ) : null}
          <DropdownMenuItem {...held(copyHeld)} onClick={onCopyFile}>
            Copy file{copyHeld === null ? "" : ` (${copyHeld})`}
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() =>
              copyText(
                workingFilePath(repoPath, path, isWindows),
                "Path copied",
              )
            }
          >
            Copy file path
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() => copyText(path, "Relative path copied")}
          >
            Copy relative file path
          </DropdownMenuItem>
          {workingTree ? (
            <>
              <DropdownMenuSeparator />
              {(
                [
                  ["Show in Explorer", opens.reveal],
                  ...(hasFile
                    ? [["Open with default program", opens.openDefault]]
                    : []),
                ] as [string, () => void][]
              ).map(([label, onClick]) => (
                <DropdownMenuItem
                  key={label}
                  {...held(openHeld)}
                  onClick={onClick}
                >
                  {label}
                  {opens.held ? NOT_ON_DISK_LABEL : ""}
                </DropdownMenuItem>
              ))}
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
