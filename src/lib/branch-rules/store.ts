import { withAppStoreLock } from "@/lib/app-store-lock";
import { readRepoBranchRules, writeRepoBranchRules } from "@/lib/git/api";
import { foldIdentityKey, repoIdentity } from "@/lib/git/repo-identity";
import {
  memoizedStoreLoader,
  reloadToleratingEmptyStore,
} from "@/lib/plugin-store";
import { writeWithRollback } from "@/lib/plugin-store-rollback";
import {
  ALL_MERGE_METHODS,
  type BranchProtection,
  type BranchRulesConfig,
  EMPTY_BRANCH_RULES,
  type MergeMethod,
  type NamingPolicy,
} from "./types";

/**
 * Heals a hand-edited `allowedMergeMethods`: absent = unrestricted (the documented
 * default), an array keeps only real methods, each once and in one order, so that the
 * same choice compares equal, and ANY other shape allows NONE. Junk
 * fails CLOSED because a protection must never heal toward permissiveness — a bare
 * string like `"squash"` restricted by accident before this normalizer ran (the
 * matcher's `includes` was reading it as a substring test), so widening it to all
 * three would unblock merges the file asked to block.
 */
function healMergeMethods(value: unknown): MergeMethod[] {
  if (value == null) return [...ALL_MERGE_METHODS];
  if (!Array.isArray(value)) return [];
  return ALL_MERGE_METHODS.filter((m) => value.includes(m));
}

/**
 * Coerces a loosely-typed (possibly older or hand-edited) config into a full
 * BranchRulesConfig, filling in per-field defaults so partial data never fails
 * to restrict. The one field that can GAIN a restriction from malformed input
 * is `allowedMergeMethods`, which fails closed — see {@link healMergeMethods}.
 * Shared by the personal store and the repo-committed
 * `.gitdesktop/branch-rules.json` file.
 */
export function normalizeBranchRules(saved: unknown): BranchRulesConfig {
  const obj = (saved ?? {}) as {
    naming?: Partial<NamingPolicy>;
    protections?: Partial<BranchProtection>[];
    promotionBranches?: unknown;
    deleteHeadAfterMerge?: unknown;
  };
  return {
    naming: { ...EMPTY_BRANCH_RULES.naming, ...obj.naming },
    protections: (obj.protections ?? []).map((p) => ({
      id: p.id ?? crypto.randomUUID(),
      pattern: p.pattern ?? "",
      blockDeletion: p.blockDeletion ?? false,
      blockForcePush: p.blockForcePush ?? false,
      requirePr: p.requirePr ?? false,
      allowedMergeMethods: healMergeMethods(p.allowedMergeMethods),
    })),
    // Typed loosely because the shared file is hand-editable: anything but an
    // array of strings yields no promotion branches rather than throwing away
    // the rest of the config.
    promotionBranches: Array.isArray(obj.promotionBranches)
      ? obj.promotionBranches.filter((p): p is string => typeof p === "string")
      : [],
    // Anything but a literal true reads as off: a malformed value fails toward
    // the merge dialog's non-destructive start.
    deleteHeadAfterMerge: obj.deleteHeadAfterMerge === true,
  };
}

// ── Personal scope: app-data keyed by repo path, never committed ────────────

const STORE_FILE = "branch-rules.json";
const getStore = memoizedStoreLoader(STORE_FILE);

// Serializes this module's writes in-process; the cross-instance store lock inside
// each op covers the other processes.
let opChain: Promise<unknown> = Promise.resolve();
function serialize<T>(op: () => Promise<T>): Promise<T> {
  const run = opChain.then(op, op);
  opChain = run.catch(() => undefined);
  return run;
}

// Keyed by the repo's worktree-stable identity (not its checkout path) so a repo's
// personal branch rules apply the same from the main checkout and every worktree.
// The read prefers the identity key, falling back to a legacy checkout-path key
// (folded onto the identity key by the next save).
export async function loadBranchRules(
  repo: string,
): Promise<BranchRulesConfig> {
  const store = await getStore();
  const id = await repoIdentity(repo);
  const saved =
    (await store.get(id)) ?? (id === repo ? undefined : await store.get(repo));
  return normalizeBranchRules(saved);
}

export async function saveBranchRules(
  repo: string,
  config: BranchRulesConfig,
): Promise<void> {
  return serialize(async () => {
    const store = await getStore();
    // Identity resolves (a git spawn) before the lock. Fold BEFORE the set:
    // folding after would merge a stale legacy entry back over the fresh config.
    // The window where disk holds the merged value is harmless: a crash there leaves
    // valid data one save behind.
    const id = await repoIdentity(repo);
    await withAppStoreLock(STORE_FILE, async () => {
      await reloadToleratingEmptyStore(store);
      return writeWithRollback(store, async () => {
        const key = await foldIdentityKey<BranchRulesConfig>(
          store,
          "branch-rules",
          repo,
          id,
          (identityVal, legacyVal) => identityVal ?? legacyVal,
        );
        await store.set(key, config);
        await store.save();
      });
    });
  });
}

