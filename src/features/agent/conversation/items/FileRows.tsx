import { PathText } from "@/components/path-text";
import type { ToolFile } from "@/features/agent/contract";
import { useStepScope } from "../context";
import { shownPath } from "../paths";
import { LineCounts, RowAction } from "./StepRow";

/** The files behind an edit's line, each with its own way to its diff. */
export function FileRows({
  files,
  turnId,
}: {
  files: ToolFile[];
  turnId: string;
}) {
  const { folders, onViewDiff } = useStepScope();
  return (
    <ul className="border-t bg-muted/40 py-0.5 text-[11px] leading-4">
      {files.map((file, index) => {
        const path = shownPath(file.path, folders);
        return (
          <li
            key={index}
            className="flex min-h-6 items-center gap-2 pr-2 pl-9.5"
          >
            <PathText path={path} title={file.path} className="flex-1" />
            <LineCounts files={[file]} />
            {onViewDiff && (
              <RowAction
                label={`View diff of ${path}`}
                onClick={() => onViewDiff({ path: file.path, turnId })}
              >
                View diff
              </RowAction>
            )}
          </li>
        );
      })}
    </ul>
  );
}
