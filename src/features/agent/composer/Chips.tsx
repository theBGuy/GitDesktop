import {
  ChatTextIcon,
  CircleDashedIcon,
  CircleNotchIcon,
  FileIcon,
  GitPullRequestIcon,
  type Icon,
  NoteIcon,
  QuotesIcon,
  TargetIcon,
  XIcon,
} from "@phosphor-icons/react";
import type { RefObject } from "react";
import { Button } from "@/components/ui/button";
import type { ContextBlock, LineComment } from "@/features/agent/contract";
import {
  type Draft,
  type DraftKey,
  useAgentStore,
  useDraft,
} from "@/features/agent/store";
import { isSameReference } from "@/features/agent/store/drafts";
import { clipTitleFromText } from "@/lib/clip-title";
import { formatBytes } from "@/lib/format-bytes";
import { stopWaiting, useBoxState, type Waiting } from "./pending";
import { useRowLanding } from "./use-row-landing";

const CONTEXT_ICON: Record<ContextBlock["type"], Icon> = {
  issue: CircleDashedIcon,
  pull: GitPullRequestIcon,
  grounding: NoteIcon,
  digest: NoteIcon,
  answer: ChatTextIcon,
  quote: QuotesIcon,
  goal: TargetIcon,
};

interface Chip {
  id: string;
  icon: Icon;
  label: string;
  detail?: string;
  /** What the pointer finds out on it. */
  title?: string;
  /** Still on its way. */
  waits?: boolean;
  removeLabel: string;
  remove: () => void;
}

const nameIn = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** "cart.ts:12", or the whole path when another commented file has the same name. */
function commentLabel({ path, line }: LineComment, all: LineComment[]): string {
  const name = nameIn(path);
  const isShared = all.some(
    (one) => one.path !== path && nameIn(one.path) === name,
  );
  return `${isShared ? path : name}:${line}`;
}

