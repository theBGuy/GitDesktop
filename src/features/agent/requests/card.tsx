import {
  ChatCircleDotsIcon,
  HandPalmIcon,
  type Icon,
} from "@phosphor-icons/react";
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type Ref,
  useId,
  useRef,
} from "react";
import { endAim } from "@/features/agent/composer/pending";
import type { Agent, Reply, Request } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { reply } from "@/features/agent/store/actions";
import { AGENT_LABEL } from "@/features/agent/words/copy";
import { END_HOLD_REASON } from "@/features/agent/words/timeline";
import {
  hasChordModifier,
  isEditableTarget,
  isImeKeydown,
} from "@/lib/hotkeys/binding";
import { cn } from "@/lib/utils";
import { trackReply } from "./answers";
import { followsPressElsewhere } from "./presses";
import { type CardSight, isRecent, type useNote } from "./use-card-sight";
import { Visible } from "./visible";

export const SENDING = "Your answer is on its way.";
export const JUST_MOVED = "The card just moved. Press again.";
export const WAS_HIDDEN =
  "Part of it was out of view. Press again to allow it.";
export const AFTER_ANOTHER = "That press came too soon. Press again.";
export const TOO_SOON = "That key came too soon. Press it again.";

/** What a card is about, in one line: its name, and what is said when it opens. */
export function requestTitle(request: Request, agent: Agent): string {
  if (request.type === "approval") return request.title;
  const { questions } = request;
  return questions.length === 1
    ? questions[0].text
    : `${AGENT_LABEL[agent]} has ${questions.length} questions`;
}

const CARD_ICON: Record<Request["type"], Icon> = {
  approval: HandPalmIcon,
  question: ChatCircleDotsIcon,
};

const openRequests = (sessionId: string): Request[] =>
  useAgentStore.getState().open[sessionId]?.requests ?? [];

/** Sends one answer to a request, wherever it is given; one that the agent never got frees
 *  the request again. `held` says why the buttons wait. */
export function useReply(
  sessionId: string,
  requestId: string,
  heldElsewhere: boolean,
) {
  const isAnswered = (state: ReturnType<typeof useAgentStore.getState>) =>
    state.answered[sessionId]?.includes(requestId) ?? false;
  const answered = useAgentStore(isAnswered);
  const send = async (answer: Reply) => {
    // Read again: a second press can come before the next render.
    if (heldElsewhere || isAnswered(useAgentStore.getState())) return;
    // Its card gave the answer, so no text is meant for it any more.
    endAim(sessionId, requestId);
    await trackReply(
      sessionId,
      requestId,
      reply(sessionId, requestId, answer),
      () => openRequests(sessionId),
    );
  };
  const held = (() => {
    switch (true) {
      case heldElsewhere:
        return END_HOLD_REASON.elsewhere.long;
      case answered:
        return SENDING;
      default:
        return null;
    }
  })();
  return { send, held };
}

/** A held key would press a button again and again. */
export function ignoreHeldPress(e: KeyboardEvent) {
  if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault();
}

/** What a press on it does something to; the rest of a card is text. */
const CONTROL = "button, input, textarea, select, a, label";

/** Lets a press on a card's text select it, and gives focus back to where it was. A
 *  selection needs focus outside a text field for as long as it stands, or it would be
 *  gone; the first typed character ends that. */
function useTextPress() {
  const press = useRef<{ from: Element | null; isDown: boolean } | null>(null);
  const giveBack = (card: HTMLElement) => {
    const from = press.current?.from;
    press.current = null;
    if (from instanceof HTMLElement && from !== document.body)
      from.focus({ preventScroll: true });
    else card.blur();
  };
  return {
    onMouseDown: (e: MouseEvent<HTMLElement>) => {
      const card = e.currentTarget;
      if (e.target instanceof Element && e.target.closest(CONTROL)) return;
      const now = {
        from: press.current?.from ?? document.activeElement,
        isDown: true,
      };
      press.current = now;
      const ended = new AbortController();
      const end = () => {
        ended.abort();
        now.isDown = false;
        // A press on a selection drops it only after the release.
        setTimeout(() => {
          if (press.current === now && document.getSelection()?.isCollapsed)
            giveBack(card);
        });
      };
      // A selection that is dragged away ends without a release.
      for (const type of ["mouseup", "dragend"])
        window.addEventListener(type, end, { signal: ended.signal });
    },
    onBlur: () => {
      // Another window took it: it comes back as it was.
      if (document.activeElement !== document.body) return;
      if (press.current?.isDown === false) press.current = null;
    },
    /** True = focus is here only because of such a press, so no key is meant for the
     *  card. */
    takesKey: (e: KeyboardEvent<HTMLElement>): boolean => {
      if (!press.current) return false;
      const isTyped = e.key.length === 1 || e.key === "Backspace";
      if (
        isTyped &&
        !hasChordModifier(e) &&
        isEditableTarget(press.current.from)
      )
        giveBack(e.currentTarget);
      return true;
    },
  };
}

