import { create } from "zustand";
import {
  applyPicks,
  withoutLoosest,
} from "@/features/agent/composer/start-choices";
import type {
  Attachment,
  ContextBlock,
  Link,
  Prompt,
} from "@/features/agent/contract";
import type {
  Draft,
  DraftComment,
  DraftContent,
  DraftContext,
  DraftKey,
  DraftPatch,
  DraftSeed,
  Unfinished,
  Unsent,
} from "./types";

const NEW = "new:";
export const newDraftKey = (repoPath: string): DraftKey => NEW + repoPath;
export const isNewDraftKey = (key: DraftKey) => key.startsWith(NEW);
/** What the keys of a session's changed queued messages start with. */
export const queuedDraftsOf = (sessionId: string): DraftKey =>
  newDraftKey(`queued/${sessionId}/`);
/** The key of a session's next side chat, until its question is asked. A new-session one,
 *  like those: the store drops a draft whose key names no session. */
export const sideDraftKey = (parentId: string): DraftKey =>
  newDraftKey(`side/${parentId}`);
/** Two windows can write a repository's new-session draft at once. A session, and what is
 *  written about it, is one window's at a time. */
export const isShared = (key: DraftKey) =>
  isNewDraftKey(key) &&
  !["queued/", "side/"].some((kind) => key.startsWith(newDraftKey(kind)));

export const EMPTY_DRAFT: Draft = Object.freeze({
  id: "",
  text: "",
  attachments: [],
  comments: [],
  context: [],
});

// ---------------------------------------------------------------- changes

const NO_CONTENT = (): DraftContent => ({
  text: "",
  attachments: [],
  comments: [],
  context: [],
});

export function hasContent(draft: DraftContent): boolean {
  return (
    draft.text.trim() !== "" ||
    draft.attachments.length > 0 ||
    draft.comments.length > 0 ||
    draft.context.length > 0
  );
}

/** Null when nothing is left of the draft. Text that is only spaces is left alone: the
 *  user is typing it. */
function orRemoved(draft: Draft): Draft | null {
  const picks = draft.start && Object.keys(draft.start).length > 0;
  const keeps = picks || !!draft.unsent?.length || !!draft.unfinished?.length;
  if (!hasContent(draft) && !draft.text && !keeps) return null;
  if (draft.meant === undefined || draft.text.trim() !== "") return draft;
  const { meant: _, ...rest } = draft;
  return rest;
}

export const patchDraft = (
  draft: Draft,
  patch: DraftPatch & Pick<Partial<Draft>, "unsent">,
): Draft | null => orRemoved({ ...draft, ...patch });

export interface TakenDraft extends DraftContent {
  id: string;
  seedText?: string;
}

/** Empties the box and answers what was in it. The staging id, the start choices, the
 *  unsent texts and the unfinished comments stay. */
export function takeContent(draft: Draft): {
  taken: TakenDraft;
  rest: Draft | null;
} {
  const { start, unsent, unfinished, meant: _, ...taken } = draft;
  const kept = { id: draft.id, start, unsent, unfinished };
  return { taken, rest: orRemoved({ ...kept, ...NO_CONTENT() }) };
}

/** What tells one issue or pull request from another. */
export interface Referred {
  type: ContextBlock["type"];
  ref?: string;
  lens?: DraftContext["lens"];
}

/** Whether both name the same issue or pull request. One whose repository isn't known is
 *  taken for the other's. */
export const isSameReference = (a: Referred, b: Referred): boolean =>
  a.type === b.type &&
  !!a.ref &&
  a.ref === b.ref &&
  (!a.lens || !b.lens || a.lens === b.lens);

/** Two context blocks that say the same thing. One without a ref is told apart by its
 *  body too, since two of GitDesktop's own blocks can share a title. */
const isSameBlock = (a: DraftContext, b: DraftContext): boolean =>
  isSameReference(a, b) ||
  (a.type === b.type &&
    !("ref" in a && a.ref) &&
    !("ref" in b && b.ref) &&
    a.title === b.title &&
    a.body === b.body);

/** Adds a text to those that wait above the box; one that says nothing is dropped. */
export function withUnsent(
  draft: Draft,
  content: DraftContent,
  row: Pick<
    Unsent,
    "draftId" | "why" | "written" | "goal" | "lost" | "copyOf" | "steer"
  >,
): Draft {
  if (!hasContent(content) && !row.lost?.length) return draft;
  const { text, attachments, comments, context } = content;
  return {
    ...draft,
    unsent: [
      ...(draft.unsent ?? []),
      {
        ...row,
        id: crypto.randomUUID(),
        text,
        attachments,
        comments,
        context,
      },
    ],
  };
}

