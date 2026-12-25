import { BrainIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { plainText } from "@/features/agent/words/plain";
import { StepRow } from "./StepRow";

/** About what a wide window shows of it. */
const LINE_CHARS = 240;

/** What the agent thought, closed until asked for, and as it wrote it once open. */
export function ReasoningRow({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <StepRow
        icon={BrainIcon}
        verb="Thought"
        open={open}
        onToggle={() => setOpen(!open)}
      >
        <span className="min-w-0 truncate text-muted-foreground">
          {plainText(text, LINE_CHARS)}
        </span>
      </StepRow>
      {open && (
        <p className="border-t bg-muted/40 px-2.5 py-1.75 text-[11px] leading-4 wrap-break-word whitespace-pre-wrap">
          {text}
        </p>
      )}
    </div>
  );
}
