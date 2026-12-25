import { useLayoutEffect, useRef, useState } from "react";
import type { ToolOutput } from "@/features/agent/contract";
import { formatBytes } from "@/lib/format-bytes";
import { atColumnBottom } from "../column";
import {
  outputTail,
  plainOutput,
  TAIL_CHARS,
  TAIL_LINES,
  type Tail,
} from "../output";
import { RowAction } from "./StepRow";

const CUT_TEXT: Record<Exclude<Tail["cut"], null>, string> = {
  lines: `Showing the last ${TAIL_LINES} lines.`,
  size: `Showing the last ${formatBytes(TAIL_CHARS)}.`,
};

/** A command's output. While it runs, only its end shows and stays in view until the
 *  reader scrolls up in it. */
export function OutputBlock({
  output,
  running,
}: {
  output: ToolOutput;
  running: boolean;
}) {
  const [all, setAll] = useState(false);
  const boxRef = useRef<HTMLPreElement>(null);
  const follows = useRef(true);
  const { text, cut }: Tail =
    all && !running
      ? { text: plainOutput(output.text), cut: null }
      : outputTail(output.text);
  const dropped = output.droppedBytes > 0;

  // biome-ignore lint/correctness/useExhaustiveDependencies: pins on every change of the text
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (box && follows.current) box.scrollTop = box.scrollHeight;
  }, [text]);

  const showAll = () => {
    follows.current = false;
    setAll(true);
    // The button leaves with this press.
    boxRef.current?.focus({ preventScroll: true });
  };

  return (
    <div className="border-t bg-muted/40 text-[11px] leading-4">
      {(cut || dropped) && (
        <p className="flex flex-wrap gap-x-2 px-2.5 pt-1.5 text-muted-foreground">
          {dropped && (
            <span>
              {`${formatBytes(output.droppedBytes)} of output wasn't kept.`}
            </span>
          )}
          {cut && <span>{CUT_TEXT[cut]}</span>}
          {cut && !running && <RowAction onClick={showAll}>Show all</RowAction>}
        </p>
      )}
      <pre
        ref={boxRef}
        tabIndex={0}
        role="group"
        aria-label="Output"
        onScroll={(e) => {
          follows.current = atColumnBottom(e.currentTarget);
        }}
        className="max-h-64 overflow-auto px-2.5 py-1.75 font-[inherit] wrap-break-word whitespace-pre-wrap text-foreground/85 outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
      >
        {text || (running ? "No output yet." : "No output.")}
      </pre>
    </div>
  );
}
