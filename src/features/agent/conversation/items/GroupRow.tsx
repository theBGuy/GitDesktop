import { useState } from "react";
import { toolWords } from "@/features/agent/words/timeline";
import { useStepScope } from "../context";
import {
  editsSentence,
  mergedFiles,
  quietSentence,
  type ReasoningItem,
  type ToolItem,
} from "../group";
import { FileRows } from "./FileRows";
import { ReasoningRow } from "./ReasoningRow";
import { LineCounts, StepRow } from "./StepRow";
import { ToolRow } from "./ToolRow";

/** What the agent read and searched in one go, as one sentence. */
export function QuietGroup({
  items,
  turnId,
}: {
  items: (ToolItem | ReasoningItem)[];
  turnId: string;
}) {
  const { folders } = useStepScope();
  const [open, setOpen] = useState(false);
  const { kind, verb, text } = quietSentence(items, folders);
  return (
    <div>
      <StepRow
        icon={toolWords(kind, "done").icon}
        verb={verb}
        open={open}
        onToggle={() => setOpen(!open)}
      >
        <span className="min-w-0 truncate">{text}</span>
      </StepRow>
      {open && (
        <ul className="border-t bg-muted/40 pl-4">
          {items.map((item) => (
            <li key={item.id}>
              {item.type === "tool" ? (
                <ToolRow item={item} turnId={turnId} plain />
              ) : (
                <ReasoningRow text={item.text} />
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Edits of several files in one go. */
export function EditsGroup({
  items,
  turnId,
}: {
  items: ToolItem[];
  turnId: string;
}) {
  const [open, setOpen] = useState(false);
  const { icon, verb } = toolWords("edit", "done");
  const files = mergedFiles(items);
  return (
    <div>
      <StepRow
        icon={icon}
        verb={verb}
        open={open}
        onToggle={() => setOpen(!open)}
        end={<LineCounts files={files} />}
      >
        <span className="min-w-0 truncate">{editsSentence(items)}</span>
      </StepRow>
      {open && <FileRows files={files} turnId={turnId} />}
    </div>
  );
}
