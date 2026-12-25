import { useAgentStore } from "@/features/agent/store";
import { hasContent, sideDraftKey } from "@/features/agent/store/drafts";
import {
  type SideNews,
  sideChatsOf,
  sideNewsOf,
  useSideChats,
} from "@/features/agent/store/side";
import { cn } from "@/lib/utils";

/** Whether a session has a side chat, or a question for one, and what they have to say. */
export function useSideTab(sessionId: string): {
  isUsed: boolean;
  news: SideNews | null;
} {
  const hasChat = useAgentStore(
    (s) => sideChatsOf(s.summaries, sessionId).length > 0,
  );
  const news = useAgentStore((s) =>
    sideNewsOf(sideChatsOf(s.summaries, sessionId)),
  );
  const isWritten = useAgentStore(({ drafts }) => {
    const draft = drafts[sideDraftKey(sessionId)];
    return !!draft && (hasContent(draft) || !!draft.unsent?.length);
  });
  const isAsking = useSideChats(({ asking }) => sessionId in asking);
  return { isUsed: hasChat || isWritten || isAsking, news };
}

const WORDS = {
  needsYou: "A side chat needs you",
  answered: "A side chat has a new answer",
  askedNeedsYou: "Another agent needs you",
  unread: "Unread",
} satisfies Record<SideNews | "askedNeedsYou" | "unread", string>;

/** On the tab of the side chats, on that of the subagents for one another agent asked, and on
 *  that of the conversation in a narrow window. */
export function SideDot({ news }: { news: keyof typeof WORDS | null }) {
  if (!news) return null;
  return (
    <>
      <span
        aria-hidden
        title={WORDS[news]}
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          news === "answered" || news === "unread"
            ? "bg-primary"
            : "bg-warning",
        )}
      />
      <span className="sr-only">{WORDS[news]}</span>
    </>
  );
}
