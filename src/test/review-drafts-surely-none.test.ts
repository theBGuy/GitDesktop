// What counts as "surely no pending comment" of a pull request, asked of the real store
// over a file in memory.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { putFile, resetDisk } from "./fixtures/settings-disk";

const FILE = "pr-review-drafts.json";
const REPO = "C:/repos/review";
const ID = "C:/repos/review/.git";
const COMMENT = {
  id: "d1",
  path: "src/a.ts",
  line: 3,
  side: "new",
  body: "Rename this.",
  createdAt: "2026-11-01T00:00:00Z",
};

/** The stores' locks, each a queue of its holders. */
const lock = vi.hoisted(() => {
  const last = new Map<string, Promise<unknown>>();
  return {
    hold<T>(file: string, fn: () => Promise<T>): Promise<T> {
      const run = (last.get(file) ?? Promise.resolve()).then(fn);
      last.set(
        file,
        run.catch(() => undefined),
      );
      return run;
    },
  };
});
vi.mock("@/lib/app-store-lock", () => ({ withAppStoreLock: lock.hold }));
vi.mock("sonner", () => ({ toast: { warning: vi.fn() } }));
vi.mock("@/lib/tauri/invoke", async (original) =>
  (await import("./fixtures/settings-disk")).withStoreStep(await original()),
);
vi.mock("@/lib/git/repo-identity", async (original) => ({
  ...(await original<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: async () => ID,
}));

/** The file with these values, and the question about pull request 7 in one lens. */
async function start(values: object, lens: "origin" | "upstream" = "origin") {
  const file = putFile(FILE, JSON.stringify(values));
  const { surelyNoDrafts } = await import("@/lib/pulls/review-drafts");
  return { file, ask: () => surelyNoDrafts(REPO, lens, 7) };
}

// The first import compiles the store's modules, which can outlast one test's time.
beforeAll(async () => {
  await import("@/lib/pulls/review-drafts");
}, 60_000);
beforeEach(() => {
  vi.resetModules();
  resetDisk();
});

describe("surely no pending comment", () => {
  it.each([
    ["under the repository", { [ID]: { "origin#7": [COMMENT] } }],
    ["under the checkout path", { [REPO]: { "origin#7": [COMMENT] } }],
    ["under the bare number", { [ID]: { "7": [COMMENT] } }],
  ])("isn't said over a comment stored %s", async (_where, values) => {
    const { ask } = await start(values);
    expect(await ask()).toBe(false);
  });

  it.each([
    ["another pull request", "origin", { "origin#8": [COMMENT] }],
    ["the other lens", "origin", { "upstream#7": [COMMENT] }],
    // A bare number stands for the origin lens alone.
    ["a bare number", "upstream", { "7": [COMMENT] }],
  ] as const)("is said over a comment of %s", async (_of, lens, stored) => {
    const { ask } = await start({ [ID]: stored }, lens);
    expect(await ask()).toBe(true);
  });

  it("waits for a writer that holds the file's lock, and counts its comment", async () => {
    const { file, ask } = await start({});
    expect(await ask()).toBe(true);
    let write: () => void = () => undefined;
    const written = new Promise<void>((resolve) => {
      write = resolve;
    });
    const writer = lock.hold(FILE, async () => {
      await written;
      file.text = JSON.stringify({ [ID]: { "origin#7": [COMMENT] } });
    });
    const answer = ask();
    // Without the lock, the file would be read in here.
    await new Promise((resolve) => setTimeout(resolve, 20));
    write();
    await writer;
    expect(await answer).toBe(false);
  });

  it("isn't said while the file is empty", async () => {
    const { file, ask } = await start({});
    expect(await ask()).toBe(true);
    file.text = "";
    expect(await ask()).toBe(false);
  });

  it("isn't said as a damaged file is set aside, and is from then on", async () => {
    const { file, ask } = await start({});
    expect(await ask()).toBe(true);
    file.text = '{"C:/repos';
    expect(await ask()).toBe(false);
    expect(file.text).toBeNull();
    expect(await ask()).toBe(true);
  });
});
