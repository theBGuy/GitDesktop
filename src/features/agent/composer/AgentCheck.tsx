import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type {
  Agent,
  Capabilities,
  Permission,
  SessionRecord,
} from "@/features/agent/contract";
import { AGENT_LABEL } from "@/features/agent/words/copy";
import { checkoutLines, permissionHelp } from "@/features/agent/words/timeline";
import type { AgentKind } from "@/lib/ai/agent";
import { presentError } from "@/lib/error-summary";
import { AgentNote } from "./AgentNote";
import { capabilitiesOptions } from "./capabilities";
import { containerHold } from "./isolation";
import { say } from "./pending";
import {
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
  /** For a check that starts work at once: the permission the page names for it now. An
   *  agent that would run at another one, or has something to say about its own, then asks
   *  for a press too. */
  shown?: Permission | null;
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
  // The answer can take seconds, and by then what it is about has changed.
  const latest = useRef({ record, shown, modelFor, refusal, onGo });
  useEffect(() => {
    latest.current = { record, shown, modelFor, refusal, onGo };
  });

  async function pick(agent: AgentKind) {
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
    try {
      const said = await queryClient.fetchQuery(
        capabilitiesOptions(agent, record.isolation, "edit"),
      );
      if (asked.current !== attempt) return;
      const capabilities = forModel(said, latest.current.modelFor(agent));
      const { permissions } = capabilities;
      const { permission: from, workspace } = latest.current.record ?? record;
      const fits = fittingFor(from, permissions);
      const text = latest.current.refusal(capabilities, agent);
      const starts = shown !== undefined;
      const others = starts ? otherNotes(capabilities) : [];
      /** What the level means with this agent: the page still shows the other one's line. */
      const meaning = (one: Permission) =>
        permissionHelp(one, {
          isolation: record.isolation,
          agent,
          workspace: workspace.mode,
          approvals: capabilities.approvals,
        });
      const unread =
        starts && fits === from
          ? [
              ...checkoutLines(agent, fits, workspace.mode),
              ...notesFor(capabilities, fits),
              ...others,
            ]
          : [];
      const isNamed = !starts || latest.current.shown === from;
      if (text !== null) {
        step = { type: "refused", text };
        missed = text;
      } else if (fits === from && isNamed && unread.length === 0 && stands()) {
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
          if (fits === from)
            return starts
              ? [
                  runsAtText(agent, fits),
                  meaning(fits),
                  ...notesFor(capabilities, fits),
                  ...others,
                ]
              : [];
          return [
            lossOf(agent, from, fits),
            ...notesFor(capabilities, from),
            ...(starts ? [meaning(fits)] : []),
            ...notesFor(capabilities, fits),
            ...others,
          ];
        })();
        step = {
          type: "asks",
          capabilities,
          notes: eachOnce(notes),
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

  return {
    pick,
    /** A question nobody sees any more is a no; a check that runs still ends in a word. */
    close: () => {
      isClosed.current = true;
      if (next?.step.type !== "asking") setNext(null);
    },
    /** Drops the check, and answers which agent it was still asking. */
    cancel: (): AgentKind | null => {
      const agent = asked.current?.agent ?? null;
      asked.current = null;
      setNext(null);
      return agent;
    },
    /** Rendered while empty too, so its place takes the gap around it back then. */
    note: (
      <div role="status" className="flex flex-col gap-1.5">
        {next ? (
          <CheckStep
            agent={next.agent}
            step={next.step}
            verb={verb}
            onGo={(capabilities, permission) => {
              // A file can have joined since.
              const text = refusal(capabilities, next.agent);
              setNext(
                text === null
                  ? null
                  : { agent: next.agent, step: { type: "refused", text } },
              );
              if (text === null) onGo(next.agent, permission);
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
    capabilities: Capabilities,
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
                onClick={() => onGo(step.capabilities, one)}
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
