import { TreeStructureIcon } from "@phosphor-icons/react";

/** The worktree mark on a tab or an overflow row; `label` names the worktree. */
export function WorktreeGlyph({ label }: { label: string }) {
  return (
    <span
      className="shrink-0 text-muted-foreground"
      role="img"
      aria-label={label}
      title={label}
    >
      <TreeStructureIcon className="size-3" weight="bold" />
    </span>
  );
}
