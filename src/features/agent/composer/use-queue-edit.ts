import { useEffect, useEffectEvent, useRef } from "react";
import type { Queued } from "@/features/agent/contract";
import {
  type DraftKey,
  draftIdOf,
  newDraftKey,
  useAgentStore,
} from "@/features/agent/store";
import { changeQueue } from "@/features/agent/store/actions";
import { hasContent, promptOf } from "@/features/agent/store/drafts";
import { returnDraft, setAside } from "@/features/agent/store/index";
import type { DraftContent } from "@/features/agent/store/types";
import { boxAt, forgetBox, patchBox, useBoxState } from "./pending";

const NOTHING = { text: "", attachments: [], comments: [], context: [] };

/** A queued message is edited in a draft of its own, so a change that isn't saved outlives
 *  the box. The key is a new-session one, because the store drops a draft whose key names
 *  no session. */
const editsOf = (sessionId: string): DraftKey =>
  newDraftKey(`queued/${sessionId}/`);
const editKeyOf = (sessionId: string, id: string): DraftKey =>
  editsOf(sessionId) + id;

const draftAt = (key: DraftKey) => useAgentStore.getState().drafts[key];

const isSame = (a: DraftContent, b: DraftContent) =>
  JSON.stringify(promptOf(a)) === JSON.stringify(promptOf(b));

/** Whether a queued message has a change that isn't saved. */
export const useIsUnsaved = (sessionId: string, id: string): boolean =>
  useAgentStore((s) => editKeyOf(sessionId, id) in s.drafts);

export interface QueueEdit {
  id: string | null;
  /** The draft the box shows. */
  key: DraftKey;
  /** The message in the box left the queue, so its change can't be saved any more. It
   *  stays in the box until the next press, which puts it above the box. */
  isGone: boolean;
  begin: (queued: Queued) => void;
  /** Drops the change, or puts it above the box when its message is gone. */
  leave: () => void;
  /** Takes it out of the box for something else. A change stays with its message. */
  putAway: () => void;
  /** `text` in place of what was typed. */
  save: (text?: string) => Promise<void>;
  saving: boolean;
  /** Takes a message off the queue, its unsaved change included. */
  remove: (id: string) => Promise<void>;
}

export function useQueueEdit(
  sessionId: string,
  queue: Queued[] | undefined,
): QueueEdit {
  const setDraft = useAgentStore((s) => s.setDraft);
  const { editing, saving } = useBoxState(sessionId);
  const editKey = editing && editKeyOf(sessionId, editing.id);
  const removed = useRef(new Set<string>());
  const isGone =
    editing !== null &&
    queue !== undefined &&
    !saving &&
    !queue.some(({ id }) => id === editing.id);

  /** The box is free for the next message: what joined the session's draft meanwhile, a
   *  comment on a line, waits above it like any other. */
  function close() {
    patchBox(sessionId, { editing: null });
    setAside(sessionId, { why: "replaced" });
    forgetBox(sessionId);
  }

  function drop(id: string) {
    const key = editKeyOf(sessionId, id);
    if (draftAt(key)) setDraft(key, NOTHING);
    // A file or a reference still on its way there would make a draft of its own.
    forgetBox(key);
    if (boxAt(sessionId).editing?.id === id) close();
  }

  function dropIfSame({ id, prompt }: Queued) {
    const draft = draftAt(editKeyOf(sessionId, id));
    if (draft && isSame(draft, prompt)) drop(id);
  }

  const isQueued = (id: string) =>
    useAgentStore
      .getState()
      .open[sessionId]?.queue.some((one) => one.id === id) ?? true;

  /** The message left the queue with a change that wasn't saved. */
  function giveBack(id: string) {
    const draft = draftAt(editKeyOf(sessionId, id));
    const before = draft?.changes;
    drop(id);
    if (!draft || removed.current.delete(id)) return;
    if (before && isSame(draft, before)) return;
    // The files it had before went with it, out of the draft's reach.
    const left = ({ id: file }: { id: string }) =>
      !before || before.attachments.some((one) => one.id === file);
    const lost = draft.attachments.filter(left).map(({ name }) => name);
    returnDraft(
      sessionId,
      { ...draft, attachments: draft.attachments.filter((one) => !left(one)) },
      { why: "queueLeft", lost: lost.length > 0 ? lost : undefined },
    );
  }

  const sweep = useEffectEvent(() => {
    if (!queue) return;
    const prefix = editsOf(sessionId);
    for (const key of Object.keys(useAgentStore.getState().drafts)) {
      if (!key.startsWith(prefix)) continue;
      const id = key.slice(prefix.length);
      if (id === editing?.id) continue;
      const row = queue.find((one) => one.id === id);
      if (row) dropIfSame(row);
      else giveBack(id);
    }
    // An emptied one says nothing that a press would have to give back.
    if (isGone && editKey && !draftAt(editKey)) drop(editing.id);
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the queue changed.
  useEffect(() => sweep(), [queue]);

  // The draft itself knows what the message said, so it outlives the conversation. A box
  // that was emptied on the way makes a new one.
  const isNew = useAgentStore((s) => {
    const draft = editKey === null ? undefined : s.drafts[editKey];
    return draft !== undefined && !draft.changes;
  });
  useEffect(() => {
    if (isNew && editing && editKey)
      setDraft(editKey, { changes: promptOf(editing.prompt) });
  }, [isNew, editing, editKey, setDraft]);

  function putAway() {
    if (!editing) return;
    if (isGone) giveBack(editing.id);
    else dropIfSame(editing);
    if (boxAt(sessionId).editing) close();
  }

  return {
    id: editing?.id ?? null,
    key: editKey ?? sessionId,
    isGone,
    begin: (queued) => {
      if (saving) return;
      putAway();
      setAside(sessionId, { why: "replaced" });
      forgetBox(sessionId);
      const key = editKeyOf(sessionId, queued.id);
      if (!draftAt(key)) setDraft(key, promptOf(queued.prompt));
      patchBox(sessionId, { editing: queued });
    },
    leave: () => {
      if (!editing || saving) return;
      if (isGone) giveBack(editing.id);
      else drop(editing.id);
    },
    putAway,
    save: async (text) => {
      const draft = editKey && draftAt(editKey);
      if (!editing || saving || !draft || !hasContent(draft)) return;
      const { id } = editing;
      patchBox(sessionId, { saving: true });
      const saved = await changeQueue(sessionId, {
        op: "edit",
        id,
        prompt: promptOf({ ...draft, text: text ?? draft.text }),
        draftId: draftIdOf(editKey),
      });
      patchBox(sessionId, { saving: false });
      if (saved) drop(id);
      // It was sent before the change reached it.
      else if (!isQueued(id)) giveBack(id);
    },
    saving,
    remove: async (id) => {
      removed.current.add(id);
      if (!(await changeQueue(sessionId, { op: "remove", id })))
        removed.current.delete(id);
    },
  };
}
