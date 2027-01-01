import {
  ArrowClockwiseIcon,
  PaperclipIcon,
  PencilSimpleIcon,
  TrayArrowUpIcon,
  XIcon,
} from "@phosphor-icons/react";
import { type RefObject, useState } from "react";
import type { Agent, Attachment } from "@/features/agent/contract";
import type { DraftKey, Unsent, UnsentWhy } from "@/features/agent/store";
import { useDraft } from "@/features/agent/store";
import { useDraftStored } from "@/features/agent/store/drafts";
import { takeUnsent } from "@/features/agent/store/index";
import { AGENT_LABEL } from "@/features/agent/words/copy";
import {
  attachAgain,
  FLAGGED_CAME_BACK,
} from "@/features/agent/words/timeline";
import { clipTitleFromText } from "@/lib/clip-title";
import { extrasOf, lineOf, RowButton, RowIcon, Rows } from "./Rows";

const WHY: Record<UnsentWhy, ((agent: string) => string) | null> = {
  failed: () => "It couldn't be sent.",
  answerFailed: () => "Your answer couldn't be sent.",
  requestClosed: () => "The request you wrote this for is no longer open.",
  queueLeft: () => "The queued message was sent before you saved this change.",
  // The user put something else in the box.
  replaced: null,
  otherWindow: () => "You wrote this in another window.",
  unread: (agent) => `${agent} didn't read this, so it came back to you.`,
  stopped: (agent) => `${agent} was stopped, so this wasn't sent.`,
  flagged: () => FLAGGED_CAME_BACK,
};
const nameOf = (agent: Agent = "unknown") =>
  agent === "unknown" ? "The agent" : AGENT_LABEL[agent];

const NONE: Unsent[] = [];

const NOT_STORED = "It's kept only until GitDesktop closes.";

/** Why it is there, and what the user has to do before it can go whole. */
const noteOf = ({ why, lost, steer }: Unsent, isStored: boolean): string =>
  [
    WHY[why]?.(nameOf(steer?.agent)),
    lost && `${attachAgain(lost)}.`,
    // This computer has no room for it, or refuses it.
    isStored ? null : NOT_STORED,
  ]
    .filter(Boolean)
    .join(" ");

/** The texts the app gives back, the newest beside the box. None of them goes out by
 *  itself. None goes into the box by itself either, except a flagged message that the user
 *  chose to edit. */
export function UnsentRows({
  draftKey,
  inputRef,
  sendHold,
  onSendAgain,
  onEdit,
}: {
  draftKey: DraftKey;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** Why a message with these files can't go now. */
  sendHold: (attachments: Attachment[]) => string | null;
  /** Absent where a text only ever goes back into the box. */
  onSendAgain?: (id: string) => void;
  onEdit: (id: string) => void;
}) {
  const rows = useDraft(draftKey).unsent ?? NONE;
  const isStored = useDraftStored(draftKey);
  const [known] = useState(() => new Set(rows.map(({ id }) => id)));
  const newest = rows.at(-1);
  const said = newest && !known.has(newest.id) ? newest : null;
  return (
    <>
      <p role="status" className="sr-only">
        {said
          ? `Unsent, above the box: ${lineOf(said)} ${noteOf(said, isStored)}`
          : null}
      </p>
      <Rows
        label="Not sent"
        ids={rows.map(({ id }) => id)}
        inputRef={inputRef}
        newest={newest?.id}
        className="max-h-40"
      >
        {(rowOf) =>
          rows.map((row, index) => {
            const { id, text, why } = row;
            const line = lineOf(row);
            const extras = text.trim() ? extrasOf(row).join(", ") : "";
            const note = noteOf(row, isStored);
            return (
              <li
                key={id}
                {...rowOf(id)}
                aria-label={["Unsent", line, extras, note]
                  .filter(Boolean)
                  .join(". ")}
              >
                <RowIcon icon={TrayArrowUpIcon} isFirst={index === 0} />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5 py-2">
                  <span className="flex min-w-0 gap-2">
                    {index === 0 ? (
                      <span className="shrink-0 text-muted-foreground">
                        Unsent:
                      </span>
                    ) : null}
                    <span
                      className="min-w-0 truncate"
                      onMouseEnter={clipTitleFromText}
                    >
                      {line.split("\n", 1)[0]}
                    </span>
                  </span>
                  {extras || note ? (
                    <span className="flex flex-wrap gap-x-3 gap-y-0.5 text-muted-foreground">
                      {extras ? (
                        <span className="flex max-w-full min-w-0 items-center gap-1">
                          <PaperclipIcon className="size-3 shrink-0" />
                          <span
                            className="truncate"
                            onMouseEnter={clipTitleFromText}
                          >
                            {extras}
                          </span>
                        </span>
                      ) : null}
                      {note ? (
                        <span className="text-pretty">{note}</span>
                      ) : null}
                    </span>
                  ) : null}
                </span>
                <span className="flex shrink-0 items-center">
                  {why === "failed" && onSendAgain ? (
                    <RowButton
                      name="sendAgain"
                      icon={ArrowClockwiseIcon}
                      label="Send again"
                      about={line}
                      held={sendHold(row.attachments)}
                      onClick={() => onSendAgain(id)}
                    />
                  ) : null}
                  <RowButton
                    name="edit"
                    icon={PencilSimpleIcon}
                    label="Edit"
                    about={line}
                    onClick={() => onEdit(id)}
                  />
                  <RowButton
                    name="remove"
                    icon={XIcon}
                    label="Remove"
                    about={line}
                    onClick={() => void takeUnsent(draftKey, id)}
                  />
                </span>
              </li>
            );
          })
        }
      </Rows>
    </>
  );
}
