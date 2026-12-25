import {
  CheckSquareIcon,
  CircleIcon,
  type Icon,
  RadioButtonIcon,
  SquareIcon,
} from "@phosphor-icons/react";
import { type KeyboardEvent, useId, useState } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Input } from "@/components/ui/input";
import { isTurnOver } from "@/features/agent/composer/state";
import type { Agent, Question, SubQuestion } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { AGENT_LABEL } from "@/features/agent/words/copy";
import { listKeyboardNav } from "@/lib/list-keyboard-nav";
import { cn } from "@/lib/utils";
import { keepPicks, type Picks, useKeptPicks } from "./answers";
import { CardNote, KeyHint, RequestCard, useReply } from "./card";
import { useCardShortcuts } from "./shortcuts";
import { useCardSight, useNote } from "./use-card-sight";
import { Visible } from "./visible";

/** The keys that pick an option; the ones after them have none. */
const MAX_DIGIT = 9;

const MARK: Record<"one" | "many", Record<"on" | "off", Icon>> = {
  one: { on: RadioButtonIcon, off: CircleIcon },
  many: { on: CheckSquareIcon, off: SquareIcon },
};

const recommended = ({ options, multi }: SubQuestion): Picks => {
  const labels = options.filter((one) => one.recommended).map((o) => o.label);
  return { labels: multi ? labels : labels.slice(0, 1), text: "" };
};

const isAnswered = ({ labels, text }: Picks) =>
  labels.length > 0 || text.trim() !== "";

/** Whether the own words are part of the answer. Of a single choice they are all of it or
 *  nothing: the agent would read both as one. */
const saysOwn = ({ multi }: SubQuestion, { labels, text }: Picks) =>
  text.trim() !== "" && (multi || labels.length === 0);

function picked(question: SubQuestion, picks: Picks, label: string): Picks {
  if (!question.multi) return { ...picks, labels: [label] };
  const labels = question.options
    .map((option) => option.label)
    .filter((one) =>
      one === label ? !picks.labels.includes(one) : picks.labels.includes(one),
    );
  return { ...picks, labels };
}

/** Typing an answer takes back a single pick. */
const typed = ({ multi }: SubQuestion, picks: Picks, text: string): Picks => ({
  text,
  labels: multi || !text.trim() ? picks.labels : [],
});