/** One draft of two that were each written on their own: `there` keeps the box, and what
 *  `moved` held waits above it. */
export function mergeDrafts(moved: Draft, there: Draft): Draft {
  const unsent = withUnsent(moved, moved, {
    draftId: moved.id,
    why: "replaced",
  }).unsent;
  const rows = [...(unsent ?? []), ...(there.unsent ?? [])];
  return {
    ...there,
    // Two halves of picks can put "Never asks" beside a level that isn't Edit.
    start: withoutLoosest({ ...moved.start, ...there.start }),
    unsent: rows.length > 0 ? rows : undefined,
  };
}

/** All that a message says, to compare with another one. Field by field: the engine writes
 *  them in an order of its own, and adds what it tells the agent to the turn's context. */
export const saidIn = ({
  text,
  attachments,
  comments,
  context,
}: DraftContent): string =>
  JSON.stringify([
    text.trim(),
    attachments.map(({ id }) => id),
    comments.map((one) => [
      one.path,
      one.side,
      one.line,
      one.endLine,
      one.excerpt,
      one.text,
    ]),
    context
      .filter(({ type }) => type !== "digest" && type !== "goal")
      .map((one) => [
        one.type,
        one.title,
        one.body,
        "ref" in one ? one.ref : undefined,
      ]),
  ]);

export const isSamePrompt = (a: DraftContent, b: DraftContent): boolean =>
  saidIn(a) === saidIn(b);

/** The draft another window left beside the one that was written here: the box stays, and
 *  what only the other one held joins what waits around it. */
export function joinDrafts(theirs: Draft, mine: Draft): Draft {
  const known = new Set(mine.unsent?.map(({ id }) => id));
  const unsent = theirs.unsent?.filter(({ id }) => !known.has(id));
  const box = isSamePrompt(theirs, mine) ? NO_CONTENT() : theirs;
  const unfinished = new Map(
    [...(mine.unfinished ?? []), ...(theirs.unfinished ?? [])].map((one) => [
      JSON.stringify(one),
      one,
    ]),
  );
  return {
    ...mergeDrafts({ ...theirs, ...box, unsent }, mine),
    start: mine.start,
    unfinished: unfinished.size > 0 ? [...unfinished.values()] : undefined,
  };
}

/** Without the copies of what other windows' boxes hold. */
function withoutCopies(draft: Draft): Draft | null {
  if (!draft.unsent?.some(({ copyOf }) => copyOf)) return orRemoved(draft);
  const own = draft.unsent.filter(({ copyOf }) => !copyOf);
  return orRemoved({ ...draft, unsent: own.length > 0 ? own : undefined });
}

/** `draft` without the texts above its box that the other window let go of: both had them
 *  (`shared`), and `other` has them no more. A copy of the box of `writer`, the window that
 *  wrote `other`, follows that box instead. */
function withoutLetGo(
  draft: Draft,
  shared: ReadonlySet<string>,
  other: Draft | null,
  writer?: string,
): Draft {
  const there = new Set(other?.unsent?.map(({ id }) => id));
  const left = draft.unsent?.filter(
    ({ id, copyOf }) =>
      (copyOf && copyOf === writer) || !shared.has(id) || there.has(id),
  );
  return left?.length === draft.unsent?.length
    ? draft
    : { ...draft, unsent: left?.length ? left : undefined };
}

/** What a repository's new-session draft becomes once another window has written it, too.
 *  This window's box stays, and the other one's waits above it, as one row that follows it:
 *  the windows take turns, and each turn would leave a row of its own. `isOwnBox` = whether a
 *  copy is of the box this window had before it was loaded again. */
