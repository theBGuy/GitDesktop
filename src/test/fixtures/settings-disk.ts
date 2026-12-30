// A settings.json in memory, behind the plugin that keeps it: its first load drops every
// error, a re-read reports them. The texts are the plugin's own on Windows. A test file
// mocks the lock itself, and the Rust step for a damaged file when it can meet one:
//   vi.mock("@/lib/app-store-lock", async () =>
//     (await import("./fixtures/settings-disk")).storeLock);
//   vi.mock("@/lib/tauri/invoke", async (original) =>
//     (await import("./fixtures/settings-disk")).withStoreStep(await original()));
// So does one with a local pull request or issue to save, whose saves are a command of ours.
import { clearApproval } from "@/lib/pulls/approval";
import type { LocalPr } from "@/lib/pulls/local";

export interface Disk {
  /** What the file holds; null = there is none. */
  text: string | null;
  isLocked: boolean;
  /** Its drive is away: the plugin takes the file for missing, the step doesn't. */
  isAway: boolean;
  /** Whoever holds the file lets go as the next write begins. */
  isFreeForWrites: boolean;
  /** What the plugin keeps of it. */
  memory: Record<string, unknown>;
  /** The plugin's reads of the file, its first load included. */
  reads: number;
  /** The plugin has it open. */
  isOpen: boolean;
  /** The object it was last opened as. One that was closed is never the open one again, and
   *  every command to it rejects. */
  rid: number;
  /** Every value that is set is saved at once, as the plugin's autosave does after a pause.
   *  A test asks for it. */
  isAutoSaved: boolean;
  /** Holds every re-read until it settles. */
  wait: Promise<unknown> | null;
  /** Holds every save of the page's until it settles. */
  saveWait: Promise<unknown> | null;
  /** Every save rejects. */
  isSaveFailing: boolean;
  /** How the page's next saves end, the first one first. Without one, a save goes as the
   *  fields above say. */
  nextSaves: ("works" | "fails")[];
  /** The plugin can't say how many keys it has in memory. */
  isLengthFailing: boolean;
  /** Runs once the plugin has its answer for a key, which waits for a promise this gives. */
  onGet: ((key: string) => void | Promise<void>) | null;
  /** The page's commands that change something, in their order. */
  writes: string[];
  /** How often the page took the store's lock. */
  locks: number;
}

interface Step {
  /** Each call as it came in. */
  calls: { store: string; markUnchecked: boolean }[];
  /** It rejects and leaves the file as it was. */
  isFailing: boolean;
  /** Runs as the step starts, while it settles. */
  onStart: (() => void) | null;
  /** Runs once the damaged file has been moved. */
  onMoved: (() => void) | null;
  /** Runs once a save of the step's has failed. */
  onSaveFailed: (() => void) | null;
  /** What the moved file turns out to hold: another process's finished save, which can't get
   *  its name back. */
  movedText: string | null;
  /** A moved file can't go back either after the save that should replace it failed. Nor can
   *  it over a file that is held by then. */
  isMoveBackFailing: boolean;
  /** The kept files, by path, the newest last. */
  kept: Record<string, string>;
}

const idleStep = (): Step => ({
  calls: [],
  isFailing: false,
  onStart: null,
  onMoved: null,
  onSaveFailed: null,
  movedText: null,
  isMoveBackFailing: false,
  kept: {},
});

const file = (): Disk => ({
  text: null,
  isLocked: false,
  isAway: false,
  isFreeForWrites: false,
  memory: {},
  reads: 0,
  isOpen: false,
  rid: 0,
  isAutoSaved: false,
  wait: null,
  saveWait: null,
  isSaveFailing: false,
  nextSaves: [],
  isLengthFailing: false,
  onGet: null,
  writes: [],
  locks: 0,
});
// `vi.resetModules` gives the app a new copy of this module.
const holder = globalThis as unknown as {
  settingsDisk?: {
    settings: Disk;
    others: Map<string, Disk>;
    step: Step;
    byRid: Map<number, Disk>;
  };
};
holder.settingsDisk ??= {
  settings: file(),
  others: new Map(),
  step: idleStep(),
  byRid: new Map(),
};
const { others, byRid } = holder.settingsDisk;
export const disk: Disk = holder.settingsDisk.settings;
export const step: Step = holder.settingsDisk.step;

/** Writes the file, as another window or a crash would. */
export function putSettings(settings: object | string | null) {
  disk.isLocked = false;
  disk.text =
    settings === null || typeof settings === "string"
      ? settings
      : JSON.stringify({ settings });
}

