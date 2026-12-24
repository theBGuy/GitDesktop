// Which of the steers that come back unread belong to a send of this page that is still open,
// or just failed. Such a send gives its text back itself, and names no id: only what was said
// tells which steer it was.
import type { Prompt } from "@/features/agent/contract";
import { saidIn } from "./drafts";

interface Sending {
  sessionId: string;
  said: string;
  /** The steer that came back meanwhile, and what to do with it if the send worked. */
  returned?: { id: string; giveBack: () => void };
}

const sending = new Set<Sending>();
/** The sends that failed before their steer was told of. */
const failed = new Set<Sending>();

const matching = (all: Set<Sending>, sessionId: string, said: string) =>
  [...all].find((one) => one.sessionId === sessionId && one.said === said);

/** Follows a send to its answer. */
export async function trackSend(
  sessionId: string,
  prompt: Prompt,
  going: Promise<boolean>,
): Promise<boolean> {
  const one: Sending = { sessionId, said: saidIn(prompt) };
  // The same words sent again are another message.
  const before = matching(failed, sessionId, one.said);
  if (before) failed.delete(before);
  sending.add(one);
  const worked = await going;
  sending.delete(one);
  if (worked) one.returned?.giveBack();
  else if (!one.returned) failed.add(one);
  return worked;
}

/** Whether a send of this page answers for a steer that came back. `giveBack` runs when it
 *  turns out that it doesn't. */
export function isAnsweredFor(
  sessionId: string,
  steer: { id: string; prompt: Prompt },
  giveBack: () => void,
): boolean {
  const said = saidIn(steer.prompt);
  const open = [...sending].find(
    (one) =>
      one.sessionId === sessionId &&
      one.said === said &&
      (!one.returned || one.returned.id === steer.id),
  );
  if (open) {
    open.returned = { id: steer.id, giveBack };
    return true;
  }
  const over = matching(failed, sessionId, said);
  if (over) failed.delete(over);
  return over !== undefined;
}

/** The agent has read it after all. */
export function wasRead(steerId: string) {
  for (const one of sending)
    if (one.returned?.id === steerId)
      one.returned = { id: steerId, giveBack: () => undefined };
}
