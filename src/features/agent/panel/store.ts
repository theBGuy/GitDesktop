import { create } from "zustand";
import { onDraftRead, useAgentStore } from "@/features/agent/store";
import type {
  Draft,
  DraftComment,
  Unfinished,
} from "@/features/agent/store/types";
import type { FileDiff, RangeFile } from "@/lib/git/types";
import { type Side, sideOf } from "./comments";
import { type RangeView, type Scope, scopeKey } from "./scopes";

/** The lines an editor is about, as they were drawn when it opened. */
export interface PickedLines {
  path: string;
  side: Side;
  line: number;
  endLine?: number;
  excerpt: string;
  /** As a comment's. */
  version?: string;
}

export interface OpenEditor {
  id: string;
  /** The comment it edits; null writes a new one. */
  target: DraftComment | null;
  lines: PickedLines;
  text: string;
  /** False once the view went on without it: only its words are left. */
  open: boolean;
  /** Where the caret was when the field last left the screen. */
  caret?: number;
  via: "mouse" | "keys";
}

/** What the Changes tab showed as an editor opened. It shows that until no editor is open
 *  any more, whatever the agent does meanwhile. */
export interface FrozenView {
  scope: Scope;
  /** The latest turn then: what "This turn" meant. */
  latest: string | undefined;
  view: RangeView;
  files: RangeFile[];
  /** By path, for the files an editor is open in. */
  texts: Record<string, FileDiff>;
}

interface PanelSession {
  pick?: Scope;
  /** The open file, by scope key. */
  files: Record<string, string>;
  editors: OpenEditor[];
  frozen?: FrozenView;
}

const NEW_SESSION: PanelSession = { files: {}, editors: [] };

let opened = 0;
const nextId = () => `editor-${++opened}`;

/** It holds words no comment has yet. */
export const isUnfinished = ({ target, text }: OpenEditor) =>
  target === null ? text.trim() !== "" : text !== target.text;

const toStored = ({ target, lines, text }: OpenEditor): Unfinished => ({
  ...lines,
  text,
  ...(target && { edits: target.text }),
});

/** The editors of what an earlier run of the app, or another window, left unfinished. */
const fromDraft = ({ unfinished = [], comments }: Draft): OpenEditor[] =>
  unfinished.map(({ text, edits, ...at }) => {
    const lines = { ...at, side: sideOf(at) };
    const target = comments.find(
      (one) =>
        one.text === edits &&
        one.path === at.path &&
        sideOf(one) === lines.side &&
        one.line === at.line &&
        one.endLine === at.endLine &&
        one.version === at.version,
    );
    return {
      id: nextId(),
      target: target ?? null,
      lines,
      text,
      open: false,
      via: "mouse",
    };
  });

/** What outlives the panel, by session id: it can be unmounted at any time. Only unfinished
 *  words outlive the app, in the session's draft. */
export const usePanelStore = create<{
  sessions: Record<string, PanelSession>;
}>()(() => ({
  sessions: Object.fromEntries(
    Object.entries(useAgentStore.getState().drafts)
      .filter(([, draft]) => draft.unfinished)
      .map(([id, draft]) => [
        id,
        { ...NEW_SESSION, editors: fromDraft(draft) },
      ]),
  ),
}));

usePanelStore.subscribe(({ sessions }, before) => {
  for (const [id, { editors }] of Object.entries(sessions)) {
    if (editors === before.sessions[id]?.editors) continue;
    const words = editors.filter(isUnfinished).map(toStored);
    const { drafts, setDraft } = useAgentStore.getState();
    // A caret that moved would redraw the composer.
    if (JSON.stringify(words) !== JSON.stringify(drafts[id]?.unfinished ?? []))
      setDraft(id, { unfinished: words.length > 0 ? words : undefined });
  }
});

export const panelSession = (id: string): PanelSession =>
  usePanelStore.getState().sessions[id] ?? NEW_SESSION;

export const usePanelSession = (id: string): PanelSession =>
  usePanelStore((s) => s.sessions[id] ?? NEW_SESSION);

function put(id: string, change: Partial<PanelSession>) {
  usePanelStore.setState(({ sessions }) => ({
    sessions: {
      ...sessions,
      [id]: { ...(sessions[id] ?? NEW_SESSION), ...change },
    },
  }));
}

// A session that is gone takes what was written about it along. One that no list has named
// yet can still arrive.
useAgentStore.subscribe(({ summaries }, before) => {
  if (summaries === before.summaries) return;
  const { sessions } = usePanelStore.getState();
  const kept = Object.entries(sessions).filter(
    ([id]) => id in summaries || !(id in before.summaries),
  );
  if (kept.length < Object.keys(sessions).length)
    usePanelStore.setState({ sessions: Object.fromEntries(kept) });
});

/** Takes over what another window left unfinished. What is being typed here stays, since
 *  `readAgain` keeps it in the draft. */
