import { openSessionChannel, type SessionChannel } from "@/features/agent/api";
import type { PageEvent, Snapshot } from "@/features/agent/contract";
import { applyEvent } from "@/features/agent/reducer";

/** How long a session left behind stays open, so going back and forth repaints at once. */
const CLOSE_GRACE_MS = 15_000;
/** How many of them, so that what streams unseen stays bounded. */
const MAX_LINGERING = 3;

/** What the channels write to: the store's `open` and `openErrors`. */
export interface ChannelSink {
  /** The sessions on screen, the selected one first. */
  onScreen(): string[];
  /** False while an open has to wait. */
  mayOpen(): boolean;
  opened(id: string, snapshot: Snapshot): void;
  /** The events that came before the snapshot are in, too. */
  started(id: string): void;
  event(
    id: string,
    next: (state: Snapshot) => Snapshot,
    event: PageEvent,
  ): void;
  failed(id: string, error: unknown): void;
  hasFailed(id: string): boolean;
  closed(id: string): void;
}

export interface Channels {
  isOpen(id: string): boolean;
  /** Opens a session on screen that isn't open yet, unless an open is running: that one
   *  goes on to it. */
  openNext(): void;
  /** Starts the grace time of a session that went off screen, or drops what is left of one
   *  that has no channel. */
  leave(id: string): void;
  /** The session is on screen again. */
  stay(id: string): void;
  /** Its channel no longer carries what happens, so it is opened anew. */
  reopen(id: string): void;
  /** The same for every channel this page holds. */
  reopenAll(): void;
  close(id: string): void;
}

interface Entry {
  channel: SessionChannel;
  open: boolean;
}

/** One channel per open session, held here and never by a component, so a double mount or
 *  a hidden tab can't leave one behind or open two. One open runs at a time: arrow keys
 *  held down pass over a session without opening it. */
export function createChannels(sink: ChannelSink): Channels {
  const entries = new Map<string, Entry>();
  // Oldest first.
  const lingering = new Map<string, ReturnType<typeof setTimeout>>();
  let opening = false;

  function stay(id: string) {
    clearTimeout(lingering.get(id));
    lingering.delete(id);
  }

  function release(id: string) {
    stay(id);
    const entry = entries.get(id);
    entries.delete(id);
    void entry?.channel.close();
  }

  function close(id: string) {
    release(id);
    sink.closed(id);
  }

  async function open(id: string) {
    opening = true;
    const channel = openSessionChannel(id, (event) => {
      if (entries.get(id) === entry)
        sink.event(id, (state) => applyEvent(state, event), event);
    });
    const entry: Entry = { channel, open: false };
    entries.set(id, entry);
    try {
      const snapshot = await channel.opened;
      if (entries.get(id) === entry) {
        if (sink.onScreen().includes(id)) {
          entry.open = true;
          sink.opened(id, snapshot);
          channel.start(snapshot);
          sink.started(id);
        } else close(id);
      }
    } catch (error) {
      // Also when storing the snapshot or replaying its events threw: the backend has a
      // subscriber then.
      if (entries.get(id) === entry) {
        release(id);
        sink.failed(id, error);
      }
    } finally {
      opening = false;
      openNext();
    }
  }

  function openNext() {
    if (opening) return;
    const id = sink
      .onScreen()
      .find((one) => !entries.has(one) && !sink.hasFailed(one));
    if (id !== undefined && sink.mayOpen()) void open(id);
  }

  function reopen(id: string) {
    if (!sink.onScreen().includes(id)) {
      close(id);
      return;
    }
    // What is on screen stays there until the new snapshot replaces it.
    release(id);
    openNext();
  }

  return {
    isOpen: (id) => entries.get(id)?.open ?? false,
    openNext,
    leave(id) {
      const entry = entries.get(id);
      if (!entry) sink.closed(id);
      if (!entry?.open) return;
      stay(id);
      lingering.set(
        id,
        setTimeout(() => close(id), CLOSE_GRACE_MS),
      );
      if (lingering.size > MAX_LINGERING) {
        const [oldest] = lingering.keys();
        close(oldest);
      }
    },
    stay,
    reopen,
    reopenAll() {
      for (const id of [...entries.keys()]) reopen(id);
    },
    close,
  };
}