// ── Shared scope: committed `<repo>/.gitdesktop/branch-rules.json` ───────────

const SHARED_FILE = ".gitdesktop/branch-rules.json";
const FIX_FILE = "GitDesktop left the file as it is. Fix it, then save again.";

/** The committed file doesn't hold rules, or not the ones a save was made on.
 *  `nextStep` is what the user can do about it. */
export class SharedBranchRulesError extends Error {
  readonly nextStep: string;
  constructor(message: string, nextStep: string) {
    super(message);
    this.name = "SharedBranchRulesError";
    this.nextStep = nextStep;
  }
}

type JsonObject = Record<string, unknown>;

/** Gives a protection an id when it has none in text or an earlier one has it, as in a
 *  rule copied by hand: an edit goes by the id and would change both. Made from the file
 *  alone, so that a re-read keeps the rows of the form. */
function withOwnIds(protections: JsonObject[]): JsonObject[] {
  const taken = new Set(protections.map((p) => p.id));
  const kept = new Set<unknown>();
  // The number to try next for each pattern, so that many of one pattern stay cheap.
  const next = new Map<string, number>();
  return protections.map((p) => {
    if (isText(p.id) && !kept.has(p.id)) {
      kept.add(p.id);
      return p;
    }
    const root = asText(p.pattern) || "rule";
    let n = next.get(root) ?? 1;
    while (taken.has(`${root}-${n}`)) n += 1;
    next.set(root, n + 1);
    const id = `${root}-${n}`;
    taken.add(id);
    return { ...p, id };
  });
}

/** The committed rules. `invalid` says where the file first holds a value of a wrong
 *  type, as in "protections[0].pattern isn't text": the rules leave that value out, so
 *  a save would erase it. */
export interface SharedBranchRules extends BranchRulesConfig {
  invalid?: string;
}

const isText = (value: unknown) => typeof value === "string";
const asText = (value: unknown) => (typeof value === "string" ? value : "");
const isPlainObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function* wrongTexts(place: string, list: unknown): Generator<string> {
  if (Array.isArray(list)) {
    for (const [i, value] of list.entries())
      if (!isText(value)) yield `${place}[${i}] isn't text`;
  } else if (list != null) yield `${place} isn't a list`;
}

/** Every value that the rules leave out of the file, by its place. A field that is null
 *  or missing holds nothing. A flag of another type isn't listed, since it keeps its
 *  value through a save, nor is an id, which is repaired. */
function* wrongTypes({
  naming,
  protections,
  promotionBranches,
}: JsonObject): Generator<string> {
  if (isPlainObject(naming)) {
    const { enabled, pattern, hint } = naming;
    // Null too while naming is on: it reads as off then, and a save would write that.
    if (!isText(pattern ?? "") || (enabled && pattern === null))
      yield "naming.pattern isn't text";
    if (!isText(hint ?? "")) yield "naming.hint isn't text";
  } else if (naming != null) yield "naming isn't an object";
  if (Array.isArray(protections)) {
    for (const [i, entry] of protections.entries()) {
      const place = `protections[${i}]`;
      if (isPlainObject(entry)) {
        if (!isText(entry.pattern ?? "")) yield `${place}.pattern isn't text`;
        yield* wrongTexts(
          `${place}.allowedMergeMethods`,
          entry.allowedMergeMethods,
        );
      } else yield `${place} isn't an object`;
    }
  } else if (protections != null) yield "protections isn't a list";
  yield* wrongTexts("promotionBranches", promotionBranches);
}

/** The rules in the file's text, and the `file` as parsed; no file and a blank one hold
 *  none. A value of a wrong type costs only itself. Text that holds no object throws:
 *  read as "no rules", the next save would erase it. */
function parseSharedBranchRules(raw: string | null): {
  rules: SharedBranchRules;
  file: JsonObject;
} {
  // Some Windows editors write a leading byte-order mark, which JSON.parse refuses.
  const text = raw?.replace(/^\uFEFF/, "");
  if (!text?.trim()) return { rules: EMPTY_BRANCH_RULES, file: {} };
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    throw new SharedBranchRulesError(
      `${SHARED_FILE} isn't valid JSON`,
      FIX_FILE,
    );
  }
  if (!isPlainObject(file))
    throw new SharedBranchRulesError(
      `${SHARED_FILE} doesn't hold branch rules`,
      FIX_FILE,
    );
  const entries = Array.isArray(file.protections) ? file.protections : [];
  const read = normalizeBranchRules({
    ...file,
    naming: isPlainObject(file.naming) ? file.naming : {},
    protections: withOwnIds(entries.filter(isPlainObject)),
  });
  const { naming } = read;
  const [invalid] = wrongTypes(file);
  const rules = {
    ...read,
    // Every reader trims these texts, so another type would throw there.
    naming: {
      // On without a pattern, it would still win over the personal name rule.
      enabled: isText(naming.pattern) && naming.enabled,
      pattern: asText(naming.pattern),
      hint: asText(naming.hint),
    },
    protections: read.protections.map((p) => ({
      ...p,
      pattern: asText(p.pattern),
    })),
    // The delete-after-merge start is personal only, so a hand-edited shared
    // value never reaches the Shared draft.
    deleteHeadAfterMerge: false,
    invalid,
  };
  return { rules, file };
}