export function joinWindows(
  theirs: Draft,
  mine: Draft,
  windows: { theirs?: string; mine: string },
  isOwnBox: (row: Unsent) => boolean = () => false,
): Draft | null {
  const rows = mine.unsent ?? [];
  const before = rows.find(
    ({ copyOf }) => copyOf !== undefined && copyOf === windows.theirs,
  );
  const own = rows.filter((one) => one !== before);
  const known = new Set(rows.map(({ id }) => id));
  // A copy of this window's box says nothing new.
  const others = (theirs.unsent ?? []).filter(
    (one) =>
      !known.has(one.id) && one.copyOf !== windows.mine && !isOwnBox(one),
  );
  const [copy] = isSamePrompt(theirs, mine)
    ? []
    : (withUnsent({ ...theirs, unsent: undefined }, theirs, {
        draftId: theirs.id,
        why: "otherWindow",
        copyOf: windows.theirs,
      }).unsent ?? []);
  const unsent = [
    ...others,
    ...(copy ? [{ ...copy, id: before?.id ?? copy.id }] : []),
    ...own,
  ];
  return orRemoved({ ...mine, unsent: unsent.length > 0 ? unsent : undefined });
}

const isUntouched = ({ text, seedText, attachments, comments }: Draft) =>
  (text.trim() === "" || text === seedText) &&
  attachments.length === 0 &&
  comments.length === 0;

/** Whether a seed puts other work into the box: it brings some, and nothing in the box is
 *  the user's own. */
export const fillsBox = (
  draft: Draft,
  { text = "", context = [] }: DraftSeed,
): boolean => (text !== "" || context.length > 0) && isUntouched(draft);

/** Fills the new-session composer from outside the tab. Typed text stays exactly as it
 *  is: what the seed brings then joins the context. A seed that brings no text and no
 *  context leaves the box alone; one that brings nothing at all is a fresh start, so an
 *  empty box loses its picks and follows the defaults again. */
export function seedDraft(draft: Draft, seed: DraftSeed): Draft {
  const { text = "", context = [] } = seed;
  if (!seed.start && !text && context.length === 0)
    return hasContent(draft) ? draft : { ...draft, start: undefined };
  const isFilling = fillsBox(draft, seed);
  const picks = isFilling
    ? // Other work than the place and the time were picked for.
      applyPicks(draft.start, { workspace: undefined, when: undefined })
    : draft.start;
  const next: Draft =
    seed.start || isFilling
      ? { ...draft, start: applyPicks(picks, seed.start ?? {}) }
      : draft;
  if (!text && context.length === 0) return next;
  if (isFilling) return { ...next, text, context, seedText: text || undefined };
  const added: DraftContext[] = text
    ? [...context, { type: "grounding", title: "From GitDesktop", body: text }]
    : context;
  return {
    ...next,
    context: [
      ...draft.context.filter(
        (block) => !added.some((one) => isSameBlock(one, block)),
      ),
      ...added,
    ],
  };
}

export const promptOf = ({
  text,
  attachments,
  comments,
  context,
}: DraftContent): Prompt => ({
  text,
  attachments,
  comments: comments.map(({ version: _, ...comment }) => comment),
  context: context.map(({ lens: _, ...block }) => block),
});

/** The issues and pull requests a new session is about. */
export function linksOf(context: ContextBlock[]): Link[] {
  return context.flatMap((block): Link[] =>
    block.type === "issue" || block.type === "pull"
      ? [{ type: block.type, ref: block.ref, title: block.title }]
      : [],
  );
}

// ---------------------------------------------------------------- storage

const PREFIX = "gd-agent-draft:";
const SAVE_DELAY_MS = 500;
/** How long what was written and never sent is kept. KEEP IN SYNC with `DRAFT_AGE` in the
 *  engine's `manager/files.rs`, which keeps the files put with it as long. */
export const DRAFT_MAX_AGE_MS = 60 * 24 * 60 * 60_000;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function listOf<T>(value: unknown, fields: readonly (keyof T)[]): T[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (one) =>
      isObject(one) &&
      fields.every((field) => typeof one[field as string] === "string"),
  );
}

const COMMENT_FIELDS = ["path", "side", "excerpt", "text"] as const;

const listsIn = (stored: Record<string, unknown>) => ({
  attachments: listOf<Attachment>(stored.attachments, ["id", "name", "mime"]),
  comments: listOf<DraftComment>(stored.comments, COMMENT_FIELDS),
  context: listOf<DraftContext>(stored.context, ["type", "title", "body"]),
});

function unsentIn(stored: unknown): Unsent[] | undefined {
  const rows = listOf<Unsent>(stored, ["id", "draftId", "why", "text"]).map(
    (one): Unsent => ({
      ...one,
      ...listsIn(one as unknown as Record<string, unknown>),
      written: typeof one.written === "string" ? one.written : undefined,
      goal: one.goal === true ? one.goal : undefined,
      lost: Array.isArray(one.lost) ? one.lost.map(String) : undefined,
      copyOf: typeof one.copyOf === "string" ? one.copyOf : undefined,
      steer: typeof one.steer?.id === "string" ? one.steer : undefined,
    }),
  );
  return rows.length > 0 ? rows : undefined;
}

