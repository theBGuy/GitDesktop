import { SparkleIcon } from "@phosphor-icons/react";
import { type ReactNode, useId, useState } from "react";
import { ignoreHeldEnter } from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Radio, RadioGroup } from "@/components/ui/radio-group";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import {
  AS_IT_IS,
  allCommits,
  COMMIT,
  COMMIT_DESCRIPTION,
  COMMIT_TITLE,
  COMMITS,
  GENERATE,
  GENERATE_FOR_COMMIT,
  GENERATE_WORDS,
  NEW_TITLE,
  ONE_COMMIT,
  SET_UP_AI_WORDS,
  STAGED_TOO,
  TITLE_REQUIRED,
} from "@/features/agent/words/branch";
import {
  asksWords,
  type CommitsPart,
  offersPick,
  shownWords,
  type WordsForm,
} from "./branch-form";
import { type DialogGenerate, GENERATES_ATTR } from "./use-dialog-generate";

/** What a dialog says of the session's commits: one line why they stay as they are, or the
 *  words of the one commit, with the choice above them where there is one. */
export function CommitWordsFields({
  titleId,
  part,
  form,
  onChange,
  takesStaged,
  wasPressed,
  readOnly,
  children,
}: {
  /** The title input's, for a landing on it. */
  titleId: string;
  part: CommitsPart;
  form: WordsForm;
  onChange: (change: Partial<WordsForm>) => void;
  /** The one commit takes staged files along. */
  takesStaged: boolean;
  /** The user tried to go on, so an untouched empty title is called missing too. */
  wasPressed: boolean;
  /** While the press runs, so that what shows is what was sent. */
  readOnly: boolean;
  /** Their Generate. */
  children?: ReactNode;
}) {
  const ids = useId();
  // A choice that was made stays in sight, whatever the commits are by now, and for good: a pick
  // that took it away would take the focus along.
  const [wasLeft, setWasLeft] = useState(false);
  if (form.pick === "all" && !wasLeft) setWasLeft(true);
  if (part.type === "none") return null;
  if (part.type === "line")
    return <p className="text-pretty text-muted-foreground">{part.text}</p>;
  const { commits } = part;
  const { title, description } = shownWords(form, commits);
  const isSeveral = commits.count > 1;
  const isMissing =
    title.trim() === "" && (form.title !== null || wasPressed) && !readOnly;
  const notes = [
    ...(isMissing ? [`${ids}-blank`] : []),
    ...(takesStaged ? [`${ids}-staged`] : []),
  ];
  return (
    <div
      className="flex min-w-0 flex-col gap-4"
      {...{ [GENERATES_ATTR]: "words" }}
    >
      {(wasLeft || offersPick(commits)) && (
        <div className="flex flex-col gap-1.5">
          <Label id={`${ids}-pick`}>{isSeveral ? COMMITS : COMMIT}</Label>
          <RadioGroup
            aria-labelledby={`${ids}-pick`}
            value={form.pick}
            onValueChange={(pick: WordsForm["pick"]) => onChange({ pick })}
            readOnly={readOnly}
          >
            <label className="flex items-center gap-2">
              <Radio value="one" />
              {isSeveral ? ONE_COMMIT : NEW_TITLE}
            </label>
            <label className="flex items-center gap-2">
              <Radio value="all" />
              {isSeveral ? allCommits(commits.count) : AS_IT_IS}
            </label>
          </RadioGroup>
        </div>
      )}
      {asksWords(form.pick, part) && (
        <>
          <div data-dialog-field className="flex flex-col gap-1.5">
            <Label htmlFor={titleId}>{COMMIT_TITLE}</Label>
            <Input
              id={titleId}
              value={title}
              onChange={(e) => onChange({ title: e.target.value })}
              readOnly={readOnly}
              autoComplete="off"
              aria-required
              aria-invalid={isMissing || undefined}
              aria-describedby={notes.join(" ") || undefined}
            />
            {isMissing && (
              <p id={`${ids}-blank`} className="text-destructive">
                {TITLE_REQUIRED}
              </p>
            )}
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${ids}-description`}>{COMMIT_DESCRIPTION}</Label>
            <Textarea
              id={`${ids}-description`}
              value={description}
              onChange={(e) => onChange({ description: e.target.value })}
              readOnly={readOnly}
              rows={3}
              className="resize-none"
            />
          </div>
          <div className="-mt-2 empty:hidden">{children}</div>
          {takesStaged && (
            <p
              id={`${ids}-staged`}
              className="text-pretty text-muted-foreground"
            >
              {STAGED_TOO}
            </p>
          )}
        </>
      )}
    </div>
  );
}

/** Generates the one commit's title and description from what the commits change. */
export function GenerateWords({
  generate: { aiEnabled, aiConfigured, words, setUpAi },
  hint,
  heldReason,
  requestClose,
}: {
  generate: DialogGenerate;
  hint: string;
  heldReason: string | null;
  /** The dialog's guard's, for "Set up AI". */
  requestClose: () => void;
}) {
  if (!aiEnabled) return null;
  const look = {
    type: "button",
    variant: "ghost",
    size: "xs",
    className: "text-muted-foreground",
    // Start and stop are one button, which a held Enter would press in turns.
    onKeyDown: ignoreHeldEnter,
  } as const;
  const isReady = words.action.enabled && heldReason === null;
  return (
    <div className="flex justify-end">
      {!aiConfigured ? (
        <DisabledReasonButton
          {...look}
          disabled={heldReason !== null}
          reason={heldReason}
          onClick={() => setUpAi(requestClose)}
        >
          <SparkleIcon data-icon="inline-start" />
          {SET_UP_AI_WORDS}
        </DisabledReasonButton>
      ) : words.isGenerating ? (
        // The same component as the two others, so that the focus stays on it.
        <DisabledReasonButton {...look} onClick={words.cancel}>
          <Spinner data-icon="inline-start" />
          Generating…
        </DisabledReasonButton>
      ) : (
        <DisabledReasonButton
          {...look}
          disabled={!isReady}
          reason={heldReason}
          title={isReady ? `${GENERATE_WORDS}${hint}` : GENERATE_WORDS}
          onClick={words.action.run}
        >
          <SparkleIcon data-icon="inline-start" />
          {GENERATE}
          <span className="sr-only">{GENERATE_FOR_COMMIT}</span>
        </DisabledReasonButton>
      )}
    </div>
  );
}