/** Equal for two normalized protections that do the same. */
const comparableRule = ({ id: _id, ...rule }: BranchProtection) =>
  JSON.stringify(rule);

/** Equal for two configs with the same shared rules. Without the ids: a protection
 *  written by hand has none until somebody's save gives it one. Normalized, so the
 *  order of a config's keys and of its merge methods doesn't count. */
export function comparableRules(config: BranchRulesConfig): string {
  const { naming, protections, promotionBranches } =
    normalizeBranchRules(config);
  return JSON.stringify({
    naming,
    protections: protections.map(comparableRule),
    promotionBranches,
  });
}

/** The repo's committed rules. Throws {@link SharedBranchRulesError} for a file that
 *  holds something else. */
export async function loadSharedBranchRules(
  repo: string,
): Promise<SharedBranchRules> {
  return parseSharedBranchRules(await readRepoBranchRules(repo)).rules;
}

/** The merge methods to write for `chosen` into an entry of the file: what `listed` holds
 *  stays in its order, with the names that only a newer GitDesktop knows. An entry
 *  without a list allows those too, so it gets none while every method is chosen. */
function writtenMethods(listed: unknown, chosen: MergeMethod[]) {
  if (!Array.isArray(listed))
    return ALL_MERGE_METHODS.every((m) => chosen.includes(m))
      ? undefined
      : chosen;
  const dropped = healMergeMethods(listed).filter((m) => !chosen.includes(m));
  return [
    ...listed.filter((m) => !dropped.includes(m)),
    ...chosen.filter((m) => !listed.includes(m)),
  ];
}

/** Writes `config` to the committed file, but only while that still holds `shown`, the
 *  rules `config` was edited from. Anything else in the file stays, since a newer
 *  GitDesktop may have written it. Run one repo's saves in turn: the check and the
 *  write are two steps, so another program's edit between them is still replaced. */
export async function saveSharedBranchRules(
  repo: string,
  config: BranchRulesConfig,
  shown: BranchRulesConfig,
): Promise<void> {
  const { rules: current, file } = parseSharedBranchRules(
    await readRepoBranchRules(repo),
  );
  if (current.invalid)
    throw new SharedBranchRulesError(
      `in ${SHARED_FILE}, ${current.invalid}`,
      FIX_FILE,
    );
  if (comparableRules(current) !== comparableRules(shown))
    throw new SharedBranchRulesError(
      `${SHARED_FILE} doesn't match the rules you started from`,
      "GitDesktop left the file as it is. Open Branch rules again to make your changes to its current rules.",
    );
  // The file holds `shown`'s protections one for one, so each has an entry that does the
  // same. Of several, the one with its id, since a pull can swap two, else the first
  // left. Never by the id alone: a pull can give that to another rule.
  const entries = (file.protections ?? []) as JsonObject[];
  const left = current.protections.map((rule, i) => ({
    does: comparableRule(rule),
    id: rule.id,
    entry: entries[i],
  }));
  const does = left.map((e) => e.does);
  const inFile = new Map<string, (typeof left)[number]>();
  for (const byId of [true, false])
    for (const [i, { id }] of shown.protections.entries()) {
      if (inFile.has(id)) continue;
      const at = left.findIndex(
        (e) => e.does === does[i] && (!byId || e.id === id),
      );
      if (at >= 0) inFile.set(id, left.splice(at, 1)[0]);
    }
  // The delete-after-merge start is personal only and never goes into this file.
  const { deleteHeadAfterMerge: _personal, ...kept } = file;
  const drafted = new Set(config.protections.map((p) => p.id));
  const next = {
    ...kept,
    naming: { ...(kept.naming as JsonObject | null), ...config.naming },
    protections: config.protections.map((p) => {
      const found = inFile.get(p.id);
      if (!found) return p;
      const { entry, id } = found;
      return {
        ...entry,
        ...p,
        // The file's, since a colleague may have given it, but never one that the draft
        // has for another rule: the draft's next save would take the two for each other.
        id: drafted.has(id) ? p.id : id,
        allowedMergeMethods: writtenMethods(
          entry.allowedMergeMethods,
          p.allowedMergeMethods,
        ),
      };
    }),
    promotionBranches: config.promotionBranches,
  };
  // Pretty-printed so the committed file stays diff-friendly.
  await writeRepoBranchRules(repo, `${JSON.stringify(next, null, 2)}\n`);
}