/** Null for an entry that is too old or that this build can't read. */
function parseStored(json: string, now: number): Draft | null {
  let stored: unknown;
  try {
    stored = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isObject(stored) || !isObject(stored.draft)) return null;
  const { at, draft } = stored;
  if (typeof at !== "number" || now - at > DRAFT_MAX_AGE_MS) return null;
  const { id, text, start, seedText, meant, changes } = draft;
  if (typeof id !== "string" || !id || typeof text !== "string") return null;
  const unfinished = listOf<Unfinished>(draft.unfinished, COMMENT_FIELDS);
  return orRemoved({
    id,
    text,
    ...listsIn(draft),
    start: isObject(start) ? start : undefined,
    unsent: unsentIn(draft.unsent),
    unfinished: unfinished.length > 0 ? unfinished : undefined,
    seedText: typeof seedText === "string" ? seedText : undefined,
    meant: typeof meant === "string" ? meant : undefined,
    changes:
      isObject(changes) && typeof changes.text === "string"
        ? { text: changes.text, ...listsIn(changes) }
        : undefined,
  });
}

/** The window that wrote an entry. */
function writerOf(json: string): string | undefined {
  try {
    const { by } = JSON.parse(json);
    return typeof by === "string" ? by : undefined;
  } catch {
    return undefined;
  }
}

const contentKey = (draft: Draft) => {
  const { unsent = [], unfinished = [] } = draft;
  return JSON.stringify([promptOf(draft), unsent, unfinished]);
};

export interface DraftStorage {
  load(now: number): Record<DraftKey, Draft>;
  /** What another window made of an entry since this page last read or wrote it, null when
   *  that one deleted it; undefined when there is nothing new. */
  readAgain(key: DraftKey, now: number): Draft | null | undefined;
  /** `draft` with what another window wrote into the same entry since this page last read or
   *  wrote it, for one that windows share. The same draft when there is nothing new. */
  join(key: DraftKey, draft: Draft | undefined): Draft | undefined;
  /** Whether the entry says exactly what `draft` does, as far as this page knows. */
  isStoredAs(key: DraftKey, draft: Draft): boolean;
  /** The keys of every stored entry. */
  keys(): DraftKey[];
  /** Writes `draft`, or deletes the stored copy of a removed one, a moment later. */
  save(key: DraftKey, draft: Draft | undefined): void;
  /** Writes what is still waiting. */
  flush(): void;
  /** The page goes away: writes what is waiting, and again what was written in this window
   *  and deleted by another one. Two windows on one repository share its new-session entry,
   *  so the other one's start deletes the text typed here too. What this page only read
   *  stays deleted, and so does a session's: it may be what the other one sent. */
  leave(): void;
}

/** The drafts that couldn't be stored. */
const useNotStored = create<{ keys: DraftKey[] }>(() => ({ keys: [] }));

/** False while the draft couldn't be stored: it then lasts only as long as the page. */
export const useDraftStored = (key: DraftKey): boolean =>
  useNotStored(({ keys }) => !keys.includes(key));

/** Drafts in `localStorage`, one entry each, so a second window never overwrites another
 *  draft. A locked-down webview can throw on every access: drafts then live as long as
 *  the page. */
