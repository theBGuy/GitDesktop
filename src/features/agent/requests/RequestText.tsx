import type {
  Agent,
  Approval,
  ApprovalOption,
} from "@/features/agent/contract";
import {
  comparable,
  shownFile,
  shownPath,
} from "@/features/agent/conversation/paths";
import { AGENT_LABEL } from "@/features/agent/words/copy";
import { APPROVAL_EFFECT_LABEL } from "@/features/agent/words/timeline";
import { ProposedChanges } from "./ProposedChanges";
import { LINES } from "./use-request-fit";
import { Visible } from "./visible";

/** A longer one stands above the buttons, where it can be read. */
const BUTTON_CHARS = 48;

export const hasLongLabel = ({ label = "" }: ApprovalOption) =>
  label.length > BUTTON_CHARS;

/** A shorter run of empty lines stays as it is. */
const MIN_EMPTY = 3;

/** A command with each longer run of empty lines as one line that counts them, so what
 *  comes behind it stays close. A line with anything in it but plain spaces and tabs isn't
 *  empty: the rest shows as codes. */
function Command({ text }: { text: string }) {
  const parts: { lines: string[]; isEmpty: boolean }[] = [];
  // One break at the very end ends the last line, and starts none.
  const whole = text.replaceAll("\r\n", "\n").replace(/\n$/, "");
  for (const line of whole.split("\n")) {
    const isEmpty = /^[ \t]*$/.test(line);
    const last = parts.at(-1);
    if (last?.isEmpty === isEmpty) last.lines.push(line);
    else parts.push({ lines: [line], isEmpty });
  }
  return parts.map(({ lines, isEmpty }, index) =>
    isEmpty && lines.length >= MIN_EMPTY ? (
      <span
        key={index}
        data-request-folded={lines.length}
        className="block text-muted-foreground"
      >
        {`${lines.length} empty lines`}
      </span>
    ) : (
      // A block of its own, so it needs no line break before or behind it.
      <span key={index} className="block">
        <Visible text={lines.join("\n")} as="command" />
        {/* The browser gives a last empty line no room of its own. */}
        {lines.at(-1) === "" && "\n"}
      </span>
    ),
  );
}

const plain = (path: string) => comparable(path).replace(/\/+$/, "");

/** Everything an approval says below its title. */
export function RequestText({
  request,
  options,
  agent,
  folders,
}: {
  request: Approval;
  options: ApprovalOption[];
  agent: Agent;
  /** The names of the session's folder; the command's own is named only when it is
   *  another. */
  folders: string[];
}) {
  const { cwd, action, changes = [], why, asks } = request;
  const { command, reason } = asks ? {} : request;
  // One with its lines has its name above them.
  const paths = (request.paths ?? []).filter(
    (path) => !changes.some((change) => change.path === path),
  );
  const isElsewhere =
    cwd && !folders.some((folder) => plain(folder) === plain(cwd));
  return (
    <>
      {asks && (
        <div
          role="group"
          aria-label={`The task for ${AGENT_LABEL[asks.agent]}`}
          className="border bg-background px-2.5 py-2 leading-4"
        >
          <p
            {...LINES}
            dir="auto"
            className="wrap-anywhere whitespace-pre-wrap"
          >
            <Visible text={asks.task} />
          </p>
        </div>
      )}
      {command && (
        <pre
          dir="ltr"
          className="border bg-background px-2.5 py-2 font-[inherit] leading-4 wrap-anywhere whitespace-pre-wrap"
        >
          <code {...LINES} className="block font-[inherit]">
            <Command text={command} />
          </code>
        </pre>
      )}
      {command && isElsewhere && (
        <div
          {...LINES}
          className="flex gap-1.5 text-[11px] leading-4 text-muted-foreground"
        >
          <span className="shrink-0">Runs in</span>
          <span dir="ltr" className="min-w-0 wrap-anywhere">
            <Visible text={shownPath(cwd, folders)} as="path" />
          </span>
        </div>
      )}
      {paths.length > 0 && (
        <ul
          {...LINES}
          dir="ltr"
          className="text-[11px] leading-4 wrap-anywhere whitespace-pre-wrap"
        >
          {paths.map((path) => (
            <li key={path}>
              <Visible text={shownFile(path, folders)} as="path" />
            </li>
          ))}
        </ul>
      )}
      <ProposedChanges changes={changes} folders={folders} />
      {action === "edit" && changes.length === 0 && (
        <p {...LINES} className="text-[11px] leading-4">
          The agent sent no lines with this request.
        </p>
      )}
      {options.filter(hasLongLabel).map(({ id, effect, label = "" }) => (
        <div key={id} {...LINES} className="text-[11px] leading-4">
          <p className="text-muted-foreground">
            {`“${APPROVAL_EFFECT_LABEL[effect]}” means:`}
          </p>
          <p className="wrap-anywhere whitespace-pre-wrap">
            <Visible text={label} />
          </p>
        </div>
      ))}
      {why && (
        <p
          {...LINES}
          className="text-[11px] leading-4 wrap-break-word text-muted-foreground"
        >
          {why}
        </p>
      )}
      {reason && (
        // Its own box: joined to our sentence, it could speak as GitDesktop.
        <div
          role="group"
          aria-label={`${AGENT_LABEL[agent]}'s reason`}
          className="border px-2.5 py-1.5 text-[11px] leading-4"
        >
          <div {...LINES}>
            <p aria-hidden className="text-muted-foreground">
              {`${AGENT_LABEL[agent]}'s reason`}
            </p>
            <p className="wrap-anywhere whitespace-pre-wrap">
              <Visible text={reason} />
            </p>
          </div>
        </div>
      )}
    </>
  );
}
