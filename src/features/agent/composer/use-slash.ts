import type { Agent } from "@/features/agent/contract";
import { NO_GOAL_HERE } from "@/features/agent/words/goal";
import {
  buildPrompt,
  filterCommands,
  findCommand,
  mergeCommands,
  parseSlashInvocation,
  type SlashCommand,
} from "@/lib/ai/slash";
import { useAgentCommands } from "@/lib/git/queries";
import { useSettings } from "@/lib/settings/queries";
import { type Box, type SessionAction, withOwn } from "./session-commands";

/** The name being typed after a `/` that opens the draft. */
const NAME = /^[/]([a-zA-Z0-9][a-zA-Z0-9_-]*)?$/;

export const slashQuery = (text: string): string | null => {
  const found = NAME.exec(text);
  return found && (found[1] ?? "");
};

export interface Slash {
  matching: (query: string) => SlashCommand[];
  loading: boolean;
  /** Why the draft can't be written out yet. */
  hold: string | null;
  /** The sentence for a draft whose command nobody could look up; null when it is known,
   *  or is none. */
  unread: string | null;
  /** What GitDesktop itself does with a draft, in place of sending it; asked before
   *  `written`. */
  acts: (text: string) => { action: SessionAction; args: string } | null;
  /** What a draft sends: "clear" empties the box instead, and undefined sends it as it
   *  was typed. */
  written: (text: string) => "clear" | string | undefined;
}

/** No CLI reads a `/command` in a message, so it is written out here. */
export function useSlash(
  repoPath: string,
  agent: Agent,
  text: string,
  box: Box,
): Slash {
  const custom = useSettings().data?.customCommands ?? [];
  const found = useAgentCommands(
    repoPath,
    agent,
    text.trimStart().startsWith("/"),
  );
  const commands = withOwn(mergeCommands(found.data ?? [], custom, agent), box);
  const typed = parseSlashInvocation(text.trim());
  // Sent as it stands, it would be a message about a command nobody knows.
  const isMisplacedGoal =
    box === null &&
    typed?.name.toLowerCase() === "goal" &&
    !findCommand(commands, typed.name);
  const why = isMisplacedGoal ? NO_GOAL_HERE : null;
  return {
    matching: (query) => filterCommands(commands, query),
    loading: found.isLoading,
    hold: found.isLoading && typed ? "Your commands are still loading." : why,
    unread:
      found.isError && typed && !findCommand(commands, typed.name)
        ? `Your commands couldn't be read, so “/${typed.name}” would go out as it stands. Send it again to do that.`
        : null,
    acts: (draft) => {
      const invocation = parseSlashInvocation(draft.trim());
      const { action } =
        (invocation && findCommand(commands, invocation.name)) ?? {};
      return invocation && action && action !== "clear"
        ? { action, args: invocation.args.trim() }
        : null;
    },
    written: (draft) => {
      const invocation = parseSlashInvocation(draft.trim());
      const command = invocation && findCommand(commands, invocation.name);
      if (!command) return undefined;
      if (command.action === "clear") return "clear";
      return buildPrompt(command, invocation.args);
    },
  };
}
