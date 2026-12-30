import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { Button } from "@/components/ui/button";
import type {
  Agent,
  Capabilities,
  Permission,
  SessionRecord,
} from "@/features/agent/contract";
import { AGENT_LABEL } from "@/features/agent/words/copy";
import { permissionHelp } from "@/features/agent/words/timeline";
import type { AgentKind } from "@/lib/ai/agent";
import { presentError } from "@/lib/error-summary";
import { AgentNote } from "./AgentNote";
import { capabilitiesOptions } from "./capabilities";
import { containerHold } from "./isolation";
import { detailOf } from "./Permission";
import { say } from "./pending";
import {
  aboutEditing,
  eachOnce,
  fittingFor,
  forModel,
  looserText,
  lossOf,
  notesFor,
  otherNotes,
  pickText,
  quoted,
  runsAtText,
} from "./start-choices";

type Step =
  | { type: "asking" }
  | { type: "refused"; text: string }
  | {
      type: "asks";
      capabilities: Capabilities;
      notes: string[];
      /** The session's permission it was asked for. */
      from: Permission;
      /** The permissions it can go on with; undefined = the session's own. More than one
       *  only when all of them are looser, which is for the user to pick. */
      permissions: (Permission | undefined)[];
      isLooser: boolean;
    };

/** Asks another agent what it can do at Edit before a session goes on with it. What the
 *  session loses is said first, and then waits for a press. */
