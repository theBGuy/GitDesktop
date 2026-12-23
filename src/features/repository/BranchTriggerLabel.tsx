import { FlooredLabel } from "@/components/floored-label";
import type { ForgeProvider, PrInfo } from "@/lib/git/types";
import { PR_NOUN, prPill, prRef } from "@/lib/pulls/pr-state";
import { cn } from "@/lib/utils";
import { useOpenRepoLabel } from "./use-open-repo-label";

const NAME_FLOOR = "max-w-[9ch]";

/**
 * The header branch button's label: the branch name, with its open pull
 * request's number on a second line while `prs` holds any. The first row is
 * drawn and the rest are counted, in the order the forge returned them.
 */
export function BranchTriggerLabel({
  label,
  prs,
  provider,
}: {
  label: string;
  prs: PrInfo[];
  provider: ForgeProvider | undefined;
}) {
  return prs.length === 0 ? (
    <FlooredLabel text={label} floorClassName={NAME_FLOOR} />
  ) : (
    <NumberedLabel label={label} prs={prs} provider={provider} />
  );
}

/** Its own component so the worktree and settings reads mount only with a number. */
function NumberedLabel({
  label,
  prs,
  provider,
}: {
  label: string;
  prs: PrInfo[];
  provider: ForgeProvider | undefined;
}) {
  // RepoSwitcher's worktree line already grows the header, so the two buttons'
  // second lines share its metrics; without it both lines fit the 28px button.
  const tall = useOpenRepoLabel().worktreeName !== null;
  const noun = PR_NOUN[provider ?? "github"];
  const [first] = prs;
  const { Icon, tone, word } = prPill(first.state, first.isDraft, noun);
  return (
    <span className={cn("flex flex-col", tall && "py-1")}>
      <FlooredLabel
        text={label}
        floorClassName={NAME_FLOOR}
        className={tall ? "leading-[17.5px]" : "leading-[14px]"}
      />
      <span
        data-branch-pr
        title={prs
          .map(
            (pr) =>
              `${prPill(pr.state, pr.isDraft, noun).word} ${prRef(provider, pr.number)}: ${pr.title}`,
          )
          .join("\n")}
        className={cn(
          "flex items-center gap-1 text-[10px] font-medium",
          tall ? "leading-tight" : "leading-[12px]",
        )}
      >
        <Icon
          className={cn("size-3 shrink-0", tone)}
          weight="bold"
          aria-hidden
        />
        <span className="text-foreground">
          <span className="sr-only">{word}</span>{" "}
          {prRef(provider, first.number)}
          {prs.length > 1 ? (
            <span className="text-muted-foreground"> +{prs.length - 1}</span>
          ) : null}
        </span>
      </span>
    </span>
  );
}
