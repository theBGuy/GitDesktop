import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadCommitOptions,
  saveCommitOption,
} from "@/lib/commit-options/store";
import { migrateRepoData } from "@/lib/repo-data-migration";

// The real migration and the real options store over one in-memory map per store
// file, answered at the Tauri IPC layer the store plugin calls. The store lock,
// the identity resolver and the task-scope re-home stand aside.
const h = vi.hoisted(() => ({
  files: new Map<string, Map<string, unknown>>(),
  rids: [] as Map<string, unknown>[],
  /** A folder whose identity can't be read for now. */
  unread: null as string | null,
}));

vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: async (_file: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/lib/scripts/store", () => ({
  rehomeTaskScopes: async () => undefined,
}));
vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: async (_cmd: string, args: { repoPath: string }) => {
    if (args.repoPath === h.unread) throw new Error("ipc down");
    return `${args.repoPath}/.git`;
  },
}));

const OLD = "C:/repos/moved-from";
const NEW = "C:/repos/moved-to";
const FILE = "commit-options.json";
const records = () => h.files.get(FILE) as Map<string, unknown>;

beforeEach(() => {
  // Kept across cases: the store module memoizes its opened handle.
  if (!h.files.has(FILE)) h.files.set(FILE, new Map());
  records().clear();
  records().set(`${OLD}/.git`, { signoff: true, pushAfterCommit: false });
  mockIPC((cmd, payload) => {
    const args = (payload ?? {}) as {
      path?: string;
      rid?: number;
      key?: string;
      value?: unknown;
    };
    if (cmd === "plugin:store|load") {
      const path = args.path ?? "";
      const data = h.files.get(path) ?? new Map<string, unknown>();
      h.files.set(path, data);
      return h.rids.push(data);
    }
    const data = h.rids[(args.rid ?? 0) - 1];
    if (data === undefined) throw new Error(`no store for ${cmd}`);
    const key = args.key ?? "";
    switch (cmd) {
      case "plugin:store|get":
        return [structuredClone(data.get(key)), data.has(key)];
      case "plugin:store|set":
        data.set(key, structuredClone(args.value));
        return null;
      case "plugin:store|delete":
        return data.delete(key);
      case "plugin:store|keys":
        return [...data.keys()];
      case "plugin:store|entries":
        return [...data.entries()];
      case "plugin:store|save":
      case "plugin:store|reload":
        return null;
      default:
        throw new Error(`unexpected ${cmd}`);
    }
  });
});

afterEach(() => {
  h.unread = null;
  clearMocks();
});

describe("relocating a repository", () => {
  it("moves its commit options to the new folder", async () => {
    await migrateRepoData(OLD, NEW);
    expect([...records().keys()]).toEqual([`${NEW}/.git`]);
    await expect(loadCommitOptions(NEW)).resolves.toEqual({
      signoff: true,
      pushAfterCommit: false,
    });
  });

  it("moves them when the new folder's identity couldn't be read at the time", async () => {
    // A folder this file hasn't resolved: a known identity would stand in.
    const folder = "C:/repos/moved-unread";
    h.unread = folder;
    await migrateRepoData(OLD, folder);
    expect([...records().keys()]).toEqual([folder]);
    h.unread = null;
    await expect(loadCommitOptions(folder)).resolves.toEqual({
      signoff: true,
      pushAfterCommit: false,
    });
    expect([...records().keys()]).toEqual([folder]);
    await saveCommitOption(folder, "pushAfterCommit", true);
    expect([...records()]).toEqual([
      [`${folder}/.git`, { signoff: true, pushAfterCommit: true }],
    ]);
  });

  it("keeps options already saved for the new folder", async () => {
    records().set(`${NEW}/.git`, { signoff: false, pushAfterCommit: true });
    await migrateRepoData(OLD, NEW);
    expect([...records().keys()]).toEqual([`${NEW}/.git`]);
    await expect(loadCommitOptions(NEW)).resolves.toEqual({
      signoff: false,
      pushAfterCommit: true,
    });
  });
});