onDraftRead((id, draft) => {
  const { editors: here } = panelSession(id);
  const stored = (one: OpenEditor) => JSON.stringify(toStored(one));
  const read = (draft ? fromDraft(draft) : []).map((one) => {
    const same = here.find((mine) => stored(mine) === stored(one));
    return same ? { ...same, target: one.target } : one;
  });
  if (here.length + read.length === 0) return;
  const isHeld = read.some((one) => one.open);
  put(id, {
    editors: read,
    frozen: isHeld ? panelSession(id).frozen : undefined,
  });
});

export const pickScope = (id: string, pick: Scope) => put(id, { pick });

/** An editor left empty has nothing to keep. */
const isEmpty = ({ target, text }: OpenEditor) =>
  target === null && text.trim() === "";

/** One left empty in another file goes: it would hold the view, and nothing would lead
 *  back to it. */
export function pickFile(id: string, scope: Scope, path: string) {
  const { files, editors } = panelSession(id);
  put(id, { files: { ...files, [scopeKey(scope)]: path } });
  for (const one of editors)
    if (isEmpty(one) && one.lines.path !== path) closeEditor(id, one.id);
}

// ---------------------------------------------------------------- editors

/** Editors that take focus as they first show. */
const wantsFocus = new Set<string>();

/** One-shot: only a gesture that opened an editor puts focus in it. */
export const takeEditorFocus = (id: string) => wantsFocus.delete(id);

/** The unfinished ones no comment of the draft stands for. */
export const unaddedEditors = (
  editors: readonly OpenEditor[],
  comments: readonly DraftComment[],
) =>
  editors.filter(
    (one) =>
      isUnfinished(one) && !(one.target && comments.includes(one.target)),
  );

const sameLines = (a: PickedLines, b: PickedLines) =>
  a.path === b.path &&
  a.side === b.side &&
  a.line === b.line &&
  (a.endLine ?? a.line) === (b.endLine ?? b.line) &&
  a.version === b.version;

function open(sessionId: string, editor: Omit<OpenEditor, "id" | "open">) {
  const id = nextId();
  wantsFocus.add(id);
  const others = panelSession(sessionId).editors.filter((one) => !isEmpty(one));
  put(sessionId, { editors: [...others, { id, open: true, ...editor }] });
  return id;
}

/** Opens an editor for a new comment. The same lines twice are one editor. */
export function openEditor(
  sessionId: string,
  lines: PickedLines,
  via: OpenEditor["via"],
): string {
  const there = panelSession(sessionId).editors.find(
    (one) => one.target === null && sameLines(one.lines, lines),
  );
  if (!there) return open(sessionId, { target: null, lines, text: "", via });
  patchEditor(sessionId, there.id, { via });
  reopenEditor(sessionId, there.id);
  return there.id;
}

export function editComment(sessionId: string, target: DraftComment): string {
  const there = panelSession(sessionId).editors.find(
    (one) => one.target === target,
  );
  if (there) {
    reopenEditor(sessionId, there.id);
    return there.id;
  }
  const { text, side: _, ...at } = target;
  const lines = { ...at, side: sideOf(target) };
  return open(sessionId, { target, lines, text, via: "mouse" });
}

/** Brings an editor back; an id that names none is left alone. */
export function reopenEditor(sessionId: string, id: string) {
  if (!panelSession(sessionId).editors.some((one) => one.id === id)) return;
  wantsFocus.add(id);
  patchEditor(sessionId, id, { open: true });
}

export function patchEditor(
  sessionId: string,
  id: string,
  change: Partial<Pick<OpenEditor, "text" | "caret" | "via" | "open">>,
) {
  const { editors } = panelSession(sessionId);
  if (!editors.some((one) => one.id === id)) return;
  put(sessionId, {
    editors: editors.map((one) =>
      one.id === id ? { ...one, ...change } : one,
    ),
  });
}

export function closeEditor(sessionId: string, id: string) {
  wantsFocus.delete(id);
  const { editors, frozen } = panelSession(sessionId);
  const left = editors.filter((one) => one.id !== id);
  const isHeld = left.some((one) => one.open);
  put(sessionId, { editors: left, frozen: isHeld ? frozen : undefined });
}

/** Undoes a removal: its words are back, its editor stays closed. */
export function giveBackEditor(sessionId: string, editor: OpenEditor) {
  const { editors } = panelSession(sessionId);
  if (!editors.some(({ id }) => id === editor.id))
    put(sessionId, { editors: [...editors, { ...editor, open: false }] });
}

/** Lets the view go on: every editor closes, and only words are kept. */
export function setEditorsAside(sessionId: string) {
  const { editors, frozen } = panelSession(sessionId);
  if (!frozen && !editors.some((one) => one.open)) return;
  put(sessionId, {
    editors: editors
      .filter(isUnfinished)
      .map((one) => ({ ...one, open: false })),
    frozen: undefined,
  });
}

// ---------------------------------------------------------------- the frozen view

export const freezeView = (
  sessionId: string,
  view: Omit<FrozenView, "texts">,
) => put(sessionId, { frozen: { ...view, texts: {} } });

export function freezeText(sessionId: string, path: string, text: FileDiff) {
  const { frozen } = panelSession(sessionId);
  if (!frozen || Object.hasOwn(frozen.texts, path)) return;
  const texts = { ...frozen.texts, [path]: text };
  put(sessionId, { frozen: { ...frozen, texts } });
}