export function createDraftStorage({
  idOf = () => crypto.randomUUID(),
  joined = () => undefined,
}: {
  /** The staging id of a draft that is empty now. */
  idOf?: (key: DraftKey) => string;
  /** A draft took in what another window wrote, before it was stored. */
  joined?: (key: DraftKey, draft: Draft | undefined) => void;
} = {}): DraftStorage {
  /** This page, among the windows that write the same entry. */
  const me = crypto.randomUUID();
  const waiting = new Map<DraftKey, Draft | undefined>();
  /** Every stored draft whose content was written in this window. */
  const written = new Map<DraftKey, Draft>();
  /** The contents this page read. */
  const read = new Set<string>();
  /** Every entry as this page last read or wrote it. */
  const known = new Map<DraftKey, string>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    // First what goes, which makes room for the rest.
    const inOrder = [...waiting].sort(
      ([, a], [, b]) => Number(a !== undefined) - Number(b !== undefined),
    );
    for (const [key, latest] of inOrder) {
      const draft = join(key, latest);
      if (draft !== latest) {
        waiting.set(key, draft);
        joined(key, draft);
      }
      const json = draft && toJson(draft);
      const own = draft && withoutCopies(draft);
      if (own && !read.has(contentKey(own))) written.set(key, own);
      else written.delete(key);
      // One that failed is tried again with the next write.
      if (write(key, json) || !json) waiting.delete(key);
    }
    useNotStored.setState({ keys: [...waiting.keys()] });
  }

  const toJson = (draft: Draft) =>
    JSON.stringify({ at: Date.now(), by: me, draft });

  function join(key: DraftKey, draft: Draft | undefined): Draft | undefined {
    if (!isShared(key)) return draft;
    let json: string | undefined;
    try {
      json = localStorage.getItem(PREFIX + key) ?? undefined;
    } catch {
      return draft;
    }
    const before = known.get(key);
    if (json === before) return draft;
    const last = before ? parseStored(before, Date.now()) : null;
    const shared = new Set(last?.unsent?.map(({ id }) => id));
    if (!json) {
      known.delete(key);
      // Whoever deleted it knew what it held: those texts were sent, or let go of.
      const own = draft && withoutLetGo(draft, shared, null);
      return own && (withoutCopies(own) ?? undefined);
    }
    known.set(key, json);
    const theirs = parseStored(json, Date.now());
    if (!theirs) return draft;
    const mine = draft ?? { ...NO_CONTENT(), id: idOf(key) };
    const windows = { theirs: writerOf(json), mine: me };
    const lastWriter = before && writerOf(before);
    return (
      joinWindows(
        withoutLetGo(theirs, shared, mine, me),
        withoutLetGo(mine, shared, theirs, windows.theirs),
        windows,
        (row) =>
          last !== null &&
          row.copyOf !== undefined &&
          row.copyOf === lastWriter &&
          isSamePrompt(row, last),
      ) ?? undefined
    );
  }

  function write(key: DraftKey, json: string | undefined): boolean {
    try {
      if (json) localStorage.setItem(PREFIX + key, json);
      else localStorage.removeItem(PREFIX + key);
      if (json) known.set(key, json);
      else known.delete(key);
      return true;
    } catch {
      // Full or refused: the draft stays in memory.
      return false;
    }
  }

  function isStored(key: DraftKey): boolean {
    try {
      return localStorage.getItem(PREFIX + key) !== null;
    } catch {
      return true;
    }
  }

  return {
    load(now) {
      const drafts: Record<DraftKey, Draft> = {};
      try {
        for (const name of Object.keys(localStorage)) {
          if (!name.startsWith(PREFIX)) continue;
          const json = localStorage.getItem(name) ?? "";
          const draft = parseStored(json, now);
          const key = name.slice(PREFIX.length);
          if (draft) {
            drafts[key] = draft;
            read.add(contentKey(draft));
            known.set(key, json);
          } else localStorage.removeItem(name);
        }
      } catch {
        // Nothing to restore.
      }
      return drafts;
    },
    readAgain(key, now) {
      if (waiting.has(key)) return undefined;
      let json: string | undefined;
      try {
        json = localStorage.getItem(PREFIX + key) ?? undefined;
      } catch {
        return undefined;
      }
      if (json === known.get(key)) return undefined;
      const draft = json ? parseStored(json, now) : null;
      if (json) known.set(key, json);
      else known.delete(key);
      if (draft) read.add(contentKey(draft));
      return draft;
    },
    join,
    isStoredAs(key, draft) {
      const json = known.get(key);
      return (
        json !== undefined &&
        !waiting.has(key) &&
        JSON.stringify(JSON.parse(json).draft) === JSON.stringify(draft)
      );
    },
    keys() {
      try {
        return Object.keys(localStorage)
          .filter((name) => name.startsWith(PREFIX))
          .map((name) => name.slice(PREFIX.length));
      } catch {
        return [];
      }
    },
    save(key, draft) {
      waiting.set(key, draft);
      timer ??= setTimeout(flush, SAVE_DELAY_MS);
    },
    flush,
    leave() {
      flush();
      for (const [key, draft] of written)
        if (isShared(key) && !isStored(key)) write(key, toJson(draft));
    },
  };
}
