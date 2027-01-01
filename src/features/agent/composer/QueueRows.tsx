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
import { type RefObject, useLayoutEffect, useRef } from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import type { Prompt, Queued, QueueOp } from "@/features/agent/contract";
import { changeQueue } from "@/features/agent/store/actions";
import { SnapshotMark } from "@/features/diff/snapshot-mark";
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
                <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1 py-1.75">
                  <span
                    className="max-w-max min-w-0 flex-[1_1_4rem] truncate"
                    onMouseEnter={clipTitleFromText}
                  >
                    {line}
                  </span>
                  <Along id={id} line={line} along={along} extras={extras} />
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

/** The signs of a message, if it has any: one button that opens what they count, each by
 *  name. */
function Along({
  id,
  line,
  along,
  extras,
}: {
  id: string;
  line: string;
  along: string;
  extras: ReturnType<typeof extrasIn>;
}) {
  const openerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const landedOn = useRef<HTMLElement | null>(null);
  const isEmpty = extras.length === 0;
  useLayoutEffect(() => {
    const row = landedOn.current;
    landedOn.current = null;
    if (!row) return;
    // Once more: React hears no focus event before its own changes, and a row that moves in
    // them loses focus.
    row.blur();
    landFocus(row);
  });
  return (
    <>
      <SnapshotMark
        on={isEmpty ? "none" : "some"}
        // A saved edit can take them all while the row stays. Focus leaves before they do:
        // from a list that is gone, Base UI can send it to what opened an earlier one.
        read={() => {
          const focused = document.activeElement;
          if (
            openerRef.current?.contains(focused) ||
            listRef.current?.contains(focused)
          ) {
            landedOn.current =
              openerRef.current?.closest<HTMLElement>("[data-row]") ?? null;
            landedOn.current?.focus({ preventScroll: true });
          }
        }}
      />
      {isEmpty ? null : (
        <Popover
          onOpenChange={(_, { reason }) => {
            // Base UI gives focus back after the fade and without a scroll. The next key can
            // come before that, and the list can have scrolled.
            if (reason === "escape-key")
              openerRef.current?.focus({ focusVisible: true });
          }}
        >
          <PopoverTrigger
            ref={openerRef}
            data-row-control="along"
            tabIndex={-1}
            aria-label={`${along}: ${line}`}
            // As high as the buttons beside it, without making the row higher.
            className="-m-1 flex flex-wrap gap-x-2.5 gap-y-0.5 p-1 text-muted-foreground tabular-nums hover:bg-muted hover:text-foreground focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring aria-expanded:bg-muted aria-expanded:text-foreground"
          >
            {extras.map(({ icon: KindIcon, count, words, names }) => (
              <span
                key={words}
                title={names.join("\n")}
                className="flex items-center gap-1"
              >
                <KindIcon aria-hidden className="size-3" />
                {count}
              </span>
            ))}
          </PopoverTrigger>
          <PopoverContent
            ref={listRef}
            // Away from the message box, which stands below.
            side="top"
            align="start"
            aria-label={along}
            // Focus in here is focus in the row: it lands on the next one when the row leaves.
            data-row={id}
            data-row-control="along"
            className="relative max-h-[min(--spacing(60),var(--available-height))] gap-3 overflow-y-auto"
          >
            {extras.map(({ icon: KindIcon, words, names }) => (
              <div key={words} className="flex flex-col gap-1">
                <p className="flex items-center gap-1.5 font-medium">
                  <KindIcon
                    aria-hidden
                    className="size-3.5 shrink-0 text-muted-foreground"
                  />
                  {words}
                </p>
                <ul className="flex flex-col gap-1 pl-5 text-muted-foreground">
                  {names.map((name, index) => (
                    <li
                      key={index}
                      className="wrap-anywhere whitespace-pre-wrap"
                    >
                      {name}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </PopoverContent>
        </Popover>
      )}
    </>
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