/** Gives another store a file of its own. One without is empty, and has no file whatever is
 *  saved to it. */
export function putFile(name: string, text: string | null): Disk {
  const put = others.get(name) ?? file();
  put.text = text;
  others.set(name, put);
  return put;
}

/** Whether a rollback fills the memory again: the page sets a value after its first save. */
export const isRollingBack = ({ writes }: Disk) =>
  writes.includes("save") &&
  writes.slice(writes.indexOf("save")).some((write) => write.startsWith("set"));

/** Has another program hold the file from the page's first save until the rollback fills the
 *  memory again: one more save there would go through. */
export function heldFromSaveToRollback(one: Disk) {
  Object.defineProperty(one, "isLocked", {
    configurable: true,
    get: () => one.writes.includes("save") && !isRollingBack(one),
  });
}

/** Everything as it was before the first test. */
export function resetDisk() {
  others.clear();
  Object.assign(disk, file());
  Object.assign(step, idleStep());
}

/** A store that holds only the mark holds nothing of the user's. */
const hasValues = ({ memory }: Disk) =>
  Object.keys(memory).some((key) => key !== "unchecked" && key !== "keptAt");
const DISK_FULL = "There is not enough space on the disk. (os error 112)";
const save = (one: Disk, text = JSON.stringify(one.memory)) => {
  if (one.isSaveFailing) throw DISK_FULL;
  if (one.isAway) throw MISSING;
  one.text = text;
};
/** A whole save: its rename can't replace a file that another program holds. */
const replace = (one: Disk, text?: string) => {
  if (one.isFreeForWrites) one.isLocked = false;
  if (one.isLocked) throw DENIED;
  save(one, text);
};
/** A save the page asked for, which `nextSaves` can have fail. */
function pageSave(one: Disk, write: (one: Disk) => void) {
  if (one.nextSaves.shift() === "fails") throw DISK_FULL;
  write(one);
}
/** The bare name of a store that a cold start can have opened under one of its own. */
const bareName = (name: string) =>
  name.replace(/^coldstart-([a-z0-9-]+-)?(?=local-(prs|issues)\.json$)/, "");
/** The stores Rust saves whole: the new version takes the old one's place, or nothing does. */
const isWhole = (name: string) =>
  ["local-prs.json", "local-issues.json"].includes(bareName(name));
/** What a value is once it has crossed to Rust or back: an `undefined` field is gone. */
const sent = <T>(value: T): T =>
  value === undefined ? value : JSON.parse(JSON.stringify(value));
function stateOf({ text }: Disk) {
  if (text === null) return "missing";
  if (text === "") return "empty";
  try {
    valuesIn(text);
    return "read";
  } catch {
    return "damaged";
  }
}
const keptName = (name: string) => `C:\\data\\${name}.damaged`;
function moveAside(name: string, one: Disk): string {
  const base = keptName(name);
  let path = base;
  for (let i = 2; path in step.kept; i++) path = `${base}-${i}`;
  step.kept[path] = one.text ?? "";
  one.text = null;
  return path;
}

/** What the step puts behind the first kept name for the later ones. */
const KEPT_NUMBER = /^(-([2-9]|[1-9]\d+))?$/;
const isKeptName = (name: string, path: string) =>
  path.startsWith(keptName(name)) &&
  KEPT_NUMBER.test(path.slice(keptName(name).length));
const newestKept = (name: string) =>
  Object.keys(step.kept)
    .filter((path) => isKeptName(name, path) && step.kept[path])
    .at(-1);
const stepError = (name: string, cause: unknown) => ({
  kind: "command",
  message: `Couldn't set aside ${name}: ${cause}`,
});
const DENIED = "Access is denied. (os error 5)";
/** What the step rejects with for the settings while it is failing. */
export const STEP_FAILED = stepError("settings.json", DENIED);

/** Takes every approval out of `local-prs.json`'s memory, as Rust does before a repair of the
 *  file saves it. */
function dropApprovals(name: string, one: Disk) {
  if (bareName(name) !== "local-prs.json") return;
  for (const [key, list] of Object.entries(one.memory))
    if (Array.isArray(list))
      one.memory[key] = sent(
        list.map((pr: unknown) =>
          typeof pr === "object" && pr ? clearApproval(pr as LocalPr) : pr,
        ),
      );
}

