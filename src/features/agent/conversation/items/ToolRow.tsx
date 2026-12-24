import { StopIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { RunDuration } from "@/components/elapsed-time";
import { Button } from "@/components/ui/button";
import type { ToolStatus } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { stopItem } from "@/features/agent/store/actions";
import {
  TOOL_STATUS_WORD,
  toolWords,
  WAITS_WORD,
} from "@/features/agent/words/timeline";
import { formatDuration } from "@/lib/time";
import { cn } from "@/lib/utils";
import { useStepScope } from "../context";
import { editsSentence, filesOf, stepTarget, type ToolItem } from "../group";
import { shownPath } from "../paths";
import { FileRows } from "./FileRows";
import { OutputBlock } from "./OutputBlock";
import { LineCounts, RowAction, StepRow, StepTarget } from "./StepRow";

/** The statuses said beside the verb: the step didn't go as asked. */
const STATUS_TONE: Partial<Record<ToolStatus, string>> = {
  failed: "text-destructive",
  declined: "text-foreground",
  stopped: "text-foreground",
};

const LONG_TARGET = 80;
const isLong = (text: string) =>
  text.length > LONG_TARGET || text.includes("\n");

/** When the oldest open request about a step was made; undefined = none is. */
function useAskedAt({ id, status }: ToolItem): number | undefined {
  const { sessionId } = useStepScope();
  return useAgentStore((s) =>
    status === "running"
      ? s.open[sessionId]?.requests.find(({ itemId }) => itemId === id)?.at
      : undefined,
  );
}

function StepState({ item, waits }: { item: ToolItem; waits: boolean }) {
  if (waits)
    return (
      <span className="shrink-0 font-medium text-foreground">{WAITS_WORD}</span>
    );
  const tone = STATUS_TONE[item.status];
  if (!tone) return null;
  const word = TOOL_STATUS_WORD[item.status];
  // "exit 1" at the end of the line says it to the eye.
  return item.status === "failed" && item.exitCode !== undefined ? (
    <span className="sr-only">{word}</span>
  ) : (
    <span className={cn("shrink-0 font-medium", tone)}>{word}</span>
  );
}

/** A time too short to have been spent on anything but asking. */
const NO_TIME_MS = 1000;

function StepClock({
  item,
  askedAt,
}: {
  item: ToolItem;
  /** It stands still from then on. */
  askedAt: number | undefined;
}) {
  const { startedAt, status } = item;
  const endedAt = askedAt ?? item.endedAt;
  if (startedAt === undefined) return null;
  if (askedAt !== undefined && askedAt - startedAt < NO_TIME_MS) return null;
  const elapsed =
    endedAt === undefined ? "" : formatDuration(endedAt - startedAt);
  return (
    <RunDuration
      running={status === "running" && askedAt === undefined}
      since={startedAt}
      elapsed={elapsed}
    />
  );
}

function StopItem({ item }: { item: ToolItem }) {
  const { sessionId, canStopItem, stopItemNote } = useStepScope();
  if (item.status !== "running" || !item.stoppable) return null;
  if (!canStopItem) return stopItemNote ? <span>{stopItemNote}</span> : null;
  return (
    <Button
      size="xs"
      variant="ghost"
      onClick={() => void stopItem(sessionId, item.id)}
    >
      <StopIcon aria-hidden />
      Stop this command
    </Button>
  );
}

function EditEnd({
  item,
  turnId,
  waits,
}: {
  item: ToolItem;
  turnId: string;
  waits: boolean;
}) {
  const { folders, onViewDiff } = useStepScope();
  const files = filesOf(item);
  const changed =
    !waits && item.status !== "declined" && item.status !== "failed";
  return (
    <>
      <LineCounts files={files} />
      {files.length === 1 && onViewDiff && changed && (
        <RowAction
          label={`View diff of ${shownPath(files[0].path, folders)}`}
          onClick={() => onViewDiff({ path: files[0].path, turnId })}
        >
          View diff
        </RowAction>
      )}
    </>
  );
}

/** One step on a line of its own. */
export function ToolRow({
  item,
  turnId,
  isNewest = false,
  plain = false,
}: {
  item: ToolItem;
  turnId: string;
  /** In the newest turn, a command's output is open until the reader closes it. */
  isNewest?: boolean;
  /** A member of a group: its line, without its output. */
  plain?: boolean;
}) {
  const { folders } = useStepScope();
  const [picked, setPicked] = useState<boolean | null>(null);
  const { tool, status, output, exitCode } = item;
  const askedAt = useAskedAt(item);
  const waits = askedAt !== undefined;
  const { icon, verb } = toolWords(tool, status, waits);
  const { text, isPath } = stepTarget(item, folders);
  const running = status === "running" && !waits;
  const isRun = tool === "run";
  const isEdit = tool === "edit" || tool === "write";
  const files = isEdit && filesOf(item).length > 1 ? filesOf(item) : null;
  const hasOutput =
    !plain && ((isRun && running) || !!output?.text || !!output?.droppedBytes);
  const wholeText = !isPath && !files && isLong(text) ? text : null;
  const opensItself =
    isRun && hasOutput && (running || status === "failed" || isNewest);
  const open = picked ?? opensItself;
  return (
    <div>
      <StepRow
        icon={icon}
        verb={verb}
        state={<StepState item={item} waits={waits} />}
        open={open}
        onToggle={
          files || hasOutput || wholeText ? () => setPicked(!open) : undefined
        }
        end={
          <>
            {isEdit && <EditEnd item={item} turnId={turnId} waits={waits} />}
            {exitCode !== undefined && !running && (
              <span
                className={exitCode === 0 ? "text-success" : "text-destructive"}
              >{`exit ${exitCode}`}</span>
            )}
            {isRun && <StepClock item={item} askedAt={askedAt} />}
            {/* Nothing of it runs yet, and the request itself takes a no. */}
            {waits ? null : <StopItem item={item} />}
          </>
        }
      >
        <StepTarget
          text={files ? editsSentence([item]) : text}
          isPath={isPath && !files}
          title={item.target}
        />
      </StepRow>
      {open && wholeText && (
        <pre className="max-h-40 overflow-auto border-t bg-muted/40 px-2.5 py-1.75 font-[inherit] text-[11px] leading-4 wrap-break-word whitespace-pre-wrap">
          {wholeText}
        </pre>
      )}
      {open && files && <FileRows files={files} turnId={turnId} />}
      {open && hasOutput && (
        <OutputBlock
          output={output ?? { text: "", droppedBytes: 0 }}
          running={running}
        />
      )}
    </div>
  );
}