function useChips(key: DraftKey): Chip[] {
  const { comments, attachments, context } = useDraft(key);
  const { files, references } = useBoxState(key);
  const setDraft = useAgentStore((s) => s.setDraft);
  const without =
    <Field extends "comments" | "attachments" | "context">(
      field: Field,
      item: Draft[Field][number],
    ) =>
    () =>
      setDraft(key, (draft) => ({
        [field]: (draft[field] as unknown[]).filter((one) => one !== item),
      }));
  const fetched = references.filter((one) => one.fetches);
  const read = references.filter((one) => !one.fetches);
  const isOf = (one: Waiting, other: Pick<Waiting, "label" | "lens">) =>
    isSameReference(
      { type: "pull", ref: one.label, lens: one.lens },
      { type: "pull", ref: other.label, lens: other.lens },
    );
  /** The kind stands in front of the id of one that is read. */
  const isReadAs = (one: Waiting, block: Draft["context"][number]) =>
    one.id.startsWith(`${block.type}:`) &&
    isSameReference(block, { ...block, ref: one.label, lens: one.lens });
  const isShown = (one: Waiting) =>
    one.fetches
      ? read.some((other) => isOf(one, other)) ||
        context.some((block) =>
          isSameReference(block, {
            type: "pull",
            ref: one.label,
            lens: one.lens,
          }),
        )
      : context.some((block) => isReadAs(one, block));
  /** Without its chip, a pull request that is still fetched is no start: the pick is
   *  dropped, or the start that waits for it stops. What the session starts "from" once it
   *  was fetched stays until another place is picked. */
  const stopFetch = (of: Pick<Waiting, "label" | "lens">) => {
    for (const one of fetched)
      if (isOf(one, of)) stopWaiting(key, "references", one.id);
  };
  return [
    ...comments.map((one, index): Chip => {
      const label = commentLabel(one, comments);
      return {
        id: `comment:${index}:${one.path}:${one.line}:${one.text}`,
        icon: ChatTextIcon,
        label,
        title: `${one.path}:${one.line}\n${one.text}`,
        removeLabel: `Remove the comment on ${label}`,
        remove: without("comments", one),
      };
    }),
    ...context.map((one): Chip => {
      const ref = ("ref" in one && one.ref) || "";
      const { lens } = one;
      const fetches =
        one.type === "pull" &&
        fetched.some((other) => isOf(other, { label: ref, lens }));
      const reads = read.filter((other) => isReadAs(other, one));
      const isOnItsWay = fetches || reads.length > 0;
      const remove = without("context", one);
      // The other repository's of the same number stands beside it.
      const isTwin = context.some(
        (other) =>
          other !== one &&
          isSameReference({ ...other, lens: undefined }, { ...one }),
      );
      const place = isTwin && lens ? `in ${lens}` : "";
      return {
        id: `context:${one.type}:${ref}:${lens ?? ""}:${one.title}`,
        icon: isOnItsWay ? CircleNotchIcon : CONTEXT_ICON[one.type],
        label: [ref, one.title].filter(Boolean).join(" "),
        ...(place && { detail: place }),
        ...(isOnItsWay && {
          detail: fetches ? "fetching…" : "reading…",
          waits: true,
        }),
        removeLabel: ["Remove", one.title, place].filter(Boolean).join(" "),
        remove: () => {
          if (fetches) stopFetch({ label: ref, lens });
          for (const { id } of reads) stopWaiting(key, "references", id);
          remove();
        },
      };
    }),
    // One chip for each pull request, whatever of it is on the way.
    ...[...read, ...fetched]
      .filter((one) => !isShown(one))
      .map(
        ({ id, label, lens, fetches }): Chip => ({
          id: `reading:${id}`,
          icon: CircleNotchIcon,
          label,
          detail: fetches ? "fetching…" : "reading…",
          waits: true,
          removeLabel: `Remove ${label}`,
          remove: () => {
            stopFetch({ label, lens });
            stopWaiting(key, "references", id);
          },
        }),
      ),
    ...attachments.map(
      (one): Chip => ({
        id: `file:${one.id}`,
        icon: FileIcon,
        label: one.name,
        detail: formatBytes(one.bytes),
        removeLabel: `Remove ${one.name}`,
        remove: without("attachments", one),
      }),
    ),
    ...files.map(
      ({ id, label }): Chip => ({
        id: `adding:${id}`,
        icon: CircleNotchIcon,
        label,
        detail: "attaching…",
        waits: true,
        removeLabel: `Remove ${label}`,
        remove: () => void stopWaiting(key, "files", id),
      }),
    ),
  ];
}

/** What goes along with the message. */
export function Chips({
  draftKey,
  inputRef,
  readOnly,
}: {
  draftKey: DraftKey;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  readOnly: boolean;
}) {
  const chips = useChips(draftKey);
  const landing = useRowLanding(
    chips.map(({ id }) => id),
    inputRef,
  );
  if (chips.length === 0) return null;
  return (
    <ul
      {...landing}
      aria-label="Sent with the message"
      className="order-first flex max-h-32 flex-wrap gap-1.5 overflow-y-auto"
    >
      {chips.map((chip) => (
        <li
          key={chip.id}
          data-row={chip.id}
          title={chip.title}
          className="flex h-6 max-w-full min-w-0 items-center gap-1.5 bg-accent pr-0.5 pl-2 text-[11px] text-accent-foreground"
        >
          <chip.icon
            className={
              chip.waits
                ? "size-3 shrink-0 animate-spin motion-reduce:animate-none"
                : "size-3 shrink-0"
            }
          />
          <span
            className="max-w-60 truncate"
            onMouseEnter={chip.title ? undefined : clipTitleFromText}
          >
            {chip.label}
          </span>
          {chip.detail ? (
            <span className="shrink-0 opacity-75">{chip.detail}</span>
          ) : null}
          {readOnly ? (
            <span className="w-1" />
          ) : (
            <Button
              variant="ghost"
              size="icon-xs"
              className="size-5"
              data-row-control="remove"
              aria-label={chip.removeLabel}
              onClick={chip.remove}
            >
              <XIcon />
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}
