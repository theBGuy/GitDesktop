import type { MessagePart, PageEvent, PageMessage, Snapshot } from "./contract";

export interface SessionTransport {
  /** Takes every message the session's channel delivers. */
  receive(message: PageMessage): void;
  /** Call once with the snapshot `agent_session_open` returned; a second call does nothing. */
  ready(snapshot: Snapshot): void;
}

/** Joins the parts of a channel's large messages: each call returns the message that is now
 *  whole, or null while one still misses parts. Use one joiner per channel. */
export function createMessageJoiner<T extends { kind: string }>(): (
  message: T | MessagePart,
) => T | null {
  const partial = new Map<string, Map<number, string>>();
  return (message) => {
    if (!isPart(message)) return message;
    const { id, index, count, json } = message;
    const parts = partial.get(id) ?? new Map<number, string>();
    partial.set(id, parts.set(index, json));
    if (parts.size < count) return null;
    partial.delete(id);
    let whole = "";
    for (let i = 0; i < count; i++) whole += parts.get(i);
    return JSON.parse(whole);
  };
}

function isPart(message: { kind: string }): message is MessagePart {
  return message.kind === "part";
}

/** Between a session's channel and its reducer: joins the parts of a large message, and
 *  holds what arrives before the snapshot, since the channel can be faster than the invoke
 *  that opened it. An event the snapshot already contains is dropped. */
export function createSessionTransport({
  onEvent,
}: {
  onEvent: (event: PageEvent) => void;
}): SessionTransport {
  const join = createMessageJoiner<PageEvent>();
  let early: PageEvent[] | null = [];
  let seq = 0;

  function deliver(event: PageEvent) {
    if (event.seq !== undefined) {
      if (event.seq <= seq) return;
      seq = event.seq;
    }
    onEvent(event);
  }

  return {
    receive(message) {
      const event = join(message);
      if (!event) return;
      if (early) early.push(event);
      else deliver(event);
    },
    ready(snapshot) {
      if (!early) return;
      const held = early;
      early = null;
      seq = snapshot.seq;
      for (const event of held) deliver(event);
    },
  };
}
