import type { ProposedChange } from "@/features/agent/contract";
import { shownPath } from "@/features/agent/conversation/paths";
import { cn } from "@/lib/utils";
import { LINES } from "./use-request-fit";
import { Visible } from "./visible";

type Sign = "+" | "-" | " ";

const LOOK: Record<Sign, { said: string; tone: string }> = {
  "+": { said: "Added: ", tone: "bg-success/15" },
  "-": { said: "Removed: ", tone: "bg-destructive/15" },
  " ": { said: "", tone: "text-muted-foreground" },
};

/** A shorter run of empty lines stays as it is. */
const MIN_EMPTY = 3;
/** Stands for lines that aren't there. KEEP IN SYNC with `LEFT_OUT` in the engine's
 *  `proposed.rs`. */
const LEFT_OUT = " …";

interface Run {
  sign: Sign;
  text: string;
  /** How many empty lines it stands for. */
  empty: number;
  isLeftOut?: boolean;
}

/** The lines of a patch, each longer run of empty ones as one line that counts them, so what
 *  comes behind it stays close. */
function runsOf(patch: string): Run[] {
  // One break at the very end ends the last line, and starts none.
  const lines = patch.replace(/\n$/, "").split("\n");
  // Where only some end that way, the end is a part of the change, and shows as a code.
  const isCrlf = lines.every(
    (line) => line === LEFT_OUT || line.endsWith("\r"),
  );
  const runs: Run[] = [];
  let blanks: Run[] = [];
  const flush = () => {
    if (blanks.length < MIN_EMPTY) runs.push(...blanks);
    else runs.push({ ...blanks[0], text: "", empty: blanks.length });
    blanks = [];
  };
  for (const line of lines) {
    if (line === LEFT_OUT) {
      flush();
      runs.push({ sign: " ", text: "", empty: 0, isLeftOut: true });
      continue;
    }
    const [first] = line;
    const isKnown = first === "+" || first === "-" || first === " ";
    const whole = isKnown ? line.slice(1) : line;
    const run: Run = {
      sign: isKnown ? first : " ",
      text: isCrlf ? whole.replace(/\r$/, "") : whole,
      empty: 0,
    };
    const isBlank = /^[ \t]*$/.test(run.text);
    if (!isBlank || (blanks.length > 0 && blanks[0].sign !== run.sign)) flush();
    if (isBlank) blanks.push(run);
    else runs.push(run);
  }
  flush();
  return runs;
}

function Line({ sign, text, empty, isLeftOut }: Run) {
  const { said, tone } = LOOK[sign];
  if (isLeftOut)
    return (
      <span className="block border-y border-dashed px-4 text-muted-foreground">
        Lines are left out here.
      </span>
    );
  return (
    <span className={cn("flex", tone)}>
      <span aria-hidden className="w-4 shrink-0 text-center select-none">
        {sign}
      </span>
      <span className="min-w-0 flex-1 wrap-anywhere whitespace-pre-wrap">
        {said && <span className="sr-only select-none">{said}</span>}
        {empty > 0 ? (
          <span
            data-request-folded={empty}
            className="block text-muted-foreground"
          >
            {`${empty} empty lines`}
          </span>
        ) : (
          <Visible text={text} as="command" />
        )}
        {/* The browser gives an empty line no room of its own. */}
        {text === "" && empty === 0 && "\n"}
      </span>
    </span>
  );
}

function FileChange({
  change: { path, patch, isCut, places = 1 },
  folders,
}: {
  change: ProposedChange;
  folders: string[];
}) {
  const name = shownPath(path, folders);
  return (
    <div role="group" aria-label={`Change to ${name}`}>
      <p
        {...LINES}
        dir="ltr"
        className="pb-0.5 text-[11px] leading-4 font-medium wrap-anywhere whitespace-pre-wrap"
      >
        <Visible text={name} as="path" />
      </p>
      {patch === "" ? (
        <p {...LINES} className="text-[11px] leading-4 text-muted-foreground">
          {isCut
            ? "What changes here can't be shown."
            : "This changes no text in the file."}
        </p>
      ) : (
        <pre
          dir="ltr"
          className="relative border bg-background py-2 font-[inherit] leading-4"
        >
          <code {...LINES} className="block font-[inherit]">
            {runsOf(patch).map((run, index) => (
              <Line key={index} {...run} />
            ))}
          </code>
        </pre>
      )}
      {places > 1 && (
        <p {...LINES} className="pt-1 text-[11px] leading-4">
          {`This text is in ${places} places in the file.`}
        </p>
      )}
      {isCut && patch !== "" && (
        <p {...LINES} className="pt-1 text-[11px] leading-4">
          This isn't the whole change. The rest can't be shown here.
        </p>
      )}
    </div>
  );
}

/** What an edit would write, file by file. Why something is missing isn't known here: it can
 *  be too long, or there and unreadable. */
export function ProposedChanges({
  changes,
  folders,
}: {
  changes: ProposedChange[];
  folders: string[];
}) {
  return changes.map((change, index) => (
    <FileChange key={index} change={change} folders={folders} />
  ));
}
