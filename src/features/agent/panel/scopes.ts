import type { Turn, Workspace } from "@/features/agent/contract";

/** The part of a turn a scope reads. */
export type TurnMark = Pick<
  Turn,
  "id" | "hidden" | "outcome" | "before" | "checkpoint"
> & {
  /** It runs, and the engine is still recording the state it starts from. */
  startPending?: boolean;
};

export type FixedScope = "turn" | "session" | "uncommitted";
/** What the Changes tab compares. A picked turn stays that turn whatever runs next. */
export type Scope = FixedScope | { turnId: string };

/** Why a scope has nothing to compare. */
export type NoView =
  | "readOnly"
  | "noTurns"
  | "noChanges"
  | "noSessionChanges"
  | "joinedNext"
  | "neverSaved"
  | "mixedWithYours"
  | "sessionMixed";

/** A button's offer to show another scope. */
export interface ScopeOffer {
  label: string;
  scope: Scope;
}

export interface RangeView {
  kind: "range";
  dir: string;
  /** Null until HEAD is known; "" is the empty tree. */
  from: string | null;
  /** Null is the working tree. */
  to: string | null;
}

export type View =
  | RangeView
  | { kind: "none"; why: NoView; offer?: ScopeOffer }
  /** What it starts from isn't recorded yet. */
  | { kind: "waiting" };

/** What decides where a session's changes live. */
export interface ScopePlace {
  repoPath: string;
  workspace: Workspace;
  kept: boolean;
  /** The worktree's folder was found missing. */
  folderGone: boolean;
}

export interface ScopeInput extends ScopePlace {
  /** The whole log, hidden turns included. */
  turns: readonly TurnMark[];
  /** The folder's HEAD commit; null on an unborn branch, undefined until it is read. */
  head: string | null | undefined;
}

export const SHOW_SESSION: ScopeOffer = {
  label: "Show the whole session",
  scope: "session",
};
const SHOW_UNCOMMITTED: ScopeOffer = {
  label: "Show uncommitted",
  scope: "uncommitted",
};

export const NO_VIEW_TEXT: Record<NoView, string> = {
  readOnly: "This session only reads, so it has no changes of its own.",
  noTurns: "Nothing has run yet.",
  noChanges: "This turn changed no files.",
  noSessionChanges: "No changes yet.",
  joinedNext:
    "This turn's changes weren't saved on their own. They're part of the next turn.",
  neverSaved: "This turn's changes weren't saved on their own.",
  mixedWithYours: "This turn's changes can't be told from your own edits.",
  sessionMixed: "This session's changes can't be told from your own edits.",
};

export const FIXED_SCOPE_LABEL: Record<FixedScope, string> = {
  turn: "This turn",
  session: "Whole session",
  uncommitted: "Uncommitted",
};

export const visibleTurns = (turns: readonly TurnMark[]): TurnMark[] =>
  turns.filter((turn) => !turn.hidden);

export const latestTurn = (turns: readonly TurnMark[]): TurnMark | undefined =>
  turns.findLast((turn) => !turn.hidden);

/** Its changes are final: saved, or proven to be none. */
export function isSettled({ checkpoint }: TurnMark): boolean {
  if (!checkpoint) return false;
  return checkpoint.type === "none" ? checkpoint.reason === "noChanges" : true;
}

function savedHash({ checkpoint }: TurnMark): string | undefined {
  return checkpoint && checkpoint.type !== "none" ? checkpoint.hash : undefined;
}

function recordedStart({ checkpoint, before }: TurnMark): string | undefined {
  const parent =
    checkpoint && checkpoint.type !== "none" ? checkpoint.parent : undefined;
  return parent ?? before;
}

/** HEAD as a diff end: the empty tree on an unborn branch. */
const headEnd = (head: ScopeInput["head"]) =>
  head === undefined ? null : (head ?? "");

/** A worktree turn's start when nothing recorded it. */
function derivedStart(
  { turns, workspace, head }: ScopeInput,
  turn: TurnMark,
): string | null {
  const at = turns.indexOf(turn);
  // A rewind left the branch somewhere the log doesn't name.
  if (!isSettled(turn) && turns[at - 1]?.hidden) return headEnd(head);
  const before = turns
    .slice(0, at)
    .findLast((one) => !one.hidden && one.checkpoint?.type === "commit");
  return (before && savedHash(before)) ?? workspace.base;
}

function turnView(input: ScopeInput, turn: TurnMark, dir: string): View {
  const { turns, workspace } = input;
  const hash = savedHash(turn);
  if (hash === undefined) {
    if (isSettled(turn)) return { kind: "none", why: "noChanges" };
    if (turn !== latestTurn(turns)) {
      const shown = visibleTurns(turns);
      const next = shown[shown.indexOf(turn) + 1];
      return {
        kind: "none",
        why: "joinedNext",
        offer: {
          label: "Show the next turn",
          scope: scopeOfTurn(turns, next.id),
        },
      };
    }
    if (!hasLiveFolder(input))
      return { kind: "none", why: "neverSaved", offer: SHOW_SESSION };
  }
  const from =
    recordedStart(turn) ??
    (workspace.mode === "worktree" ? derivedStart(input, turn) : undefined);
  if (from === undefined)
    return turn.startPending
      ? { kind: "waiting" }
      : { kind: "none", why: "mixedWithYours", offer: SHOW_UNCOMMITTED };
  return {
    kind: "range",
    dir,
    from,
    to: hash ?? null,
  };
}