function SubQuestionBlock({
  question,
  picks,
  firstDigit,
  named,
  ownText,
  agent,
  onChange,
}: {
  question: SubQuestion;
  picks: Picks;
  /** The key of its first option: keys count on over the questions of a card. */
  firstDigit: number;
  /** False when the card's title is this question already. */
  named: boolean;
  ownText: boolean;
  agent: Agent;
  onChange: (picks: Picks) => void;
}) {
  const nameId = useId();
  const unusedId = useId();
  const { options, multi, text } = question;
  const pickedAt = options.findIndex(({ label }) =>
    picks.labels.includes(label),
  );
  const [cursor, setCursor] = useState(Math.max(pickedAt, 0));
  const stop = !multi && pickedAt >= 0 ? pickedAt : cursor;
  const naming = named ? { "aria-labelledby": nameId } : { "aria-label": text };
  const isOwn = saysOwn(question, picks);
  const isUnused = !isOwn && picks.text.trim() !== "";
  const OwnMark = MARK[multi ? "many" : "one"][isOwn ? "on" : "off"];
  return (
    <div className="flex flex-col gap-1.5">
      {named && (
        <p id={nameId} className="wrap-break-word">
          <Visible text={text} />
        </p>
      )}
      {options.length > 0 && (
        <div
          role={multi ? "group" : "radiogroup"}
          {...naming}
          onKeyDown={listKeyboardNav({
            items: options.map((_, index) => index),
            activeIndex: stop,
            onActivate: (index) => {
              setCursor(index);
              if (!multi)
                onChange(picked(question, picks, options[index].label));
            },
            rowKey: String,
          })}
          className="divide-y border"
        >
          {options.map(({ label, detail, recommended: isBest }, index) => {
            const on = picks.labels.includes(label);
            const digit = firstDigit + index;
            const Mark = MARK[multi ? "many" : "one"][on ? "on" : "off"];
            return (
              <button
                key={index}
                type="button"
                role={multi ? "checkbox" : "radio"}
                aria-checked={on}
                data-row={index}
                tabIndex={index === stop ? 0 : -1}
                onFocus={() => setCursor(index)}
                onClick={() => onChange(picked(question, picks, label))}
                className={cn(
                  "flex w-full items-start gap-2 px-2.5 py-2 text-left leading-4.5 outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
                  on ? "bg-accent text-accent-foreground" : "hover:bg-muted/60",
                )}
              >
                <span className="flex h-4.5 shrink-0 items-center gap-2">
                  <span className="inline-block w-[1ch]">
                    {digit <= MAX_DIGIT && <KeyHint>{digit}</KeyHint>}
                  </span>
                  <Mark
                    aria-hidden
                    weight={on ? "fill" : "regular"}
                    className="size-3.5"
                  />
                </span>
                <span className="flex min-w-0 flex-1 flex-wrap gap-x-3">
                  <span className="max-w-full basis-42 font-medium wrap-break-word">
                    <Visible text={label} />
                  </span>
                  {(detail || isBest) && (
                    <span
                      className={cn(
                        "min-w-0 flex-1 basis-60 wrap-break-word",
                        !on && "text-muted-foreground",
                      )}
                    >
                      <Visible
                        text={[
                          detail,
                          isBest && `${AGENT_LABEL[agent]} recommends this.`,
                        ]
                          .filter(Boolean)
                          .join(" ")}
                      />
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}
      {ownText && (
        <div className="relative">
          {options.length > 0 && (
            // In line with the marks of the options.
            <span className="pointer-events-none absolute inset-y-0 left-2.75 flex items-center gap-2">
              <span className="inline-block w-[1ch]" />
              <OwnMark
                aria-hidden
                weight={isOwn ? "fill" : "regular"}
                className={cn("size-3.5", !isOwn && "text-muted-foreground")}
              />
            </span>
          )}
          <Input
            value={picks.text}
            onChange={(e) => onChange(typed(question, picks, e.target.value))}
            aria-label={`Your own answer to “${text}”`}
            aria-describedby={isUnused ? unusedId : undefined}
            placeholder={
              options.length > 0
                ? "Or type your own answer…"
                : "Type your answer…"
            }
            className={cn(
              options.length > 0 && "pl-[calc(1ch+2.5rem)]",
              isOwn && options.length > 0 && "bg-accent dark:bg-accent",
              isUnused && "pr-18 text-muted-foreground",
            )}
          />
          {isUnused && (
            <>
              {/* Inside the field: a line of its own would move the buttons. */}
              <span
                aria-hidden
                className="pointer-events-none absolute inset-y-0 right-2.75 flex items-center text-[11px] text-muted-foreground"
              >
                Not sent
              </span>
              <span id={unusedId} className="sr-only">
                Not sent while an option is picked. Type here to use this
                instead.
              </span>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** The agent asks something. With one question that takes text, the message box below is
 *  its text field. */
export function QuestionCard({
  sessionId,
  request,
  agent,
  heldElsewhere,
  nextTurnHold,
  isAnsweredBelow,
  onAnswerBelow,
}: {
  sessionId: string;
  request: Question;
  agent: Agent;
  heldElsewhere: boolean;
  /** Why an answer can't start a turn now, or null. */
  nextTurnHold: string | null;
  /** What is typed into the message box answers it. */
  isAnsweredBelow: boolean;
  /** Makes it so; absent when it is so, or when no text gets through. */
  onAnswerBelow?: () => void;
}) {
  const { questions } = request;
  const { send, held: replyHeld } = useReply(
    sessionId,
    request.id,
    heldElsewhere,
  );
  const sight = useCardSight();
  const { note, say } = useNote();
  // It counts among the cards on screen, and takes none of the shortcuts.
  useCardShortcuts(sight.cardRef, {}, say);
  const isOver = useAgentStore(({ open }) => {
    const session = open[sessionId];
    return session !== undefined && isTurnOver(session, request);
  });
  const held = replyHeld ?? (isOver ? nextTurnHold : null);
  const next = useAgentStore((s) => s.open[sessionId]?.record.agent) ?? agent;
  const kept = useKeptPicks(sessionId, request.id);
  const answers =
    kept?.length === questions.length ? kept : questions.map(recommended);
  const isOne = questions.length === 1;
  const whatNow = (() => {
    if (!isOver) return `${AGENT_LABEL[agent]} keeps going while you decide.`;
    const to = next === agent ? "out" : `to ${AGENT_LABEL[next]}`;
    return `This turn is over. ${nextTurnHold ?? `Your answer goes ${to} as your next message.`}`;
  })();
  const change = (at: number, picks: Picks) =>
    keepPicks(sessionId, request.id, answers, at, picks);
  /** Every option of the card, in the order of its keys. */
  const options = questions.flatMap((question, at) =>
    question.options.map(({ label }) => ({ question, at, label })),
  );
  const complete = answers.every(isAnswered);
  const hasBody = !isOne || options.length > 0 || !request.blocking;
  const answerHere = !isOne || questions[0].options.length > 0;
  const submit = () =>
    void send({
      type: "answer",
      answers: questions.map(({ id }, at) => {
        const { labels, text } = answers[at];
        return {
          questionId: id,
          labels,
          ...(saysOwn(questions[at], answers[at]) && { text: text.trim() }),
        };
      }),
    });
  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === "Enter") {
      // On a button it presses that button, as anywhere.
      const isButton =
        e.target instanceof Element &&
        e.target.closest("button") !== null &&
        e.target.closest("[data-row]") === null;
      return isButton || !complete || held !== null ? null : submit;
    }
    const digit = Number(e.key);
    const option = digit <= MAX_DIGIT ? options[digit - 1] : undefined;
    if (!option) return null;
    const { question, at, label } = option;
    return () => change(at, picked(question, answers[at], label));
  };
  return (
    <RequestCard
      request={request}
      agent={agent}
      sight={sight}
      say={say}
      onKey={onKey}
    >
      {hasBody && (
        <div className="relative flex max-h-[45cqh] flex-col gap-2.5 overflow-y-auto border-b px-3 pb-2.5 short-pane:max-h-[30cqh]">
          {questions.map((question, at) => (
            <SubQuestionBlock
              key={question.id}
              question={question}
              picks={answers[at]}
              firstDigit={
                1 +
                questions
                  .slice(0, at)
                  .reduce((sum, one) => sum + one.options.length, 0)
              }
              named={!isOne}
              ownText={!isOne && question.allowText}
              agent={agent}
              onChange={(picks) => change(at, picks)}
            />
          ))}
          {!request.blocking && (
            <p className="text-[11px] text-muted-foreground">{whatNow}</p>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 px-3 pt-2 pb-3">
        {answerHere && (
          <DisabledReasonButton
            size="sm"
            disabled={held !== null || !complete}
            reason={
              held ??
              (isOne ? "Pick an answer first." : "Answer every question first.")
            }
            onClick={submit}
          >
            Send answer
            <KeyHint>Enter</KeyHint>
          </DisabledReasonButton>
        )}
        {onAnswerBelow ? (
          <DisabledReasonButton
            size="sm"
            variant={answerHere ? "outline" : "default"}
            disabled={held !== null}
            reason={held}
            onClick={onAnswerBelow}
          >
            Answer…
          </DisabledReasonButton>
        ) : null}
        <DisabledReasonButton
          size="sm"
          variant="outline"
          disabled={held !== null}
          reason={held}
          onClick={() => void send({ type: "skip" })}
        >
          Skip
        </DisabledReasonButton>
        <CardNote
          note={note}
          hint={
            isAnsweredBelow && !answerHere
              ? "Type your answer below."
              : undefined
          }
        />
      </div>
    </RequestCard>
  );
}
