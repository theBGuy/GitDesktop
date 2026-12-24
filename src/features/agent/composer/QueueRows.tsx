import {
  PaperPlaneTiltIcon,
  PencilSimpleIcon,
  QueueIcon,
  XIcon,
} from "@phosphor-icons/react";
import type { RefObject } from "react";
import type { Queued, QueueOp } from "@/features/agent/contract";
import { changeQueue } from "@/features/agent/store/actions";
import { clipTitleFromText } from "@/lib/clip-title";
import { lineOf, RowButton, RowIcon, Rows } from "./Rows";
import { useIsUnsaved } from "./use-queue-edit";

const FIRST_HOLD = "This is next already.";

/** Where a row goes on a move by one; null at the end of the list. */
function moveBy(queue: Queued[], index: number, step: 1 | -1): QueueOp | null {
  const to = index + step;
  if (to < 0 || to >= queue.length) return null;
  const { id } = queue[index];
  return {
    op: "move",
    id,
    beforeId: step === -1 ? queue[to].id : queue[to + 1]?.id,
  };
}

/** The messages that wait for the running turn, in the order they are sent. */
export function QueueRows({
  sessionId,
  queue,
  editing,
  sendHeld,
  joinsTurn,
  firstGoes,
  inputRef,
  onEdit,
  onRemove,
}: {
  sessionId: string;
  queue: Queued[];
  /** The one in the box, which can't be sent from here meanwhile. */
  editing: string | null;
  /** Why none of them can be sent now. */
  sendHeld: string | null;
  /** False while another agent works: sending one then only puts it first. */
  joinsTurn: boolean;
  /** The first one goes out by itself, so putting it first changes nothing. */
  firstGoes: boolean;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  onEdit: (queued: Queued) => void;
  onRemove: (id: string) => void;
}) {
  return (
    <Rows
      label="Waiting to be sent"
      ids={queue.map(({ id }) => id)}
      inputRef={inputRef}
      className="max-h-24"
      onMove={(index, step) => {
        const op = moveBy(queue, index, step);
        if (op) void changeQueue(sessionId, op);
      }}
    >
      {(rowOf) =>
        queue.map((queued, index) => {
          const line = lineOf(queued.prompt);
          const { id } = queued;
          return (
            <li key={id} {...rowOf(id)} aria-label={`${index + 1}: ${line}`}>
              <RowIcon icon={QueueIcon} isFirst={index === 0} />
              {index === 0 ? (
                <span className="shrink-0 text-muted-foreground">Next:</span>
              ) : null}
              <span
                className="min-w-0 flex-1 truncate"
                onMouseEnter={clipTitleFromText}
              >
                {line}
              </span>
              {id === editing ? (
                <span className="shrink-0 px-2 text-muted-foreground">
                  In the box
                </span>
              ) : (
                <span className="flex shrink-0 items-center">
                  <Unsaved sessionId={sessionId} id={id} />
                  <RowButton
                    name="sendNow"
                    icon={PaperPlaneTiltIcon}
                    label={joinsTurn ? "Send now" : "Send next"}
                    about={line}
                    held={
                      sendHeld ??
                      (index === 0 && !joinsTurn && firstGoes
                        ? FIRST_HOLD
                        : null)
                    }
                    onClick={() =>
                      void changeQueue(sessionId, { op: "sendNow", id })
                    }
                  />
                  <RowButton
                    name="edit"
                    icon={PencilSimpleIcon}
                    label="Edit"
                    about={line}
                    onClick={() => onEdit(queued)}
                  />
                  <RowButton
                    name="remove"
                    icon={XIcon}
                    label="Remove"
                    about={line}
                    onClick={() => onRemove(id)}
                  />
                </span>
              )}
            </li>
          );
        })
      }
    </Rows>
  );
}

/** Sending the message now would send it without the change. */
function Unsaved({ sessionId, id }: { sessionId: string; id: string }) {
  return useIsUnsaved(sessionId, id) ? (
    <span className="px-1.5 text-muted-foreground">Edit not saved</span>
  ) : null;
}