function sessionView(input: ScopeInput, dir: string): View {
  const { turns, workspace } = input;
  const { base } = workspace;
  if (workspace.mode === "worktree") {
    const to = hasLiveFolder(input) ? null : `refs/heads/${workspace.branch}`;
    return { kind: "range", dir, from: base, to };
  }
  const latest = latestTurn(turns);
  if (!latest) return { kind: "none", why: "noTurns" };
  // Without one, "" would list the whole folder as new. The engine writes it right after
  // the first `before` it gets.
  if (!base)
    return latest.startPending || (latest.before && !latest.outcome)
      ? { kind: "waiting" }
      : { kind: "none", why: "sessionMixed", offer: SHOW_UNCOMMITTED };
  if (!isSettled(latest)) return { kind: "range", dir, from: base, to: null };
  const last = visibleTurns(turns).findLast((turn) => savedHash(turn));
  const to = last && savedHash(last);
  return to === undefined
    ? { kind: "none", why: "noSessionChanges" }
    : { kind: "range", dir, from: base, to };
}

/** A mode a newer build wrote reads as no workspace. */
const hasWorkspace = ({ mode }: Workspace) =>
  mode === "worktree" || mode === "checkout";

/** Whether the session has a folder of its own to read uncommitted edits in. */
export const hasLiveFolder = (place: ScopePlace) =>
  !place.kept && !place.folderGone && hasWorkspace(place.workspace);

/** Where the session's changes are read. */
export const changesDir = (place: ScopePlace): string =>
  hasLiveFolder(place) ? place.workspace.path : place.repoPath;

export function viewFor(input: ScopeInput, scope: Scope): View {
  if (!hasWorkspace(input.workspace)) return { kind: "none", why: "readOnly" };
  const dir = changesDir(input);
  if (scope === "session") return sessionView(input, dir);
  if (scope === "uncommitted")
    return { kind: "range", dir, from: headEnd(input.head), to: null };
  const turn =
    scope === "turn"
      ? latestTurn(input.turns)
      : visibleTurns(input.turns).find(({ id }) => id === scope.turnId);
  return turn ? turnView(input, turn, dir) : { kind: "none", why: "noTurns" };
}

export const offeredScopes = (place: ScopePlace): FixedScope[] =>
  hasLiveFolder(place)
    ? ["turn", "session", "uncommitted"]
    : ["turn", "session"];

/** The user's pick while it still names something, else the automatic scope. */
export function effectiveScope(
  input: ScopePlace & Pick<ScopeInput, "turns">,
  pick: Scope | undefined,
  automatic: FixedScope,
): Scope {
  if (pick === undefined) return automatic;
  const valid =
    typeof pick === "string"
      ? offeredScopes(input).includes(pick)
      : visibleTurns(input.turns).some(({ id }) => id === pick.turnId);
  return valid ? pick : automatic;
}

/** The scope that shows a turn: the latest one is This turn. */
export const scopeOfTurn = (
  turns: readonly TurnMark[],
  turnId: string,
): Scope => (latestTurn(turns)?.id === turnId ? "turn" : { turnId });

export const scopeKey = (scope: Scope): string =>
  typeof scope === "string" ? scope : `turn:${scope.turnId}`;

export function scopeLabel(turns: readonly TurnMark[], scope: Scope): string {
  if (typeof scope === "string") return FIXED_SCOPE_LABEL[scope];
  const at = visibleTurns(turns).findIndex(({ id }) => id === scope.turnId);
  // A frozen view can outlast its turn: the user went back past it.
  return at === -1 ? "Earlier turn" : `Turn ${at + 1}`;
}

/** The automatic scope, and the latest turn it was last decided for: an older one than the
 *  log's while the view is held. */
export interface AutomaticScope {
  scope: FixedScope;
  /** Undefined until the session's turns are loaded. */
  latest: string | null | undefined;
}

export const firstAutomatic = (idle: boolean): AutomaticScope => ({
  scope: idle ? "session" : "turn",
  latest: undefined,
});

/** Only a turn that starts moves it: moving at a turn's end would swap the diff under
 *  someone who reads it. `held` = an open picker would go with the view, so the move waits
 *  for it. */
export function nextAutomatic(
  at: AutomaticScope,
  turns: readonly TurnMark[] | undefined,
  held = false,
): AutomaticScope {
  if (!turns || (held && at.latest !== undefined)) return at;
  const turn = latestTurn(turns);
  const latest = turn?.id ?? null;
  if (at.latest === latest) return at;
  const started =
    at.latest !== undefined && turn !== undefined && !turn.outcome;
  return { scope: started ? "turn" : at.scope, latest };
}

/** While the view is held, "This turn" stays the turn it named, with the log as it was
 *  then: a turn whose changes weren't saved still runs to the working tree. */
export function heldTurn(
  scope: Scope,
  turns: readonly TurnMark[],
  { latest }: Pick<AutomaticScope, "latest">,
): { scope: Scope; turns: readonly TurnMark[] } {
  if (scope !== "turn" || !latest || latestTurn(turns)?.id === latest)
    return { scope, turns };
  const at = turns.findIndex(({ id, hidden }) => id === latest && !hidden);
  return at === -1
    ? { scope, turns }
    : { scope: { turnId: latest }, turns: turns.slice(0, at + 1) };
}

/** A path as an agent names it, as a path in the session's folder: absolute, with
 *  backslashes, or as its container mounts it. */
export function pathInFolder(path: string, folders: readonly string[]): string {
  const slashed = path.replaceAll("\\", "/");
  const windows = /^[a-z]:\//i.test(slashed);
  for (const folder of [...folders, "/workspace"]) {
    const root = `${folder.replaceAll("\\", "/").replace(/\/+$/, "")}/`;
    const under = windows
      ? slashed.toLowerCase().startsWith(root.toLowerCase())
      : slashed.startsWith(root);
    if (root !== "/" && under) return slashed.slice(root.length);
  }
  return slashed.replace(/^\.\//, "");
}
