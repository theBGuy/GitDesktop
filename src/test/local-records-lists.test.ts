// The lists of the local pull requests and issues beside this window's own operations: what a
// list answers is in the file, or was there until an operation that is over.
import { QueryObserver } from "@tanstack/react-query";
import {
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { putFile, resetDisk } from "./fixtures/settings-disk";

const h = vi.hoisted(() => ({
  identity: vi.fn<(repo: string) => Promise<string>>(),
}));

vi.mock(
  "@/lib/app-store-lock",
  async () => (await import("./fixtures/settings-disk")).storeLock,
);
vi.mock("@/lib/tauri/invoke", async (original) => {
  const real = await original<typeof import("@/lib/tauri/invoke")>();
  return (await import("./fixtures/settings-disk")).withStoreStep({
    ...real,
    invoke: ((command: string, { repoPath }: { repoPath: string }) => {
      if (command === "git_repo_identity") return h.identity(repoPath);
      throw new Error(`unexpected ${command}`);
    }) as typeof real.invoke,
  });
});

const REPO = "C:/repos/shop";
const ID = `${REPO}/.git`;
const RECORDS = ["a", "b"].map((id) => ({
  id,
  status: "open",
  labels: [],
  comments: [],
}));
const COMMENT = { id: "note", body: "Looks good", createdAt: "x" };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const settle = () => new Promise((r) => setTimeout(r, 10));

async function unopened(name: string, key = ID) {
  const file = putFile(name, JSON.stringify({ [key]: RECORDS }));
  const prs = await import("@/lib/pulls/local");
  const issues = await import("@/lib/issues/local");
  const isPrs = name === "local-prs.json";
  return {
    file,
    list: (): Promise<{ id: string; status: string }[]> =>
      isPrs ? prs.listLocalPrs(REPO) : issues.listLocalIssues(REPO),
    reread: () => (isPrs ? prs.reloadLocalPrs() : issues.reloadLocalIssues()),
    comment: (repo = REPO): Promise<unknown> => {
      const comments = [COMMENT];
      return isPrs
        ? prs.updateLocalPr(repo, "a", (pr) => ({ ...pr, comments }))
        : issues.updateLocalIssue(repo, "a", (one) => ({ ...one, comments }));
    },
    remove: (): Promise<unknown> =>
      isPrs ? prs.deleteLocalPr(REPO, "a") : issues.deleteLocalIssue(REPO, "a"),
    close: (): Promise<unknown> => {
      const status = "closed";
      return isPrs
        ? prs.updateLocalPr(REPO, "a", (pr) => ({ ...pr, status }))
        : issues.updateLocalIssue(REPO, "a", (one) => ({ ...one, status }));
    },
  };
}
async function opened(name: string, key = ID) {
  const page = await unopened(name, key);
  await page.list();
  return page;
}

// Each test evaluates the modules anew; reading them for the first time can outlast a test.
beforeAll(async () => {
  await import("@/lib/pulls/queries");
  await import("@/lib/issues/local");
}, 60_000);
beforeEach(() => {
  resetDisk();
  vi.resetModules();
  h.identity.mockReset();
  h.identity.mockImplementation(async (repo) => `${repo}/.git`);
});

describe.each(["local-prs.json", "local-issues.json"])("%s", (name) => {
  it.each([
    ["remove", "works", [["b", "open"]]],
    [
      "remove",
      "fails",
      [
        ["a", "open"],
        ["b", "open"],
      ],
    ],
    [
      "close",
      "works",
      [
        ["a", "closed"],
        ["b", "open"],
      ],
    ],
    [
      "close",
      "fails",
      [
        ["a", "open"],
        ["b", "open"],
      ],
    ],
  ] as const)(
    "a list asked for while the save of a %s goes on answers once it is over, when it %s",
    async (write, ending, listed) => {
      const page = await opened(name);
      const saving = deferred();
      page.file.saveWait = saving.promise;
      page.file.nextSaves = [ending];
      const written = page[write]().then(
        () => "works",
        () => "fails",
      );
      await vi.waitFor(() => expect(page.file.writes).toContain("save"));
      const answered = vi.fn();
      const list = page.list().then((all) => {
        answered();
        return all.map(({ id, status }) => [id, status]);
      });
      await settle();
      expect(answered).not.toHaveBeenCalled();
      saving.resolve();
      expect(await written).toBe(ending);
      expect(await list).toEqual(listed);
    },
  );

  it("a list holds every record when a write moves the old key in the middle of its two reads", async () => {
    const page = await opened(name, REPO);
    let written: Promise<unknown> | null = null;
    page.file.onGet = async (key) => {
      if (key !== ID) return;
      page.file.onGet = null;
      written = page.comment();
      await settle();
    };
    const list = await page.list();
    expect(written).not.toBeNull();
    expect(list.map(({ id }) => id)).toEqual(["a", "b"]);
    await written;
    expect(Object.keys(JSON.parse(page.file.text ?? ""))).toEqual([ID]);
  });

  it("a list holds every record when a write ahead of it learns the repository's identity", async () => {
    // Git couldn't say at first, which is remembered for a while.
    h.identity.mockImplementation(async (repo) => repo);
    const page = await opened(name, REPO);
    const { IDENTITY_TTL_MS } = await import("@/lib/git/repo-identity");
    const reading = deferred();
    page.file.wait = reading.promise;
    const ahead = page.reread();
    const written = page.comment();
    const list = page.list();
    await settle();
    expect(h.identity).toHaveBeenCalledTimes(1);
    h.identity.mockImplementation(async (repo) => `${repo}/.git`);
    const later = performance.now() + IDENTITY_TTL_MS;
    const clock = vi.spyOn(performance, "now").mockReturnValue(later);
    onTestFinished(() => clock.mockRestore());
    page.file.wait = null;
    reading.resolve();
    await Promise.all([ahead, written]);
    expect((await list).map(({ id }) => id)).toEqual(["a", "b"]);
    expect(Object.keys(JSON.parse(page.file.text ?? ""))).toEqual([ID]);
    // The write's own question: the list asks none in the queue.
    expect(h.identity).toHaveBeenCalledTimes(2);
  });

  it("a list that waits for git holds nothing up", async () => {
    const page = await opened(name);
    // The first answer is remembered, so another checkout's list asks.
    const other = "C:/repos/slow";
    const git = deferred();
    h.identity.mockImplementation(async (repo) => {
      if (repo === other) await git.promise;
      return `${repo}/.git`;
    });
    const isPrs = name === "local-prs.json";
    const slow = isPrs
      ? (await import("@/lib/pulls/local")).listLocalPrs(other)
      : (await import("@/lib/issues/local")).listLocalIssues(other);
    await page.comment();
    git.resolve();
    expect(await slow).toEqual([]);
  });

  it("a list whose open fails rejects, has nothing read again and leaves the next ones working", async () => {
    const page = await unopened(name);
    const { queryClient } = await import("@/lib/query-client");
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    page.file.isLocked = true;
    const failed = page.list().catch((e: unknown) => e);
    const next = page.list().catch((e: unknown) => e);
    expect(await failed).toMatch("os error 32");
    page.file.isLocked = false;
    expect(await next).toHaveLength(2);
    await page.comment();
    expect(await page.list()).toEqual([
      expect.objectContaining({ id: "a", comments: [COMMENT] }),
      expect.objectContaining({ id: "b" }),
    ]);
    expect(invalidate).not.toHaveBeenCalled();
  });
});

it("a failed operation has the open lists read once more, also when that read fails too", async () => {
  const page = await unopened("local-prs.json");
  page.file.isLocked = true;
  const { queryClient } = await import("@/lib/query-client");
  const { localPrsOptions } = await import("@/lib/pulls/queries");
  const read = vi.fn(page.list);
  const observer = new QueryObserver(queryClient, {
    ...localPrsOptions(REPO),
    queryFn: read,
    retry: false,
  });
  onTestFinished(observer.subscribe(() => undefined));
  await vi.waitFor(() =>
    expect(observer.getCurrentResult().status).toBe("error"),
  );
  expect(read).toHaveBeenCalledTimes(1);
  await expect(page.reread()).rejects.toMatch("os error 32");
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  // Longer than an open that fails.
  await new Promise((r) => setTimeout(r, 400));
  expect(read).toHaveBeenCalledTimes(2);
});
