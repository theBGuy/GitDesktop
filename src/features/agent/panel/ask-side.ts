// The ways into a session's side chats, and the words of one conversation that go along
// into the other.
import { toast } from "sonner";
import { create } from "zustand";
import type {
  ContextBlock,
  SessionSummary,
  Turn,
} from "@/features/agent/contract";
import { type DraftKey, useAgentStore } from "@/features/agent/store";
import { askAside } from "@/features/agent/store/actions";
import { sideDraftKey } from "@/features/agent/store/drafts";
import { setAside } from "@/features/agent/store/index";
import {
  askedBy,
  NEW_SIDE_CHAT,
  openSide,
  useSideChats,
} from "@/features/agent/store/side";
import { AGENT_LABEL } from "@/features/agent/words/copy";

export const ASKING_HOLD = "Your last question is still on its way.";
export const ASK_LABEL = "Ask a question";
export const ASK_AGAIN_LABEL = "Ask another question";

/** What was asked for besides the tab. `box` = the box for a new question takes the focus
 *  once it shows; `quiet` = the user goes on where they are, so in a narrow window the tab
 *  stays behind the conversation. Whoever answers it clears it. */
export const useSideRequest = create<{
  asked: { parentId: string; kind: "box" | "quiet" } | null;
}>(() => ({ asked: null }));

export const endSideAsk = () => useSideRequest.setState({ asked: null });

/** Shows the box for a new question, with the focus in it. */
export function openSideBox(parentId: string) {
  openSide(parentId, NEW_SIDE_CHAT);
  useSideRequest.setState({ asked: { parentId, kind: "box" } });
}

/** The next side chat takes the place of the one that shows. */
const pickNew = (parentId: string) =>
  useSideChats.setState(({ picked }) => ({
    picked: { ...picked, [parentId]: NEW_SIDE_CHAT },
  }));

/** Asks what is in the box for a new question. */
export function askWritten(parentId: string, text?: string) {
  pickNew(parentId);
  return askAside(parentId, text);
}

/** Asks at once. What was written for a new question before waits above its box. */
export function askNow(parentId: string, question: string) {
  // The one in the box is on its way out.
  if (parentId in useSideChats.getState().asking) return;
  const key = sideDraftKey(parentId);
  setAside(key, { why: "replaced" });
  useAgentStore.getState().setDraft(key, { text: question });
  useSideRequest.setState({ asked: { parentId, kind: "quiet" } });
  void askWritten(parentId);
}

// ---------------------------------------------------------------- quotes

const MARKED_TITLE = "From the conversation";
/** As the engine cuts a quote. */
const MAX_MARKED = 8000;
/** Enough of a question to know its chat by. */
const NAME_CHARS = 80;

const isQuoteOf = (block: ContextBlock, title: string) =>
  block.type === "quote" &&
  (block.title === title || block.title.startsWith(`${title} (`));

function addQuote(key: DraftKey, title: string, body: string) {
  useAgentStore.getState().setDraft(key, ({ context }) => {
    // A chip goes by its title.
    const names = new Set(context.map((one) => one.title));
    let name = title;
    for (let i = 2; names.has(name); i++) name = `${title} (${i})`;
    return { context: [...context, { type: "quote", title: name, body }] };
  });
}

/** Cut between two characters. */
const cutText = (text: string, max: number) =>
  text.length <= max
    ? text
    : text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");

/** Marked text goes along with a new question. */
export function askAbout(parentId: string, marked: string) {
  // The box is on its way out, and the next one would show without it.
  if (parentId in useSideChats.getState().asking) {
    toast.info(ASKING_HOLD);
    return;
  }
  addQuote(sideDraftKey(parentId), MARKED_TITLE, cutText(marked, MAX_MARKED));
  openSideBox(parentId);
}

/** The last thing the agent said in a turn, or "". */
export const answerOf = ({ items }: Pick<Turn, "items">): string => {
  const last = items.findLast((one) => one.type === "text" && one.text.trim());
  return last?.type === "text" ? last.text.trim() : "";
};

/** `chat` = the conversation that the answer stands in. The title goes to an agent, so it quotes
 *  nothing of a message that is held back from some. The answer itself does go along, to Claude too:
 *  the user puts it there with "Add to chat". */
function answerTitle(
  { prompt, agent, withheld }: Pick<Turn, "prompt" | "agent" | "withheld">,
  chat: SessionSummary | undefined,
): string {
  if (chat && askedBy(chat) !== null) return `${AGENT_LABEL[agent]}'s answer`;
  const [line] = prompt.text.trim().split("\n");
  return line && !withheld
    ? `Side chat: ${cutText(line.trim(), NAME_CHARS)}`
    : "Side chat";
}

/** Whether an answer from beside a session waits in the box of that session already. */
export const isInBox = (
  context: ContextBlock[],
  turn: Turn,
  chat: SessionSummary | undefined,
): boolean =>
  context.some(
    (one) =>
      isQuoteOf(one, answerTitle(turn, chat)) && one.body === answerOf(turn),
  );

/** Puts the answer into the box of that session. */
export const addAnswer = (
  parentId: string,
  turn: Turn,
  chat: SessionSummary | undefined,
) => addQuote(parentId, answerTitle(turn, chat), answerOf(turn));
