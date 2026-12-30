import { CaretDownIcon, type Icon } from "@phosphor-icons/react";
import { useId } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { clipTitleFromText } from "@/lib/clip-title";
import { cn } from "@/lib/utils";

export const PICK_CLASS =
  "h-6.5 max-w-60 min-w-0 px-1.5 text-muted-foreground aria-expanded:text-foreground";

export interface PickOption<T extends string> {
  value: T;
  label: string;
  /** What picking it means. */
  detail?: string;
  /** Where it falls short of that. */
  notes?: string[];
  /** Why it can't be picked now. */
  held?: string;
}

/** What stands below the options, about none of them. */
export interface PickAbout {
  title: string;
  texts: string[];
  /** One of them came since the menu was last open. */
  isNew: boolean;
  onRead: () => void;
}

/** A quiet button that shows a choice and opens the others. */
export function PickMenu<T extends string>({
  name,
  text,
  icon: PickIcon,
  value,
  options,
  onPick,
  held,
  about,
  isWide = false,
  picksAgain = false,
}: {
  /** What is being picked, for a screen reader. */
  name: string;
  text: string;
  icon: Icon;
  /** Null = none yet. */
  value: T | null;
  options: PickOption<T>[];
  onPick: (value: T) => void;
  held?: string | null;
  about?: PickAbout | null;
  /** It may take all the room there is. */
  isWide?: boolean;
  /** Picking what it shows counts too: that can be a default nobody picked. */
  picksAgain?: boolean;
}) {
  const aboutId = useId();
  return (
    // What comes while it is open is read by the time it closes.
    <DropdownMenu onOpenChange={() => about?.onRead()}>
      <DropdownMenuTrigger
        render={
          <DisabledReasonButton
            variant="ghost"
            size="sm"
            disabled={!!held}
            reason={held}
            aria-label={`${name}: ${text}${about?.isNew ? ", new note" : ""}`}
            className={cn(PICK_CLASS, isWide && "max-w-full")}
            wrapperClassName={isWide ? "min-w-0 shrink" : undefined}
          />
        }
      >
        <span className="relative">
          <PickIcon className="size-3.5" />
          {/* On the icon, so that the button gets no wider and the row keeps its line. */}
          {about?.isNew ? (
            <span
              data-new-note=""
              className="absolute -top-1 -right-1 size-1.5 rounded-full bg-primary"
            />
          ) : null}
        </span>
        <span className="truncate" onMouseEnter={clipTitleFromText}>
          {text}
        </span>
        <CaretDownIcon className="size-3 opacity-60" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        // Wide enough that the notes fit without scrolling at the default window size.
        className={cn(
          "w-auto",
          about ? "max-w-[min(26rem,var(--available-width))]" : "max-w-80",
        )}
        // The arrow keys pass it by, so it is read with the menu itself.
        aria-describedby={about ? aboutId : undefined}
      >
        <DropdownMenuRadioGroup
          aria-label={name}
          value={value}
          onValueChange={(next) => {
            if (picksAgain || next !== value) onPick(next as T);
          }}
        >
          {options.map((one) => (
            <DropdownMenuRadioItem
              key={one.value}
              value={one.value}
              disabled={!!one.held}
              closeOnClick
              className={MENU_HELD_ROW_CLASS}
            >
              <span className="flex min-w-0 flex-col gap-0.5">
                <span>
                  {one.label}
                  {one.held ? ` (${one.held})` : null}
                </span>
                {[one.detail, ...(one.notes ?? [])].map((text) =>
                  text ? (
                    <span
                      key={text}
                      className="text-[11px] text-pretty text-muted-foreground"
                    >
                      {text}
                    </span>
                  ) : null,
                )}
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {about ? (
          <DropdownMenuGroup>
            {options.length > 0 ? <DropdownMenuSeparator /> : null}
            <DropdownMenuLabel>{about.title}</DropdownMenuLabel>
            <div
              id={aboutId}
              className="flex flex-col gap-1.5 px-2 pb-2 text-xs"
            >
              {about.texts.map((one) => (
                <p
                  key={one}
                  className="text-[11px] text-pretty text-muted-foreground"
                >
                  {one}
                </p>
              ))}
            </div>
          </DropdownMenuGroup>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