/** `act` in src-tauri/src/app_data_stores.rs, case by case. */
function act(name: string, one: Disk, markUnchecked: boolean) {
  const state = stateOf(one);
  const hadValues = hasValues(one);
  const isWritten = hadValues || markUnchecked;
  if (state === "read" || (state === "empty" && !isWritten)) return null;
  let keptAt: string | null = null;
  if (state === "missing") {
    keptAt = (!hadValues && markUnchecked && newestKept(name)) || null;
    if (keptAt === null) return null;
  }
  let memory = { ...one.memory };
  if (state === "damaged") {
    keptAt = moveAside(name, one);
    step.kept[keptAt] = step.movedText ?? step.kept[keptAt];
    step.onMoved?.();
    // A newer file is there, or nothing is to be written.
    if (one.text !== null || !isWritten)
      return { keptAt, restored: false, failure: null };
  }
  if (!hadValues) {
    one.memory.unchecked = true;
    // The first kept file is the one with the user's settings.
    if (keptAt) one.memory.keptAt ??= keptAt;
  }
  if (hadValues) {
    dropApprovals(name, one);
    // A save that fails brings none back.
    memory = { ...one.memory };
  }
  try {
    (isWhole(name) ? replace : save)(one);
  } catch (refused) {
    // The further tries of a whole save look at the file first, and the last look is the answer.
    const e = refused === DENIED && one.isLocked ? LOCKED : refused;
    step.onSaveFailed?.();
    // Another process saved it.
    const isRead = !one.isLocked && stateOf(one) === "read";
    const blocked =
      (one.isLocked && LOCKED) || (step.isMoveBackFailing && DENIED);
    const isStuck = state === "damaged" && !isRead && blocked;
    // With no file there, the memory keeps the mark.
    if (isStuck || (state === "missing" && !isRead)) one.text ||= null;
    else one.memory = memory;
    if (isStuck) {
      const { message } = stepError(
        name,
        `${e}. The damaged file is now ${keptAt}, because it couldn't be moved back: ${blocked}`,
      );
      return { keptAt, restored: false, failure: message };
    }
    if (state === "damaged" && isRead)
      return { keptAt, restored: false, failure: null };
    if (state === "damaged" && keptAt) {
      one.text = step.kept[keptAt];
      delete step.kept[keptAt];
    }
    // A refused whole save leaves nothing: such bytes are another process's.
    const isOurs = state === "empty" && !isWhole(name) && !one.isLocked;
    if (isOurs && stateOf(one) === "damaged") one.text = "";
    throw stepError(name, e);
  }
  const restored = hadValues && step.movedText === null;
  return { keptAt, restored, failure: null };
}

/** What the app does as it exits: the guard closes every store, and writes one whose file is
 *  empty or damaged while it has values. */
export function quit() {
  const open = [["settings.json", disk] as const, ...others].filter(
    ([, { isOpen }]) => isOpen,
  );
  for (const [name, one] of open) {
    try {
      if (hasValues(one) && !one.isLocked && !one.isAway) act(name, one, false);
    } catch {
      // The guard logs it, and closes the store all the same.
    }
    one.isOpen = false;
  }
}

const MISSING = "The system cannot find the file specified. (os error 2)";
const LOCKED =
  "The process cannot access the file because it is being used by another process. (os error 32)";
const broken = (why: string) => `Failed to deserialize store. ${why}`;

/** What a file with bytes in it holds. Rust and the plugin take nothing but an object. */
function valuesIn(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw broken("EOF while parsing an object at line 1 column 1");
  }
  if (typeof value === "object" && value && !Array.isArray(value))
    return value as Record<string, unknown>;
  const type = Array.isArray(value) ? "sequence" : String(value);
  throw broken(`invalid type: ${type}, expected a map at line 1 column 0`);
}

function read(one: Disk): Record<string, unknown> {
  one.reads++;
  if (one.isLocked) throw LOCKED;
  if (one.text === null || one.isAway) throw MISSING;
  if (one.text === "")
    throw broken("EOF while parsing a value at line 1 column 0");
  return valuesIn(one.text);
}

const SETTINGS_FILE = /^(coldstart-([a-z0-9-]+-)?)?settings\.json$/;
const fileOf = (path: string) =>
  SETTINGS_FILE.test(path) ? disk : others.get(path);

const NOT_OPEN = "the store isn't open";
const isOpenAs = (one: Disk, rid: number) => one.isOpen && one.rid === rid;

