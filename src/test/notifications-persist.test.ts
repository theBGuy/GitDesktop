// The inbox's writes to its store file. `memory` is what the store plugin answers a read
// with and `disk` the file; a `set` reaches both once it settles, after its own delay or
// when the case releases it, as two calls in flight at once can settle in either order.
// The inbox reads its store on import, so each case imports it afresh.
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = { id: string; title: string; read: boolean };

const h = vi.hoisted(() => ({
  memory: undefined as unknown,
  disk: undefined as unknown,
  // When true, each `set` waits in `held` until the case settles it.
  hold: false,
  held: [] as { resolve: () => void; reject: (error: Error) => void }[],
  // Delays of the next sets, in ms.
  waits: [] as number[],
  failOpens: 0,
  // Holds the next read of the inbox.
  readGate: null as Promise<void> | null,
  failReads: 0,
  // Every list handed to `set`, in call order.
  written: [] as unknown[],
  inFlight: 0,
  mostInFlight: 0,
}));

vi.mock("@/lib/plugin-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plugin-store")>()),
  memoizedStoreLoader: (file: string) => async () => {
    const inbox = file === "notifications.json";
    if (inbox && h.failOpens > 0) {
      h.failOpens--;
      throw new Error("couldn't open");
    }
    return {
      get: async () => {
        if (!inbox) return undefined;
        const gate = h.readGate;
        h.readGate = null;
        if (gate !== null) await gate;
        if (h.failReads > 0) {
          h.failReads--;
          throw new Error("unreadable");
        }
        return structuredClone(h.memory);
      },
      set: async (_key: string, value: unknown) => {
        if (!inbox) return;
        h.written.push(structuredClone(value));
        h.inFlight++;
        h.mostInFlight = Math.max(h.mostInFlight, h.inFlight);
        try {
          if (h.hold)
            await new Promise<void>((resolve, reject) => {
              h.held.push({ resolve, reject });
            });
          else await new Promise((r) => setTimeout(r, h.waits.shift() ?? 0));
          h.memory = structuredClone(value);
          h.disk = structuredClone(value);
        } finally {
          h.inFlight--;
        }
      },
    };
  },
}));