/** One open request. Its keys work only while focus is on it, and never in a text field. */
export function RequestCard({
  request,
  agent,
  sight,
  titleRef,
  titleClass,
  say,
  onKey,
  children,
}: {
  request: Request;
  agent: Agent;
  sight: CardSight;
  titleRef?: Ref<HTMLHeadingElement>;
  titleClass?: string;
  say: (text: string) => void;
  /** What a fresh, unmodified key does here, or null when it isn't the card's. */
  onKey: (e: KeyboardEvent<HTMLElement>) => (() => void) | null;
  children: ReactNode;
}) {
  const titleId = useId();
  /** The last key, or the landing, that belongs to what the user did before. */
  const quietSince = useRef(0);
  const { onMouseDown, onBlur, takesKey } = useTextPress();
  const CardIcon = CARD_ICON[request.type];
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.defaultPrevented || isImeKeydown(e) || isEditableTarget(e.target))
      return;
    if (takesKey(e) || hasChordModifier(e)) return;
    if (e.repeat) {
      ignoreHeldPress(e);
      return;
    }
    const isQuiet = isRecent(quietSince.current);
    // The rest of a sentence follows its first key.
    if (isQuiet) quietSince.current = Date.now();
    // Some layouts reach the digits of the top row only with Shift.
    if (e.shiftKey && !/^\d$/.test(e.key)) return;
    const act = onKey(e);
    if (!act) return;
    if (isQuiet || followsPressElsewhere(e.currentTarget, e)) {
      say(TOO_SOON);
      return;
    }
    e.preventDefault();
    act();
  };
  return (
    <div
      ref={sight.cardRef}
      role="group"
      aria-labelledby={titleId}
      data-agent-request-card={request.id}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onMouseDown={onMouseDown}
      onBlur={onBlur}
      onFocus={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget))
          quietSince.current = Date.now();
      }}
      onClickCapture={(e) => {
        // A key's click has no count, and finds its button wherever the card went.
        const isMoved = e.detail > 0 && sight.isUnsettled();
        if (!isMoved && !followsPressElsewhere(e.currentTarget, e)) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.target instanceof Element && e.target.closest("button"))
          say(isMoved ? JUST_MOVED : AFTER_ANOTHER);
      }}
      className="flex flex-col border border-warning bg-card text-xs focus:outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
    >
      <div className="flex items-start gap-2 px-3 py-2 font-medium">
        <CardIcon
          aria-hidden
          weight="fill"
          className="mt-0.5 size-3.75 shrink-0 text-warning"
        />
        <h2
          ref={titleRef}
          id={titleId}
          className={cn("min-w-0 leading-4 wrap-anywhere", titleClass)}
        >
          <Visible text={requestTitle(request, agent)} />
        </h2>
      </div>
      {children}
    </div>
  );
}

/** The card's status line, with `hint` in it until there is something to say. It keeps the
 *  room of its longest sentence: one that came in would move the buttons under the
 *  pointer. */
export function CardNote({
  note,
  longest = TOO_SOON,
  hint,
}: {
  note: ReturnType<typeof useNote>["note"];
  longest?: string;
  hint?: string;
}) {
  return (
    <div className="grid min-w-0 flex-1 basis-36 items-center text-[11px] leading-4 text-muted-foreground *:[grid-area:1/1]">
      <span aria-hidden className="invisible">
        {longest}
      </span>
      {hint && <span className={cn(note.text && "invisible")}>{hint}</span>}
      <span role="status" className="text-foreground">
        <span key={note.count}>{note.text}</span>
      </span>
    </div>
  );
}

/** The key that presses a control, as the eye reads it. */
export function KeyHint({ children }: { children: ReactNode }) {
  return (
    <kbd aria-hidden className="font-[inherit] text-[11px] opacity-70">
      {children}
    </kbd>
  );
}