/** `app_store_set_aside`. */
async function setAside(args: { store: string; markUnchecked: boolean }) {
  step.calls.push(args);
  step.onStart?.();
  const one = fileOf(args.store);
  if (step.isFailing) throw stepError(args.store, DENIED);
  if (one && !one.isOpen) throw stepError(args.store, NOT_OPEN);
  if (one?.isAway) throw stepError(args.store, MISSING);
  if (one?.isLocked) throw stepError(args.store, LOCKED);
  // A store that a test gave no file never has one.
  return one ? act(args.store, one, args.markUnchecked) : null;
}

/** `app_store_save`. */
async function saveWhole({ store: name, rid }: { store: string; rid: number }) {
  if (!isWhole(name))
    throw {
      kind: "invalidArgument",
      message: `invalid argument: ${name} is not a store that is saved this way`,
    };
  const one = fileOf(name);
  one?.writes.push("save");
  try {
    if (one && !isOpenAs(one, rid)) throw NOT_OPEN;
    // What was in memory then is saved, however long the save takes. A quit waits for it.
    const text = JSON.stringify(one?.memory);
    await one?.saveWait;
    if (one) pageSave(one, () => replace(one, text));
  } catch (e) {
    throw { kind: "command", message: `Couldn't save ${name}: ${e}` };
  }
}

/** The page's `invoke` with the two commands for stores in it; every other one goes on as
 *  before. */
export const withStoreStep = (
  original: typeof import("@/lib/tauri/invoke"),
) => ({
  ...original,
  invoke: (command: string, args?: Record<string, unknown>) => {
    if (command === "app_store_set_aside")
      return setAside(args as Parameters<typeof setAside>[0]);
    if (command === "app_store_save")
      return saveWhole(args as Parameters<typeof saveWhole>[0]);
    return original.invoke(command, args);
  },
});

// The plugin's own page half runs, over its commands.
(window as unknown as { __TAURI_INTERNALS__: object }).__TAURI_INTERNALS__ = {
  async invoke(
    command: string,
    args: {
      path?: string;
      rid?: number;
      key?: string;
      value?: unknown;
      ignoreDefaults?: boolean;
    } = {},
  ) {
    const { path = "", rid = 0, key = "", value, ignoreDefaults } = args;
    if (command === "plugin:store|load") {
      const one = fileOf(path) ?? file();
      if (!one.isOpen) {
        one.isOpen = true;
        one.rid = byRid.size + 1;
        byRid.set(one.rid, one);
        try {
          one.memory = read(one);
        } catch {
          one.memory = {};
        }
      }
      return one.rid;
    }
    const one = byRid.get(rid);
    if (!one || !isOpenAs(one, rid)) throw `The resource id ${rid} is invalid.`;
    const isBacked = one === disk || [...others.values()].includes(one);
    const write = /^plugin:store.(set|delete|clear|save)$/.exec(command)?.[1];
    if (write) one.writes.push(key ? `${write} ${key}` : write);
    switch (command) {
      case "plugin:store|get": {
        const answer = sent([one.memory[key], key in one.memory]);
        await one.onGet?.(key);
        return answer;
      }
      case "plugin:store|length":
        if (one.isLengthFailing) throw "no such store";
        return Object.keys(one.memory).length;
      case "plugin:store|keys":
        return Object.keys(one.memory);
      case "plugin:store|entries":
        return Object.entries(sent(one.memory));
      case "plugin:store|set":
        one.memory[key] = sent(value);
        if (one.isAutoSaved && !one.isLocked && !one.isAway) save(one);
        return;
      case "plugin:store|delete": {
        const had = key in one.memory;
        delete one.memory[key];
        return had;
      }
      case "plugin:store|clear":
        one.memory = {};
        return;
      case "plugin:store|reload":
        await one.wait;
        // Without the option, the plugin only adds what the file holds.
        one.memory = { ...(ignoreDefaults ? {} : one.memory), ...read(one) };
        return;
      case "plugin:store|save":
        await one.saveWait;
        for (const [name, other] of others)
          if (other === one && isWhole(name))
            throw new Error(`${name} was saved by the plugin`);
        if (isBacked) pageSave(one, save);
        return;
      case "plugin:resources|close":
        one.isOpen = false;
        return;
      default:
        throw new Error(`unmocked command: ${command}`);
    }
  },
};

export const storeLock = {
  withAppStoreLock: (_file: string, fn: () => Promise<unknown>) => {
    disk.locks++;
    if (disk.isFreeForWrites) disk.isLocked = false;
    return fn();
  },
};
