import {
  CaretRightIcon,
  CheckCircleIcon,
  CircleIcon,
  CircleNotchIcon,
  type Icon,
  type IconWeight,
  ListChecksIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { useId, useState } from "react";
import { PathText } from "@/components/path-text";
import { Skeleton } from "@/components/ui/skeleton";
import type { Access, Item, TaskStatus } from "@/features/agent/contract";
import {
  PLAN_STATE_WORD,
  TASK_STATUS_WORD,
} from "@/features/agent/words/timeline";
import { cn } from "@/lib/utils";
import { useCardText } from "../own-text";
import { AgentText } from "./TextItem";

type ItemOf<T extends Item["type"]> = Extract<Item, { type: T }>;

const TASK_GLYPH: Record<
  TaskStatus,
  { icon: Icon; weight: IconWeight; tone: string }
> = {
  todo: { icon: CircleIcon, weight: "regular", tone: "text-muted-foreground" },
  doing: { icon: CircleNotchIcon, weight: "bold", tone: "text-primary" },
  done: {
    icon: CheckCircleIcon,
    weight: "fill",
    tone: "text-muted-foreground",
  },
  unknown: {
    icon: CircleIcon,
    weight: "regular",
    tone: "text-muted-foreground",
  },
};

export function TasksBox({ item }: { item: ItemOf<"tasks"> }) {
  const { entries } = item;
  const done = entries.filter(({ status }) => status === "done").length;
  return (
    <section aria-label="Tasks" className="border text-[11px] leading-4">
      <div className="flex items-center gap-1.75 border-b px-2.5 py-1.5">
        <ListChecksIcon
          aria-hidden
          className="size-3.5 shrink-0 text-muted-foreground"
        />
        <span className="font-medium">Tasks</span>
        <span className="text-muted-foreground">
          {`${done} of ${entries.length} done`}
        </span>
      </div>
      <ul className="flex flex-col gap-0.75 px-2.5 py-1.25">
        {entries.map(({ text, status }, index) => {
          const { icon: Glyph, weight, tone } = TASK_GLYPH[status];
          return (
            <li
              key={index}
              className={cn(
                "flex items-start gap-2",
                (status === "todo" || status === "unknown") &&
                  "text-muted-foreground",
              )}
            >
              <Glyph
                aria-hidden
                weight={weight}
                className={cn("mt-0.5 size-3.25 shrink-0", tone)}
              />
              <span className="sr-only">{TASK_STATUS_WORD[status]}</span>
              <span className="min-w-0 wrap-break-word">{text}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function MissingPaths({ paths }: { paths: string[] }) {
  if (paths.length === 0) return null;
  return (
    <div className="flex items-start gap-2 bg-warning/10 px-2.5 py-2 text-[11px] leading-4 text-warning">
      <WarningIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <div className="min-w-0 flex-1">
        <p>
          {paths.length === 1
            ? "It names a file that isn't in the repository:"
            : `It names ${paths.length} files that aren't in the repository:`}
        </p>
        <ul>
          {paths.map((path) => (
            <li key={path} className="flex min-w-0">
              <PathText path={path} />
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

const CARD = "max-w-205 border px-4.5 pt-3.5 pb-4";
const CARD_TITLE = "text-[15px] leading-5.5 font-bold text-balance";

/** A card whose text can't be cleaned yet. */
function WaitingCard() {
  return (
    <div aria-busy className={cn(CARD, "flex flex-col gap-3")}>
      <Skeleton className="h-5.5 w-2/5" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-4/5" />
    </div>
  );
}

export function PlanCard({
  item,
  access,
  live,
}: {
  item: ItemOf<"plan">;
  access: Access;
  live: boolean;
}) {
  const { state, missingPaths } = item;
  const shown = useCardText(item);
  const titleId = useId();
  const replaced = state === "superseded";
  const [open, setOpen] = useState(false);
  const word = PLAN_STATE_WORD[state];
  if (!shown) return <WaitingCard />;
  const { title, markdown, isOwn } = shown;
  if (replaced && !open)
    return (
      <button
        type="button"
        aria-expanded={false}
        onClick={() => setOpen(true)}
        className="flex min-h-8 w-full max-w-205 items-center gap-1.75 border px-2 text-left text-[11px] outline-none hover:bg-muted/60 focus-visible:ring-1 focus-visible:ring-ring"
      >
        <CaretRightIcon
          aria-hidden
          className="size-2.5 shrink-0 text-muted-foreground"
        />
        <span className="min-w-0 truncate">{title}</span>{" "}
        <span className="ml-auto shrink-0 text-muted-foreground">{word}</span>
      </button>
    );
  return (
    <section
      aria-labelledby={titleId}
      className={cn(CARD, "flex flex-col gap-3")}
    >
      <div className="flex items-start gap-3">
        <h2 id={titleId} className={cn(CARD_TITLE, "min-w-0 flex-1")}>
          {title}
        </h2>
        {word && (
          <span className="shrink-0 text-[11px] leading-5.5 text-muted-foreground">
            {word}
          </span>
        )}
        {replaced && (
          <button
            type="button"
            aria-expanded
            aria-label={`Close ${title}`}
            onClick={() => setOpen(false)}
            className="flex size-5.5 shrink-0 items-center justify-center text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
          >
            <CaretRightIcon aria-hidden className="size-3 rotate-90" />
          </button>
        )}
      </div>
      <MissingPaths
        // One brought over from an older version has its whole paths without their first
        // slash, and names files that are there.
        paths={missingPaths.filter((path) => !isOwn(`/${path}`))}
      />
      <AgentText
        text={markdown}
        access={access}
        streaming={live && state === "draft"}
      />
    </section>
  );
}

export function ReportCard({ item }: { item: ItemOf<"report"> }) {
  const titleId = useId();
  const shown = useCardText(item);
  if (!shown) return <WaitingCard />;
  return (
    <section
      aria-labelledby={titleId}
      className={cn(CARD, "flex flex-col gap-3")}
    >
      <h2 id={titleId} className={CARD_TITLE}>
        {shown.title}
      </h2>
      <AgentText text={shown.markdown} access="research" />
    </section>
  );
}
