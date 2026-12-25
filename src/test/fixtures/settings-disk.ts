// A settings.json in memory, behind the plugin that keeps it: its first load drops every
// error, a re-read reports them. The texts are the plugin's own on Windows. A test file
// mocks the lock itself:
//   vi.mock("@/lib/app-store-lock", async () =>
//     (await import("./fixtures/settings-disk")).storeLock);

interface Disk {
  /** What the file holds; null = there is none. */
  text: string | null;
  isLocked: boolean;
  /** Whoever holds the file lets go as the next write begins. */
  isFreeForWrites: boolean;
  /** What the plugin keeps of it. */
  memory: Record<string, unknown>;
  reads: number;
  /** The plugin has it open, and saves it when the app exits. */
  isOpen: boolean;
  /** Holds every re-read until it settles. */
  wait: Promise<unknown> | null;
}
// `vi.resetModules` gives the app a new copy of this module.
const holder = globalThis as unknown as { settingsDisk?: Disk };
holder.settingsDisk ??= {
  text: null,
  isLocked: false,
  isFreeForWrites: false,
  memory: {},
  reads: 0,
  isOpen: false,
  wait: null,
};
export const disk: Disk = holder.settingsDisk;

/** Writes the file, as another window or a crash would. */
export function putSettings(settings: object | string | null) {
  disk.isLocked = false;
  disk.text =
    settings === null || typeof settings === "string"
      ? settings
      : JSON.stringify({ settings });
}

/** What the plugin does as the app exits. */
export function quit() {
  if (disk.isOpen) disk.text = JSON.stringify(disk.memory);
  disk.isOpen = false;
}

const MISSING = "The system cannot find the file specified. (os error 2)";
const LOCKED =
  "The process cannot access the file because it is being used by another process. (os error 32)";
const broken = (why: string) => `Failed to deserialize store. ${why}`;

function read(): Record<string, unknown> {
  disk.reads++;
  if (disk.isLocked) throw LOCKED;
  if (disk.text === null) throw MISSING;
  if (disk.text === "")
    throw broken("EOF while parsing a value at line 1 column 0");
  try {
    return JSON.parse(disk.text);
  } catch {
    throw broken("EOF while parsing an object at line 1 column 1");
  }
}

// The plugin's own page half runs, over its commands. The app has one store open here.
(window as unknown as { __TAURI_INTERNALS__: object }).__TAURI_INTERNALS__ = {
  async invoke(command: string, args: { key?: string; value?: unknown } = {}) {
    const { key = "", value } = args;
    switch (command) {
      case "plugin:store|load":
        if (disk.isOpen) return 1;
        disk.isOpen = true;
        try {
          disk.memory = read();
        } catch {
          disk.memory = {};
        }
        return 1;
      case "plugin:store|get":
        return [structuredClone(disk.memory[key]), key in disk.memory];
      case "plugin:store|entries":
        return Object.entries(structuredClone(disk.memory));
      case "plugin:store|set":
        disk.memory[key] = structuredClone(value);
        return;
      case "plugin:store|reload":
        await disk.wait;
        disk.memory = read();
        return;
      case "plugin:store|save":
        disk.text = JSON.stringify(disk.memory);
        return;
      case "plugin:resources|close":
        disk.isOpen = false;
        return;
      default:
        throw new Error(`unmocked command: ${command}`);
    }
  },
};

export const storeLock = {
  withAppStoreLock: (_file: string, fn: () => Promise<unknown>) => {
    if (disk.isFreeForWrites) disk.isLocked = false;
    return fn();
  },
};
