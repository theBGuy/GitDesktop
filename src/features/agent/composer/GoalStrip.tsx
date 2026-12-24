import { type ReactNode, useId } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import type { Goal } from "@/features/agent/contract";
import {
  closeGoal,
  goOnWithGoal,
  stopGoal,
} from "@/features/agent/store/actions";
import { type GoalWords, goalLine } from "@/features/agent/words/goal";
import { clipTitleFromText } from "@/lib/clip-title";
import { Strip } from "./Strip";

/** What the session works toward, or how that ended, above its box. */
export function GoalStrip({
  sessionId,
  goal,
  words,
  hold,
  goOnHold,
}: {
  sessionId: string;
  goal: Goal;
  words: GoalWords;
  /** Why none of its buttons works now. */
  hold: string | null;
  /** Why the goal can't be taken up again now. */
  goOnHold: string | null;
}) {
  const textId = useId();
  const button = (
    label: string,
    why: string | null,
    run: () => void,
    variant: "outline" | "ghost" = "outline",
  ): ReactNode => (
    <DisabledReasonButton
      key={label}
      size="xs"
      variant={variant}
      aria-describedby={textId}
      disabled={why !== null}
      reason={why}
      // The second click of a double one lands on the button that took its place.
      onClick={(e) => {
        if (e.detail < 2) run();
      }}
    >
      {label}
    </DisabledReasonButton>
  );
  return (
    <Strip
      id={textId}
      action={
        <div className="flex shrink-0 gap-1.5 @max-[30rem]/composer:basis-full">
          {goal.state === "active" ? (
            button("Stop goal", hold, () => void stopGoal(sessionId, goal.text))
          ) : (
            <>
              {words.canGoOn
                ? button(
                    "Go on",
                    goOnHold,
                    () => void goOnWithGoal(sessionId, goal.text),
                  )
                : null}
              {button("Close", hold, () => void closeGoal(sessionId), "ghost")}
            </>
          )}
        </div>
      }
    >
      {words.goal === undefined ? (
        <span className="wrap-anywhere">{words.text}</span>
      ) : (
        <span className="flex gap-1.5">
          <span className="shrink-0 tabular-nums">{words.text}</span>{" "}
          <span
            dir="auto"
            onMouseEnter={clipTitleFromText}
            className="min-w-0 truncate"
          >
            {/* A screen reader reads it with each button. */}
            {goalLine(words.goal)}
          </span>
        </span>
      )}
      {words.more ? (
        <span className="block text-muted-foreground"> {words.more}</span>
      ) : null}
    </Strip>
  );
}
