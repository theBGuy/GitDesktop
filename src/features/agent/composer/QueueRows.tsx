import {
  ChatTextIcon,
  type Icon,
  NoteIcon,
  PaperclipIcon,
  PaperPlaneTiltIcon,
  PencilSimpleIcon,
  QueueIcon,
  WarningCircleIcon,
  XIcon,
} from "@phosphor-icons/react";
import type { RefObject } from "react";
import type { Prompt, Queued, QueueOp } from "@/features/agent/contract";
import { changeQueue } from "@/features/agent/store/actions";
import { clipTitleFromText } from "@/lib/clip-title";
import { lineOf, RowButton, RowIcon, Rows } from "./Rows";
import { useIsUnsaved } from "./use-queue-edit";

const FIRST_HOLD = "This is next already.";

/** What can go along with a message, with the icons it has in the conversation. */
const KINDS: {
  icon: Icon;
  noun: string;
  namesOf: (prompt: Prompt) => string[];
}[] = [
  {
    icon: PaperclipIcon,
    noun: "file",
    namesOf: ({ attachments }) => attachments.map(({ name }) => name),
  },
  {
    icon: ChatTextIcon,
    noun: "comment",
    namesOf: ({ comments }) =>
      comments.map(({ path, line, text }) => `${path}:${line} ${text.trim()}`),
  },
  {
    icon: NoteIcon,
    noun: "reference",
    namesOf: ({ context }) =>
      context.map((block) =>
        ["ref" in block && block.ref, block.title].filter(Boolean).join(" "),
      ),
  },
];

/** What goes along, counted by kind. Nothing for a message without text, whose line names
 *  it already. */
const extrasIn = (prompt: Prompt) =>
  prompt.text.trim()
    ? KINDS.flatMap(({ icon, noun, namesOf }) => {
        // One line each, and otherwise as written: two files can differ by a space alone.
        const names = namesOf(prompt).map((name) =>
          (name.match(/.+/g) ?? []).join(" "),
        );
        const count = names.length;
        if (count === 0) return [];
        const words = `${count} ${noun}${count === 1 ? "" : "s"}`;
        return [{ icon, count, words, names }];
      })
    : [];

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
          const extras = extrasIn(queued.prompt);
          const along = extras.map(({ words }) => words).join(", ");
          const { id } = queued;
          return (
            <li
              key={id}
              {...rowOf(id)}
              aria-label={[`${index + 1}: ${line}`, along]
                .filter(Boolean)
                .join(". ")}
            >
              <RowIcon icon={QueueIcon} isFirst={index === 0} />
              <span className="flex min-w-0 flex-1 items-baseline gap-2">
                {index === 0 ? (
                  // In the narrowest pane its icon says it, and the message gets the room.
                  <span className="shrink-0 text-muted-foreground @max-[20rem]/composer:hidden">
                    Next:
                  </span>
                ) : null}
                {/* What goes along moves below the message where the two don't fit side by
                    side: at any width and any count some of the message can be read. */}
                <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-0.5 py-1.75">
                  <span
                    className="max-w-max min-w-0 flex-[1_1_4rem] truncate"
                    onMouseEnter={clipTitleFromText}
                  >
                    {line}
                  </span>
                  {extras.length > 0 ? (
                    <span className="flex flex-wrap gap-x-2.5 gap-y-0.5 text-muted-foreground tabular-nums">
                      {extras.map(({ icon: KindIcon, count, words, names }) => (
                        <span
                          key={words}
                          // Takes the icon and the number out, so the label says both.
                          role="img"
                          aria-label={words}
                          title={names.join("\n")}
                          className="flex items-center gap-1"
                        >
                          <KindIcon aria-hidden className="size-3" />
                          {count}
                        </span>
                      ))}
                    </span>
                  ) : null}
                </span>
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

const UNSAVED = "Edit not saved";

/** Sending the message now would send it without the change. An icon in a narrow pane, as
 *  the buttons beside it: the words would leave what goes along no room. */
function Unsaved({ sessionId, id }: { sessionId: string; id: string }) {
  return useIsUnsaved(sessionId, id) ? (
    <span
      role="img"
      aria-label={UNSAVED}
      title={UNSAVED}
      className="px-1.5 text-muted-foreground"
    >
      <WarningCircleIcon
        aria-hidden
        className="size-3.5 @[30rem]/composer:hidden"
      />
      <span className="@max-[30rem]/composer:hidden">{UNSAVED}</span>
    </span>
  ) : null;
}
