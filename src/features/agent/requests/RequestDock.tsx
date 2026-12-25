import { useCallback, useLayoutEffect, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { landFocus } from "@/components/confirm-swap-focus";
import { answerBelow, useBoxState } from "@/features/agent/composer/pending";
import { agentOf, textAnswers } from "@/features/agent/composer/state";
import type { Agent, Capabilities, Request } from "@/features/agent/contract";
import { boxBeside, timelineBeside } from "@/features/agent/conversation/boxes";
import { namesOf, useWorkFolder } from "@/features/agent/conversation/folder";
import { sideHold } from "@/features/agent/conversation/rewind";
import { useAgentStore } from "@/features/agent/store";
import { focusIsLost } from "@/lib/focus-lost";
import { ApprovalCard } from "./ApprovalCard";
import { QuestionCard } from "./QuestionCard";

const NONE: Request[] = [];
const NO_IDS: string[] = [];
const NO_AGENTS: Agent[] = [];
const NOTHING: Pick<Capabilities, "declineFeedback"> = {
  declineFeedback: false,
};
/** The dialog a card opened, which stands outside it on the page. */
const REVIEW = "[data-agent-request-review]";

/** The open requests of a session, oldest first. */
export function RequestDock({
  sessionId,
  asideOf,
}: {
  sessionId: string;
  /** The session beside it, for a side chat. */
  asideOf?: string;
}) {
  const requests = useAgentStore((s) => s.open[sessionId]?.requests ?? NONE);
  const record = useAgentStore((s) => s.open[sessionId]?.record);
  const folder = useWorkFolder(sessionId);
  /** Who asked each of them. The turns change with every word, this doesn't. */
  const agents = useAgentStore(
    useShallow((s) => {
      const session = s.open[sessionId];
      return session
        ? session.requests.map((one) => agentOf(session, one))
        : NO_AGENTS;
    }),
  );
  const heldElsewhere = useAgentStore(
    (s) => s.open[sessionId]?.heldElsewhere ?? false,
  );
  /** An answer after its turn starts one, which a side chat can't have now. */
  const nextTurnHold = useAgentStore((s) =>
    asideOf === undefined ? null : sideHold(s, asideOf),
  );
  const capabilities = useAgentStore(
    (s) => s.open[sessionId]?.capabilities ?? NOTHING,
  );
  const answered = useAgentStore((s) => s.answered[sessionId] ?? NO_IDS);
  const hasText = useAgentStore((s) => !!s.drafts[sessionId]?.text.trim());
  const meant = useAgentStore((s) => s.drafts[sessionId]?.meant ?? null);
  const box = useBoxState(sessionId);
  const below = textAnswers(
    { requests, capabilities },
    {
      hasText,
      meant,
      aim: box.aim,
      answered,
      isTaken: heldElsewhere || box.recalling || box.editing !== null,
    },
  );
  const cardOf = ({ id }: Request) => ({
    heldElsewhere,
    isAnsweredBelow: below.now === id,
    onAnswerBelow: below.offers.includes(id)
      ? () => answerBelow(sessionId, id)
      : undefined,
  });
  const dockRef = useRef<HTMLDivElement>(null);
  const known = useRef<ReadonlySet<string> | null>(null);
  /** A card left with focus inside it. */
  const owesFocus = useRef(false);

  // Its cleanup runs before the card leaves the page, so focus can still be told.
  const cardRef = useCallback(
    (node: HTMLDivElement) => () => {
      const focused = document.activeElement;
      if (node.contains(focused) || focused?.closest(REVIEW))
        owesFocus.current = true;
    },
    [],
  );

  useLayoutEffect(() => {
    const before = known.current;
    const now = new Set(requests.map(({ id }) => id));
    known.current = now;
    const owes = owesFocus.current;
    owesFocus.current = false;
    const dock = dockRef.current;
    if (!before || !dock) return;
    const isGone = [...before].some((id) => !now.has(id));
    if (isGone && owes && focusIsLost()) {
      const next = dock.querySelector("[data-agent-request-card]");
      if (!landFocus(next ?? boxBeside(dock))) landFocus(timelineBeside(dock));
      return;
    }
    const opened = requests.find(({ id }) => !before.has(id));
    // Never from a text field, not even an empty one: the next keys are meant for it.
    if (opened && focusIsLost())
      landFocus(
        dock.querySelector(
          `[data-agent-request-card="${CSS.escape(opened.id)}"]`,
        ),
      );
  }, [requests]);

  return (
    <div ref={dockRef} className="flex flex-col gap-2 empty:hidden">
      {record &&
        requests.map((request, index) => (
          <div key={request.id} ref={cardRef}>
            {request.type === "approval" ? (
              <ApprovalCard
                sessionId={sessionId}
                request={request}
                agent={agents[index]}
                folders={namesOf(folder, record)}
                {...cardOf(request)}
              />
            ) : (
              <QuestionCard
                sessionId={sessionId}
                request={request}
                agent={agents[index]}
                nextTurnHold={nextTurnHold}
                {...cardOf(request)}
              />
            )}
          </div>
        ))}
    </div>
  );
}
