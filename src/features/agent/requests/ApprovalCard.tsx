import {
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Button } from "@/components/ui/button";
import type {
  Agent,
  Approval,
  ApprovalOption,
} from "@/features/agent/contract";
import { APPROVAL_EFFECT_LABEL } from "@/features/agent/words/timeline";
import { focusIsLost } from "@/lib/focus-lost";
import {
  CardNote,
  JUST_MOVED,
  KeyHint,
  RequestCard,
  useReply,
  WAS_HIDDEN,
} from "./card";
import { hasLongLabel, RequestText } from "./RequestText";
import { ReviewDialog } from "./ReviewDialog";
import { useCardShortcuts } from "./shortcuts";
import { useCardSight, useNote } from "./use-card-sight";
import { useRequestFit } from "./use-request-fit";
import { Visible } from "./visible";

/** One way to answer, named by what it does. */
function OptionButton({
  option,
  isMain,
  held,
  onPick,
  children,
}: {
  option: ApprovalOption;
  isMain: boolean;
  held: string | null;
  onPick: (option: ApprovalOption) => void;
  children?: ReactNode;
}) {
  return (
    <DisabledReasonButton
      size="sm"
      variant={isMain ? "default" : "outline"}
      disabled={held !== null}
      reason={held}
      onClick={() => onPick(option)}
      // A long label wraps in the card: the button is no wider than what holds it.
      wrapperClassName="max-w-full shrink"
      className="h-auto min-h-7 max-w-full shrink py-1 text-left whitespace-normal wrap-anywhere"
    >
      <span>
        <Visible
          text={
            (!hasLongLabel(option) && option.label) ||
            (APPROVAL_EFFECT_LABEL[option.effect] ?? "")
          }
        />
      </span>
      {children}
    </DisabledReasonButton>
  );
}

const isYes = ({ effect }: ApprovalOption) => effect !== "decline";

/** The agent asks before it goes further. A yes counts only while the whole request is in
 *  view; one too long for that is read, and allowed, in a dialog. */
export function ApprovalCard({
  sessionId,
  request,
  agent,
  folders,
  heldElsewhere,
  isAnsweredBelow,
  onAnswerBelow,
}: {
  sessionId: string;
  request: Approval;
  agent: Agent;
  /** The names of the session's folder. */
  folders: string[];
  heldElsewhere: boolean;
  /** What is typed into the message box declines it. */
  isAnsweredBelow: boolean;
  /** Makes it so; absent when it is so, or when no text gets through. */
  onAnswerBelow?: () => void;
}) {
  const { send, held } = useReply(sessionId, request.id, heldElsewhere);
  const sight = useCardSight();
  const { titleRef, textRef, actionsRef, cut } = useRequestFit();
  const { note, say } = useNote();
  const [reviews, setReviews] = useState(false);
  // One of a newer build has no known effect, so nobody could say what it does.
  const known = request.options.filter(
    ({ effect }) => APPROVAL_EFFECT_LABEL[effect] !== undefined,
  );
  const yes = known.filter(isYes);
  const no = known.filter((option) => !isYes(option));
  const options = [...yes, ...no];
  const main = options.find(({ effect }) => effect === "allowOnce");
  const review = (opens: boolean) => {
    if (!opens) sight.uncovered();
    setReviews(opens);
  };
  const allow = ({ id }: ApprovalOption) =>
    void send({ type: "approve", optionId: id });
  const choose = (option: ApprovalOption) => {
    if (cut && isYes(option)) {
      setReviews(true);
      return;
    }
    if (held !== null) return;
    if (!isYes(option)) void send({ type: "decline" });
    else if (sight.isInView()) {
      if (sight.isJustShown()) say(JUST_MOVED);
      else allow(option);
    } else {
      sight.showFromTop();
      // There is always a way to read it all.
      if (sight.isInView()) say(WAS_HIDDEN);
      else setReviews(true);
    }
  };

  // As a press on the button, with every check of one.
  const forSession = options.find(({ effect }) => effect === "allowSession");
  const decline = no.at(0);
  useCardShortcuts(
    sight.cardRef,
    held === null
      ? {
          ...(main && { "agent-allow-once": () => choose(main) }),
          ...(forSession && {
            "agent-allow-session": () => choose(forSession),
          }),
          ...(decline && { "agent-decline-request": () => choose(decline) }),
        }
      : {},
    say,
  );

  /** A button that had focus left with the card's form. */
  const owesFocus = useRef(false);
  const yesRef = useCallback(
    (node: HTMLDivElement) => () => {
      if (node.contains(document.activeElement)) owesFocus.current = true;
    },
    [],
  );
  const isWhole = cut === null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the card's form changed
  useLayoutEffect(() => {
    // Not to the button in its place, which does something else.
    if (owesFocus.current && focusIsLost()) landFocus(sight.cardRef.current);
    owesFocus.current = false;
  }, [isWhole]);

  const text = (
    <RequestText
      request={request}
      options={options}
      agent={agent}
      folders={folders}
    />
  );
  const button = (option: ApprovalOption) => (
    <OptionButton
      key={option.id}
      option={option}
      isMain={option === main}
      held={held}
      onPick={choose}
    >
      <KeyHint>{options.indexOf(option) + 1}</KeyHint>
    </OptionButton>
  );
  return (
    <>
      <RequestCard
        request={request}
        agent={agent}
        sight={sight}
        titleRef={titleRef}
        titleClass={cut ? "line-clamp-3" : undefined}
        say={say}
        onKey={(e) => {
          const option = options[Number(e.key) - 1];
          return option ? () => choose(option) : null;
        }}
      >
        <div className="overflow-clip px-3" style={{ maxHeight: cut?.height }}>
          <div ref={textRef} className="flex flex-col gap-2.5">
            {text}
          </div>
        </div>
        <div
          ref={actionsRef}
          className="flex flex-wrap items-center gap-2 px-3 pt-3 pb-3"
        >
          {cut && cut.more > 0 && (
            <p className="w-full border-t pt-1 text-[11px] leading-4 text-muted-foreground">
              {`${cut.more} more line${cut.more === 1 ? "" : "s"}`}
            </p>
          )}
          {/* Keyed apart: a press meant for one must never reach the other. */}
          <div
            key={isWhole ? "yes" : "review"}
            ref={yesRef}
            className="contents"
          >
            {cut ? (
              <Button
                size="sm"
                aria-haspopup="dialog"
                onClick={() => setReviews(true)}
              >
                {`Review all ${cut.lines} lines…`}
                <KeyHint>1</KeyHint>
              </Button>
            ) : (
              yes.map(button)
            )}
          </div>
          {no.map(button)}
          {onAnswerBelow ? (
            <DisabledReasonButton
              size="sm"
              variant="outline"
              disabled={held !== null}
              reason={held}
              onClick={onAnswerBelow}
            >
              Decline and say why…
            </DisabledReasonButton>
          ) : null}
          <CardNote
            note={note}
            longest={cut ? undefined : WAS_HIDDEN}
            hint={
              isAnsweredBelow
                ? "Or type a reply below to decline and say why."
                : undefined
            }
          />
        </div>
      </RequestCard>
      {/* Beside the card, whose keys and presses would hear the dialog's. */}
      <ReviewDialog
        open={reviews}
        onOpenChange={review}
        request={request}
        agent={agent}
        buttons={yes.map((option) => (
          <OptionButton
            key={option.id}
            option={option}
            isMain={option === main}
            held={held}
            onPick={(picked) => {
              review(false);
              allow(picked);
            }}
          />
        ))}
      >
        {text}
      </ReviewDialog>
    </>
  );
}
