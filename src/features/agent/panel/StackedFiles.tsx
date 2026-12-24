import { TreeViewIcon, XIcon } from "@phosphor-icons/react";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useRef,
} from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { Button } from "@/components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupText,
} from "@/components/ui/input-group";
import type { DetailRailFilter } from "@/components/use-file-list-filter";
import { focusIsLost } from "@/lib/focus-lost";
import { hasChordModifier } from "@/lib/hotkeys/binding";
import { useToggleFileListViewMode } from "@/lib/settings/file-list-view-mode";
import { cn, PLACEHOLDER_FADE } from "@/lib/utils";

const ROWS = "[data-path], [data-tree-dir]";
const byPath = (path: string) => `[data-path="${CSS.escape(path)}"]`;

/** The file list above the diff. It has no rail there, so it does itself what a rail does
 *  for one: the field, the report that it shows, and focus when a row leaves. */
export function StackedFiles({
  filter,
  fieldRef,
  fieldShown,
  onHideField,
  fallback,
  stale,
  children,
}: {
  filter: DetailRailFilter;
  fieldRef: RefObject<HTMLInputElement | null>;
  fieldShown: boolean;
  onHideField: () => void;
  /** Takes focus when neither a row nor the field can. */
  fallback: () => HTMLElement | null;
  stale: boolean;
  children: ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const toggleMode = useToggleFileListViewMode();
  const { reportShown, tree } = filter;
  useLayoutEffect(() => {
    reportShown(true);
    return () => reportShown(false);
  }, [reportShown]);

  const held = useRef<{ row: Element; at: number } | null>(null);
  useLayoutEffect(() => {
    if (!held.current) return;
    const rows = [...(list.current?.querySelectorAll(ROWS) ?? [])];
    const at = rows.indexOf(held.current.row);
    if (at !== -1) {
      held.current.at = at;
      return;
    }
    const was = held.current.at;
    held.current = null;
    if (!focusIsLost()) return;
    const next = rows[Math.min(was, rows.length - 1)];
    landFocus(next ?? fieldRef.current ?? fallback());
  });

  const focusRow = (path: string) =>
    list.current?.querySelector<HTMLElement>(byPath(path))?.focus();
  const onFieldKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (hasChordModifier(e) || e.nativeEvent.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      if (filter.text === "") onHideField();
      else filter.setText("");
      return;
    }
    if (e.key !== "Enter" && (e.key !== "ArrowDown" || e.shiftKey)) return;
    const { firstPath, openRowPath, settled } = filter;
    const path = e.key === "Enter" ? firstPath : (openRowPath ?? firstPath);
    if (e.repeat || !settled || path === null) return;
    e.preventDefault();
    if (path !== openRowPath) filter.onPick(path);
    focusRow(path);
  };
  const clear = () => {
    filter.setText("");
    fieldRef.current?.focus();
  };
  const nothingMatches = filter.active && filter.matchCount === 0;
  return (
    <>
      {fieldShown || filter.text !== "" ? (
        <div className="flex shrink-0 items-center gap-1 border-b px-1 py-1">
          <InputGroup className="h-7 flex-1">
            <InputGroupInput
              ref={fieldRef}
              value={filter.text}
              onChange={(e) => filter.setText(e.target.value)}
              onKeyDown={onFieldKeyDown}
              placeholder="Filter files"
              aria-label="Filter files"
              autoComplete="off"
              spellCheck={false}
              className="h-full pl-1.75 text-[11px]"
            />
            <InputGroupAddon align="inline-end" className="font-normal">
              {filter.active ? (
                <InputGroupText className="text-[11px] tabular-nums">
                  {filter.matchCount} of {filter.totalCount}
                </InputGroupText>
              ) : null}
              {filter.text === "" ? null : (
                <InputGroupButton
                  size="icon-xs"
                  aria-label="Clear filter"
                  title="Clear filter"
                  onClick={clear}
                >
                  <XIcon />
                </InputGroupButton>
              )}
            </InputGroupAddon>
          </InputGroup>
          {tree ? (
            <Button
              type="button"
              size="icon-sm"
              variant={tree.mode === "tree" ? "secondary" : "outline"}
              aria-pressed={tree.mode === "tree"}
              aria-label="Directory tree view"
              title={
                tree.mode === "tree"
                  ? "Show files as a flat list"
                  : "Group files by directory"
              }
              onClick={() => {
                tree.pinOpen();
                toggleMode();
              }}
            >
              <TreeViewIcon />
            </Button>
          ) : null}
        </div>
      ) : null}
      {nothingMatches ? (
        <p className="shrink-0 border-b px-3 py-3 text-center text-xs text-muted-foreground">
          No files match the filter
        </p>
      ) : null}
      <div
        ref={list}
        onFocusCapture={(e) => {
          const row = (e.target as Element).closest(ROWS);
          const rows = [...e.currentTarget.querySelectorAll(ROWS)];
          held.current =
            row && rows.includes(row) ? { row, at: rows.indexOf(row) } : null;
        }}
        onBlurCapture={(e) => {
          // A row that is being removed is still the active element here.
          if (e.target.isConnected && document.activeElement !== e.target)
            held.current = null;
        }}
        className={cn(
          nothingMatches && "hidden",
          "relative max-h-[40%] shrink-0 overflow-y-auto border-b py-1 short-pane:max-h-24",
          PLACEHOLDER_FADE,
          stale && "opacity-80",
        )}
      >
        {children}
      </div>
    </>
  );
}