const stored = (id: string) => ({
  id,
  kind: "ci-run",
  tone: "info",
  title: id,
  ts: 1,
  read: false,
  repoPath: "C:/repos/beta",
  repoName: "beta",
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const flush = async () => {
  for (let i = 0; i < 4; i++) await sleep(0);
};

async function start() {
  vi.resetModules();
  const store = await import("@/lib/stores/notifications");
  await flush();
  const push = (title: string) =>
    store.pushNotification({
      kind: "ci-run",
      tone: "info",
      title,
      repoPath: "C:/repos/beta",
      repoName: "beta",
    });
  return { ...store, push };
}

const titles = (list: unknown) =>
  (list as Row[] | undefined)?.map((n) => n.title);
const settleNext = () => {
  const next = h.held.shift();
  if (next === undefined) throw new Error("no write is waiting");
  return next;
};

beforeEach(() => {
  h.memory = undefined;
  h.disk = undefined;
  h.hold = false;
  h.held.length = 0;
  h.waits.length = 0;
  h.failOpens = 0;
  h.readGate = null;
  h.failReads = 0;
  h.written.length = 0;
  h.inFlight = 0;
  h.mostInFlight = 0;
});

describe("the inbox writes one list at a time", () => {
  it("keeps the newer list when the first write is the slower one", async () => {
    const inbox = await start();
    h.waits.push(30, 1);
    const id = inbox.push("built");
    await sleep(5);
    inbox.markNotificationRead(id);
    await sleep(80);
    expect((h.disk as Row[]).map((n) => [n.title, n.read])).toEqual([
      ["built", true],
    ]);
    expect(h.mostInFlight).toBe(1);
  });

  it("writes five changes made during a write in one more write", async () => {
    const inbox = await start();
    h.hold = true;
    inbox.push("0");
    await flush();
    for (let i = 1; i <= 5; i++) {
      inbox.push(String(i));
      await flush();
    }
    expect(h.written).toHaveLength(1);
    settleNext().resolve();
    await flush();
    expect(h.written).toHaveLength(2);
    settleNext().resolve();
    await flush();
    expect(h.written.map(titles)).toEqual([
      ["0"],
      ["5", "4", "3", "2", "1", "0"],
    ]);
    expect(h.disk).toEqual(h.written[1]);
    expect(h.mostInFlight).toBe(1);
  });

  it.each([0, 1, 2, 3, 4, 5, 6])(
    "writes a change made %i microtasks after a write is released",
    async (k) => {
      const inbox = await start();
      h.hold = true;
      inbox.push("first");
      await flush();
      const held = settleNext();
      h.hold = false;
      held.resolve();
      for (let i = 0; i < k; i++) await Promise.resolve();
      inbox.push("second");
      await flush();
      expect(titles(h.disk)).toEqual(["second", "first"]);
      expect(h.mostInFlight).toBe(1);
    },
  );
});

describe("a write that fails", () => {
  it("doesn't stop the change waiting behind it", async () => {
    const inbox = await start();
    h.hold = true;
    inbox.push("first");
    await flush();
    inbox.push("second");
    await flush();
    settleNext().reject(new Error("disk full"));
    await flush();
    settleNext().resolve();
    await flush();
    expect(titles(h.disk)).toEqual(["second", "first"]);
    expect(h.written).toHaveLength(2);
  });

  it("doesn't stop the next change when nothing was waiting", async () => {
    const inbox = await start();
    h.hold = true;
    inbox.push("first");
    await flush();
    settleNext().reject(new Error("disk full"));
    await flush();
    expect(h.disk).toBeUndefined();
    h.hold = false;
    inbox.push("second");
    await flush();
    expect(titles(h.disk)).toEqual(["second", "first"]);
  });

  it("opens the store again for the next change when it couldn't be opened", async () => {
    const inbox = await start();
    h.failOpens = 1;
    inbox.push("first");
    await flush();
    expect(h.failOpens).toBe(0);
    expect(h.written).toEqual([]);
    inbox.push("second");
    await flush();
    expect(titles(h.disk)).toEqual(["second", "first"]);
  });
});

describe("a start that only reads", () => {
  it.each([
    ["two stored rows", [stored("a"), stored("b")], [stored("a"), stored("b")]],
    ["no file", undefined, undefined],
    [
      "a plugin copy older than the file",
      [stored("a")],
      [stored("c"), stored("b"), stored("a")],
    ],
  ])("writes nothing over %s", async (_name, memory, disk) => {
    h.memory = memory;
    h.disk = structuredClone(disk);
    const inbox = await start();
    // The read landed: a row of it is there to find.
    expect(inbox.hasNotification("a")).toBe(memory !== undefined);
    expect(h.written).toEqual([]);
    expect(h.disk).toEqual(disk);
  });

  it("still writes a push made after it, ahead of the rows it read", async () => {
    h.memory = [stored("a"), stored("b")];
    h.disk = [stored("a"), stored("b")];
    const inbox = await start();
    expect(h.written).toEqual([]);
    inbox.push("new");
    await flush();
    expect(titles(h.disk)).toEqual(["new", "a", "b"]);
    expect(h.written).toHaveLength(1);
  });
});

describe("a push made before the inbox is read", () => {
  it("is written ahead of the rows the read brings", async () => {
    h.memory = [stored("a")];
    let release = () => undefined as void;
    h.readGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inbox = await start();
    inbox.push("early");
    await flush();
    expect(h.written).toEqual([]);
    release();
    await flush();
    expect(titles(h.disk)).toEqual(["early", "a"]);
  });

  it("is written once a later read works, one that only a read mark started", async () => {
    h.memory = [stored("a")];
    // The start's own read, then the push's.
    h.failReads = 2;
    const inbox = await start();
    inbox.push("early");
    await flush();
    expect(h.failReads).toBe(0);
    expect(h.written).toEqual([]);
    inbox.markNotificationRead("nowhere");
    await flush();
    expect(titles(h.disk)).toEqual(["early", "a"]);
  });
});