export function useAgentCheck({
  record,
  verb,
  unchanged,
  shown,
  modelFor,
  refusal = () => null,
  mayGo = () => () => true,
  onGo,
}: {
  record:
    | Pick<SessionRecord, "id" | "isolation" | "permission" | "workspace">
    | undefined;
  /** On the button that goes on with it. */
  verb: (name: string) => string;
  /** What didn't happen, after "so". */
  unchanged: string;
  /** For a check that starts work at once: the permission the page names for it now, with the
   *  line it shows there. An agent for which either is another one, or that has something to
   *  say, then asks for a press too. */
  shown?: { permission: Permission; line: string | undefined } | null;
  /** The model it would go on with, read once it answered. Blank = its own choice. */
  modelFor: (agent: Agent) => string;
  /** Why the agent can't take over at all. */
  refusal?: (capabilities: Capabilities, agent: Agent) => string | null;
  /** Asked at the press: answers whether what was pressed still stands once the agent
   *  answered. When it doesn't, another press decides. */
  mayGo?: () => () => boolean;
  onGo: (agent: AgentKind, permission: Permission | undefined) => void;
}) {
  const queryClient = useQueryClient();
  const [next, setNext] = useState<{ agent: AgentKind; step: Step } | null>(
    null,
  );
  /** The latest pick, while its agent is asked. */
  const asked = useRef<{ agent: AgentKind } | null>(null);
  const isClosed = useRef(false);
  /** Ends a wait for a later answer. */
  const endWait = useRef<() => void>(undefined);
  const noteRef = useRef<HTMLDivElement>(null);
  // The answer can take seconds, and by then what it is about has changed.
  const latest = useRef({ record, shown, modelFor, refusal, onGo });
  useEffect(() => {
    latest.current = { record, shown, modelFor, refusal, onGo };
  });

  function close() {
    isClosed.current = true;
    endWait.current?.();
    setNext((now) => (now?.step.type === "asking" ? now : null));
  }
  // A page that goes, or that an `<Activity>` hides, shows no question either.
  const closeOnLeave = useRef(close);
  useEffect(() => {
    const leave = closeOnLeave.current;
    return () => leave();
  }, []);

  /** `isRepeat` = the permission changed under a question. What was pressed there named
   *  another one, so the new question stands whatever it says. */
  async function pick(agent: AgentKind, isRepeat = false) {
    if (!record) return;
    isClosed.current = false;
    const outside =
      record.isolation === "container" ? containerHold(agent) : null;
    if (outside) {
      asked.current = null;
      const text = `${outside} This session stays in its container.`;
      setNext({ agent, step: { type: "refused", text } });
      return;
    }
    const attempt = { agent };
    asked.current = attempt;
    setNext({ agent, step: { type: "asking" } });
    const stands = mayGo();
    let step: Step;
    /** The line for a reader who left before the answer came. */
    let missed: string;
    let mayGoOn = !isRepeat;
    const ask = () =>
      queryClient.fetchQuery(
        capabilitiesOptions(agent, record.isolation, "edit"),
      );
    const level = () => (latest.current.record ?? record).permission;
    try {
      let said = await ask();
      // Auto can still join the answer. The engine lets each request wait for that, and
      // gives up by itself. That can be long after the pick, so nothing is changed any more
      // once nobody looks: the answer that is there then makes it a question.
      while (
        asked.current === attempt &&
        !isClosed.current &&
        said.autoPending &&
        level() === "auto"
      ) {
        const left = new Promise<null>((resolve) => {
          endWait.current = () => resolve(null);
        });
        const later = await Promise.race([ask(), left]);
        if (later === null) {
          mayGoOn = false;
          break;
        }
        said = later;
      }
      if (asked.current !== attempt) return;
      const own = forModel(said, latest.current.modelFor(agent));
      const starts = shown !== undefined;
      const capabilities = starts ? aboutEditing(own) : own;
      const { permissions } = capabilities;
      const { permission: from, workspace } = latest.current.record ?? record;
      const fits = fittingFor(from, permissions);
      const text = latest.current.refusal(capabilities, agent);
      const others = starts ? otherNotes(capabilities, fits ?? null) : [];
      const place = {
        isolation: record.isolation,
        agent,
        workspace: workspace.mode,
        approvals: capabilities.approvals,
      };
      /** What the level means with this agent: the page still shows the other one's line. */
      const meaning = (one: Permission) => permissionHelp(one, place);
      const named = latest.current.shown;
      /** Nothing about the start is still unread. */
      const isKnown =
        !starts ||
        (named?.permission === from &&
          named.line === detailOf(from, place) &&
          notesFor(capabilities, from).length + others.length === 0);
      if (text !== null) {
        step = { type: "refused", text };
        missed = text;
      } else if (fits === from && isKnown && mayGoOn && stands()) {
        asked.current = null;
        setNext(null);
        latest.current.onGo(agent, undefined);
        return;
      } else {
        const isLooser = fits === undefined;
        const notes = (() => {
          if (isLooser)
            return [
              looserText({ agent, wanted: from, offered: permissions }),
              ...(starts
                ? permissions.map((one) =>
                    permissions.length > 1
                      ? `${quoted(one)}: ${meaning(one)}`
                      : meaning(one),
                  )
                : []),
              ...notesFor(capabilities, ...permissions),
              ...others,
            ];
          const rest = [
            ...(starts ? [meaning(fits)] : []),
            ...notesFor(capabilities, fits),
            ...others,
          ];
          if (fits === from) return [runsAtText(agent, fits), ...rest];
          const reasons = notesFor(capabilities, from);
          return [
            lossOf(agent, from, fits, reasons),
            ...rest.filter((one) => !reasons.includes(one)),
          ];
        })();
        step = {
          type: "asks",
          capabilities,
          notes: eachOnce(notes),
          from,
          permissions: isLooser
            ? permissions
            : [fits === from ? undefined : fits],
          isLooser,
        };
        missed = [`Nothing changed yet, so ${unchanged}.`, notes[0]]
          .filter(Boolean)
          .join(" ");
      }
    } catch (error) {
      if (asked.current !== attempt) return;
      missed = `${AGENT_LABEL[agent]} couldn't be checked, so ${unchanged}. ${presentError(error).summary}`;
      step = { type: "refused", text: missed };
    }
    asked.current = null;
    if (isClosed.current) say(record.id, missed);
    setNext(isClosed.current ? null : { agent, step });
  }

  /** The button that was pressed goes. From here the next Tab reaches what stands there then. */
  function keepFocus() {
    if (noteRef.current?.contains(document.activeElement))
      landFocus(noteRef.current);
  }

  return {
    pick,
    /** A question nobody sees any more is a no; a check that runs still ends in a word. */
    close,
    /** Drops the check, and answers which agent it was still asking. */
    cancel: (): AgentKind | null => {
      const agent = asked.current?.agent ?? null;
      asked.current = null;
      setNext(null);
      return agent;
    },
    /** Rendered while empty too, so its place takes the gap around it back then. */
    note: (
      <div
        ref={noteRef}
        role="status"
        tabIndex={-1}
        className="flex flex-col gap-1.5 outline-none"
      >
        {next ? (
          <CheckStep
            agent={next.agent}
            step={next.step}
            verb={verb}
            onGo={({ capabilities, from }, permission) => {
              const now = latest.current.record?.permission;
              if (now !== from) {
                keepFocus();
                void pick(next.agent, true);
                return;
              }
              // A file can have joined since.
              const text = refusal(capabilities, next.agent);
              if (text !== null) {
                keepFocus();
                setNext({ agent: next.agent, step: { type: "refused", text } });
                return;
              }
              // What it starts can still be refused, and then nothing else takes the focus.
              keepFocus();
              setNext(null);
              onGo(next.agent, permission);
            }}
          />
        ) : null}
      </div>
    ),
  };
}

function CheckStep({
  agent,
  step,
  verb,
  onGo,
}: {
  agent: AgentKind;
  step: Step;
  verb: (name: string) => string;
  onGo: (
    question: Extract<Step, { type: "asks" }>,
    permission: Permission | undefined,
  ) => void;
}) {
  const name = AGENT_LABEL[agent];
  switch (step.type) {
    case "asking":
      return (
        <p className="text-[11px] text-muted-foreground">
          Checking what {name} can do here.
        </p>
      );
    case "refused":
      return <p className="text-[11px] text-pretty">{step.text}</p>;
    case "asks":
      return (
        <>
          {step.notes.map((text) => (
            <AgentNote key={text} agent={agent} text={text} />
          ))}
          <div className="flex flex-wrap gap-1.5">
            {step.permissions.map((one) => (
              <Button
                key={one ?? "own"}
                size="xs"
                variant="outline"
                className="h-auto min-h-6 max-w-full shrink text-left whitespace-normal"
                onClick={() => onGo(step, one)}
              >
                {verb(name)}
                {step.isLooser && one ? `. ${pickText(one)}` : null}
              </Button>
            ))}
          </div>
        </>
      );
  }
}
