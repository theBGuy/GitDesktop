import { type CSSProperties, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { usePanelPortalContainer } from "@/components/panel-portal";
import type { SlashCommand } from "@/lib/ai/slash";
import { clipTitleFromText } from "@/lib/clip-title";
import type { SpaceAbove } from "@/lib/use-space-above";
import { cn } from "@/lib/utils";

/** Eight rows and the border. */
const MAX_PX = 226;
/** Two rows and the border: less room than this above sends the list below. */
const FLOOR_PX = 58;
const GAP_PX = 4;

function placed(place: SpaceAbove): CSSProperties {
  const above = place.space - GAP_PX;
  const below = place.spaceBelow - GAP_PX;
  const up = above >= FLOOR_PX || above >= below;
  return {
    left: place.left,
    width: place.width,
    maxHeight: Math.min(MAX_PX, Math.max(0, up ? above : below)),
    ...(up
      ? { bottom: place.fromBottom + GAP_PX }
      : { top: place.fromTop + GAP_PX }),
  };
}

/** Where a command comes from, when it isn't the project's own. */
function badgeOf({ kind, source, scope }: SlashCommand): string | null {
  switch (true) {
    case kind === "skill":
      return "skill";
    case kind === "native":
      return "built-in";
    case source === "custom":
      return "custom";
    default:
      return scope === "global" ? "global" : null;
  }
}

export const slashOptionId = (listId: string, index: number) =>
  `${listId}-${index}`;

/** The `/` list. The textarea keeps focus and names the row it is on. */
export function SlashMenu({
  listId,
  place,
  commands,
  active,
  loading,
  query,
  onPick,
  onHover,
}: {
  listId: string;
  place: SpaceAbove | null;
  commands: SlashCommand[];
  active: number;
  loading: boolean;
  query: string;
  onPick: (command: SlashCommand) => void;
  onHover: (index: number) => void;
}) {
  const container = usePanelPortalContainer();
  const activeRef = useRef<HTMLButtonElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the row to show changes with either.
  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: "nearest" });
  }, [active, query]);
  if (!place) return null;
  return createPortal(
    <div
      id={listId}
      role="listbox"
      aria-label="Commands"
      style={placed(place)}
      // The textarea keeps focus while the list is scrolled or picked from.
      onMouseDown={(e) => e.preventDefault()}
      className="fixed z-50 overflow-x-hidden overflow-y-auto border bg-popover shadow-md ring-1 ring-foreground/10"
    >
      {commands.length === 0 ? (
        <p className="px-2.5 py-2 text-[11px] text-muted-foreground">
          {loading ? "Loading…" : `No command or skill matches “/${query}”.`}
        </p>
      ) : (
        commands.map((command, index) => {
          const badge = badgeOf(command);
          return (
            <button
              key={command.name}
              ref={index === active ? activeRef : undefined}
              id={slashOptionId(listId, index)}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={index === active}
              onMouseDown={(e) => {
                if (e.button === 0) onPick(command);
              }}
              onMouseMove={() => onHover(index)}
              className={cn(
                "flex w-full min-w-0 items-baseline gap-1.5 px-2.5 py-1.5 text-left text-xs",
                index === active
                  ? "bg-accent text-accent-foreground"
                  : "hover:bg-muted/60",
              )}
            >
              <span
                onMouseEnter={clipTitleFromText}
                className="max-w-[60%] shrink-0 truncate font-medium"
              >
                /{command.name}
              </span>
              {command.argumentHint ? (
                <span
                  onMouseEnter={clipTitleFromText}
                  className="min-w-0 truncate text-[11px] text-muted-foreground"
                >
                  {command.argumentHint}
                </span>
              ) : null}
              <span
                onMouseEnter={clipTitleFromText}
                className="min-w-0 truncate text-[11px] text-muted-foreground"
              >
                {command.description}
              </span>
              {badge ? (
                <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
                  {badge}
                </span>
              ) : null}
            </button>
          );
        })
      )}
    </div>,
    container ?? document.body,
  );
}
