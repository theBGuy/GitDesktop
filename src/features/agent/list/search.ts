import { useQuery } from "@tanstack/react-query";
import { searchSessions } from "@/features/agent/api";
import type { SessionSummary } from "@/features/agent/contract";
import { agentShown, sessionLabel } from "@/features/agent/words/copy";
import { useDebouncedValue } from "@/lib/use-debounced-value";

const ASK_AFTER_MS = 250;
/** One letter is in every conversation. */
const MIN_ASKED_LENGTH = 2;

/** Whether every word of the query is in what the list knows of a session: its title,
 *  branch, agent and links, or is its number. */
export function matchesRow(
  summary: SessionSummary,
  query: string,
  number: number | undefined,
): boolean {
  const known = [
    sessionLabel(summary),
    summary.workspace.branch,
    agentShown(summary),
    ...summary.links.flatMap((link) =>
      "title" in link ? [link.title, link.ref ?? ""] : [],
    ),
  ]
    .join("\n")
    .toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every(
      (word) =>
        known.includes(word) || (number !== undefined && word === `#${number}`),
    );
}

export interface ConversationSearch {
  /** `off` = the query is too short to ask for. */
  state: "off" | "searching" | "answered" | "failed";
  /** The sessions whose conversation holds the text now in the field. */
  found: ReadonlySet<string>;
  retry: () => void;
}

/** Looks for the text inside the conversations, which only the backend holds. */
export function useConversationSearch(text: string): ConversationSearch {
  const asked = useDebouncedValue(text, ASK_AFTER_MS);
  const asks = text.length >= MIN_ASKED_LENGTH;
  const current = asks && asked === text;
  const { data, isSuccess, isError, isFetching, refetch } = useQuery({
    queryKey: ["agent-sessions", "search", asked],
    queryFn: () => searchSessions(asked),
    enabled: current,
    networkMode: "always",
    staleTime: 10_000,
  });
  const state = (() => {
    switch (true) {
      case !asks:
        return "off";
      case current && isSuccess:
        return "answered";
      case current && isError && !isFetching:
        return "failed";
      default:
        return "searching";
    }
  })();
  return {
    state,
    found: new Set(current ? data : undefined),
    retry: () => void refetch(),
  };
}
