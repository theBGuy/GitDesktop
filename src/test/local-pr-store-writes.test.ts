// The real local pull request store over its file: what a check of a record waits for, and
// which updates reach the file.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalPr } from "@/lib/pulls/local";
import { putFile, resetDisk } from "./fixtures/settings-disk";

const h = vi.hoisted(() => ({
  events: [] as string[],
  /** The lock is free once this settles. */
  held: Promise.resolve() as Promise<void>,
  identity: vi.fn<(repo: string) => Promise<string>>(),
}));

vi.mock("@/lib/tauri/invoke", async (original) =>
  (await import("./fixtures/settings-disk")).withStoreStep(await original()),
);
vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: async (file: string, fn: () => Promise<unknown>) => {
    h.events.push(`lock ${file}`);
    await h.held;
    try {
      return await fn();
    } finally {
      h.events.push("release");
    }
  },
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: (repo: string) => h.identity(repo),
}));

const REPO = "C:/repos/demo";
const ID = "C:/repos/demo/.git";
const TIP = "e".repeat(40);

const PR: LocalPr = {
  id: "a",
  title: "PR A",
  body: "",
  base: "main",
  head: "feat",
  status: "open",
  approved: true,
  approvedCommit: TIP,
  labels: [],
  comments: [],
  createdAt: "2026-01-01T00:00:00Z",
};
const fileWith = (...prs: object[]) => JSON.stringify({ [ID]: prs });

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const settle = () => new Promise((r) => setTimeout(r, 10));

/** The module over a store file it has already read once. */
async function opened(text: string) {
  vi.resetModules();
  const file = putFile("local-prs.json", text);
  const store = await import("@/lib/pulls/local");
  await store.listLocalPrs(REPO);
  h.events.length = 0;
  h.identity.mockClear();
  file.reads = 0;
  return { file, store };
}

beforeEach(() => {
  resetDisk();
  h.events.length = 0;
  h.held = Promise.resolve();
  h.identity.mockReset();
  h.identity.mockResolvedValue(ID);
});

describe("readLocalPrFromDisk", () => {
  it("waits for a save that has the file empty, and answers what that save wrote", async () => {
    const { file, store } = await opened(fileWith(PR));
    const saved = deferred<void>();
    h.held = saved.promise;
    file.text = "";
    const answer = store.readLocalPrFromDisk(REPO, "a");
    await settle();
    expect(h.events).toEqual(["lock local-prs.json"]);
    expect(file.reads).toBe(0);
    file.text = fileWith({ ...PR, approved: false, approvedCommit: undefined });
    saved.resolve();
    expect((await answer)?.approved).toBe(false);
    expect(h.events).toEqual(["lock local-prs.json", "release"]);
    expect(file.reads).toBe(1);
    expect(file.writes).toEqual([]);
  });

  it("looks the record up before it lets the lock go", async () => {
    const { file, store } = await opened(fileWith(PR));
    const lookup = deferred<void>();
    file.onGet = () => lookup.promise;
    const answer = store.readLocalPrFromDisk(REPO, "a");
    await settle();
    expect(file.reads).toBe(1);
    expect(h.events).toEqual(["lock local-prs.json"]);
    lookup.resolve();
    expect(await answer).toEqual(PR);
    expect(h.events).toEqual(["lock local-prs.json", "release"]);
  });

  it("asks which repository it is before it takes the lock, and not again under it", async () => {
    const { store } = await opened(fileWith(PR));
    const identity = deferred<string>();
    h.identity.mockReturnValue(identity.promise);
    const answer = store.readLocalPrFromDisk(REPO, "a");
    await settle();
    expect(h.identity).toHaveBeenCalledTimes(1);
    expect(h.events).toEqual([]);
    identity.resolve(ID);
    expect(await answer).toEqual(PR);
    expect(h.identity).toHaveBeenCalledTimes(1);
  });

  it("answers from memory over a file that stays empty", async () => {
    const { file, store } = await opened(fileWith(PR));
    file.text = "";
    expect(await store.readLocalPrFromDisk(REPO, "a")).toEqual(PR);
  });

  it("still finds a record kept under the checkout's own path", async () => {
    const { store } = await opened(JSON.stringify({ [REPO]: [PR] }));
    expect(await store.readLocalPrFromDisk(REPO, "a")).toEqual(PR);
    expect(await store.readLocalPrFromDisk(REPO, "b")).toBeUndefined();
  });
});

describe("updateLocalPr", () => {
  it("saves nothing when the callback returns the record it was given", async () => {
    // No labels: the record handed over is one the store filled in.
    const { labels: _, ...old } = PR;
    const { file, store } = await opened(fileWith(old, { ...PR, id: "b" }));
    const before = file.text;
    let given: LocalPr | undefined;
    const written = await store.updateLocalPr(REPO, "a", (cur) => {
      given = cur;
      return cur;
    });
    expect(written).toBe(given);
    expect(written).toEqual(PR);
    expect(file.writes).toEqual([]);
    expect(file.text).toBe(before);
  });

  it("saves a changed record once, beside the others", async () => {
    const { file, store } = await opened(fileWith(PR, { ...PR, id: "b" }));
    const written = await store.updateLocalPr(REPO, "a", (cur) => ({
      ...cur,
      title: "Renamed",
    }));
    expect(written).toEqual({ ...PR, title: "Renamed" });
    expect(file.writes).toEqual([`set ${ID}`, "save"]);
    expect(JSON.parse(file.text ?? "")).toEqual({
      [ID]: [written, { ...PR, id: "b" }],
    });
  });

  it("still moves records off the checkout's own path when the callback changes nothing", async () => {
    // A checkout of its own: the move runs once per path for the whole file.
    const old = "C:/repos/demo-wt";
    const { file, store } = await opened(JSON.stringify({ [old]: [PR] }));
    expect(await store.updateLocalPr(old, "a", (cur) => cur)).toEqual(PR);
    expect(JSON.parse(file.text ?? "")).toEqual({ [ID]: [PR] });
    expect(file.writes).toEqual([`set ${ID}`, `delete ${old}`, "save"]);
  });

  it("rejects for a record that is gone and leaves the others as they were", async () => {
    const { file, store } = await opened(fileWith(PR));
    await expect(store.updateLocalPr(REPO, "b", (cur) => cur)).rejects.toThrow(
      "no local PR with id b",
    );
    expect(JSON.parse(file.text ?? "")).toEqual({ [ID]: [PR] });
  });
});
