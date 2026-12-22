import { homeDir } from "@tauri-apps/api/path";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  type UserFolders,
  withoutLocalFileLinks,
} from "@/lib/ai/local-file-links";
import { invoke } from "@/lib/tauri/invoke";

vi.mock("@tauri-apps/api/path", () => ({ homeDir: vi.fn() }));
vi.mock("@/lib/tauri/invoke", () => ({ invoke: vi.fn() }));
const made = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ai/local-file-links", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/lib/ai/local-file-links")>();
  return {
    ...real,
    createLocalLinkCleaner: (own?: UserFolders) => {
      made(own);
      return real.createLocalLinkCleaner(own);
    },
  };
});

const REPO = "C:/ProjectRepos/app";

const only = (repo: string) => ({
  projects: [repo],
  checkouts: [],
  home: null,
});

/** The module as a fresh app start has it: the home folder is not known yet. */
async function started() {
  vi.resetModules();
  return import("@/lib/ai/own-folders");
}

/** The module once git has answered `identities` for their paths. */
async function knowing(identities: Record<string, string>) {
  const module = await started();
  // From the same module registry, so it fills the memo that is peeked.
  const { repoIdentityStrict } = await import("@/lib/git/repo-identity");
  for (const [path, identity] of Object.entries(identities)) {
    vi.mocked(invoke).mockResolvedValueOnce(identity);
    await repoIdentityStrict(path);
  }
  vi.mocked(invoke).mockClear();
  return module;
}

beforeEach(() => {
  vi.mocked(homeDir).mockReset();
  vi.mocked(invoke).mockReset();
  made.mockClear();
  vi.stubGlobal("isTauri", true);
});

describe("ownFolders", () => {
  it("adds the home folder once it is known", async () => {
    let resolve!: (folder: string) => void;
    vi.mocked(homeDir).mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const { loadHomeFolder, ownFolders } = await started();
    const loading = loadHomeFolder();
    expect(ownFolders(REPO)).toEqual(only(REPO));
    resolve("C:\\Users\\Jo Li");
    await loading;
    expect(ownFolders(REPO)).toEqual({
      projects: [REPO],
      checkouts: [],
      home: "C:\\Users\\Jo Li",
    });
    expect(
      withoutLocalFileLinks(
        "C:/ProjectRepos/app/a.ts C:/Users/Jo Li",
        ownFolders(REPO),
      ),
    ).toBe("a.ts ~");
  });

  it("tells its subscribers once the home folder is known", async () => {
    vi.mocked(homeDir).mockResolvedValue("C:/Users/jo");
    const { loadHomeFolder, ownFolders, subscribeOwnFolders } = await started();
    const seen: (string | null)[] = [];
    const stop = subscribeOwnFolders(() => seen.push(ownFolders().home));
    await loadHomeFolder();
    expect(seen).toEqual(["C:/Users/jo"]);
    stop();
    await loadHomeFolder();
    expect(seen).toHaveLength(1);
  });

  it.each<[string, string, string, string[]]>([
    [
      "a linked worktree",
      "D:/wt/shop-2",
      "C:/Work/shop/.git",
      ["C:/Work/shop"],
    ],
    [
      "a submodule",
      "C:/Work/shop/vendor/lib",
      "C:/Work/shop/.git/modules/vendor/lib",
      ["C:/Work/shop"],
    ],
    [
      "a submodule in a submodule",
      "/srv/shop/a/b",
      "/srv/shop/.git/modules/a/modules/b",
      ["/srv/shop"],
    ],
    [
      "a submodule in a linked worktree",
      "D:/wt/shop-2/vendor/lib",
      "C:/Work/shop/.git/worktrees/shop-2/modules/vendor/lib",
      ["C:/Work/shop"],
    ],
    [
      "a worktree's own git folder",
      "D:/wt/shop-2",
      "C:/Work/shop/.git/worktrees/shop-2",
      [],
    ],
    ["an ordinary checkout", "C:\\Work\\shop", "C:/Work/shop/.git", []],
    ["a bare repository", "/srv/wt", "/srv/shop.git", []],
    [
      "a bare repository in a dot folder",
      "/srv/shop/main",
      "/srv/shop/.bare",
      [],
    ],
    ["a path git knows no repository for", "/srv/x/.git", "/srv/x/.git", []],
  ])("knows whose git folder %s has", async (_name, path, identity, added) => {
    const { ownFolders } = await knowing({ [path]: identity });
    expect(ownFolders(path)).toEqual({
      projects: [path],
      checkouts: added,
      home: null,
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("asks git for nothing when the identity isn't known", async () => {
    const { ownFolders } = await started();
    expect(ownFolders("D:/wt/shop-2")).toEqual(only("D:/wt/shop-2"));
    expect(invoke).not.toHaveBeenCalled();
  });

  it("lists a main checkout that two folders share once", async () => {
    const { ownFolders } = await knowing({
      "D:/wt/a": "C:/Work/shop/.git",
      "D:/wt/b": "C:/Work/shop/.git",
    });
    const own = ownFolders("D:/wt/a", "D:/wt/b");
    expect(own.projects).toEqual(["D:/wt/a", "D:/wt/b"]);
    expect(own.checkouts).toEqual(["C:/Work/shop"]);
    expect(
      withoutLocalFileLinks("D:/wt/a/x.ts C:\\Work\\shop\\x.ts", own),
    ).toBe("x.ts .../shop\\x.ts");
  });

  it("lists a main checkout that the run works in as a project only", async () => {
    const { ownFolders } = await knowing({ "D:/review": "C:/Work/shop/.git" });
    expect(ownFolders("C:\\Work\\shop", "D:/review")).toEqual({
      projects: ["C:\\Work\\shop", "D:/review"],
      checkouts: [],
      home: null,
    });
  });

  it("returns only the given folders when reading the home folder fails", async () => {
    vi.mocked(homeDir).mockRejectedValue(new Error("no home"));
    const { loadHomeFolder, ownFolders } = await started();
    await expect(loadHomeFolder()).resolves.toBeUndefined();
    expect(ownFolders(REPO)).toEqual(only(REPO));
  });

  it("asks for no home folder outside Tauri", async () => {
    vi.stubGlobal("isTauri", undefined);
    const { loadHomeFolder, ownFolders } = await started();
    await loadHomeFolder();
    expect(homeDir).not.toHaveBeenCalled();
    expect(ownFolders(REPO)).toEqual(only(REPO));
  });

  it("a repeated or empty project folder changes nothing", async () => {
    vi.mocked(homeDir).mockResolvedValue("C:/ProjectRepos/home/");
    const { loadHomeFolder, ownFolders } = await started();
    await loadHomeFolder();
    const text = "C:/ProjectRepos/app/a.ts / C:/ProjectRepos/home C:/x";
    for (const own of [ownFolders(REPO), ownFolders(REPO, "", REPO)])
      expect(withoutLocalFileLinks(text, own)).toBe("a.ts / ~ C:/x");
  });

  it.each(["/", "C:\\", "/home"])(
    "a home folder of %j shortens nothing",
    async (home) => {
      vi.mocked(homeDir).mockResolvedValue(home);
      const { loadHomeFolder, ownFolders } = await started();
      await loadHomeFolder();
      const text = "C:/k/a.ts /home/z/b.ts /etc/hosts";
      expect(withoutLocalFileLinks(text, ownFolders(REPO))).toBe(text);
    },
  );
});

describe("foldersKnown", () => {
  /** Whether `wait` has settled by now. */
  async function isOver(wait: Promise<void>) {
    let over = false;
    void wait.then(() => {
      over = true;
    });
    await new Promise((r) => setTimeout(r, 0));
    return over;
  }

  /** A lookup that the test answers. */
  function held() {
    let answer!: (folder: string) => void;
    const promise = new Promise<string>((resolve) => {
      answer = resolve;
    });
    return { promise, answer };
  }

  it.each(["home", "identity"] as const)(
    "waits for the home folder and the identity (%s first)",
    async (first) => {
      const home = held();
      const identity = held();
      vi.mocked(homeDir).mockReturnValue(home.promise);
      vi.mocked(invoke).mockReturnValue(identity.promise);
      const { foldersKnown, loadHomeFolder, ownFolders } = await started();
      void loadHomeFolder();
      const wait = foldersKnown("D:/wt/shop-2");
      expect(await isOver(wait)).toBe(false);
      const answers = [
        () => home.answer("C:/Users/jo"),
        () => identity.answer("C:/Work/shop/.git"),
      ];
      if (first === "identity") answers.reverse();
      answers[0]();
      expect(await isOver(wait)).toBe(false);
      answers[1]();
      expect(await isOver(wait)).toBe(true);
      expect(ownFolders("D:/wt/shop-2")).toEqual({
        projects: ["D:/wt/shop-2"],
        checkouts: ["C:/Work/shop"],
        home: "C:/Users/jo",
      });
    },
  );

  it("asks git for nothing while the identity is fresh", async () => {
    const { foldersKnown } = await knowing({ [REPO]: `${REPO}/.git` });
    await foldersKnown(REPO);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("asks again for an expired identity, and the run uses the new one", async () => {
    // Only the memo's clock: `isOver` needs real timers.
    vi.useFakeTimers({ toFake: ["performance"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const path = "D:/wt/shop-2";
    const { createRunCleaner, foldersKnown } = await knowing({
      [path]: "C:/Work/old/.git",
    });
    const { IDENTITY_TTL_MS } = await import("@/lib/git/repo-identity");
    vi.advanceTimersByTime(IDENTITY_TTL_MS);
    const identity = held();
    vi.mocked(invoke).mockReturnValue(identity.promise);
    const wait = foldersKnown(path);
    expect(await isOver(wait)).toBe(false);
    identity.answer("C:/Work/shop/.git");
    await wait;
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(createRunCleaner(path)("C:/Work/shop/a.ts C:/Work/old/a.ts")).toBe(
      ".../shop/a.ts C:/Work/old/a.ts",
    );
  });

  it("settles when a lookup throws at once", async () => {
    vi.mocked(invoke).mockImplementation(() => {
      throw new Error("no bridge");
    });
    const { foldersKnown } = await started();
    await expect(foldersKnown(REPO)).resolves.toBeUndefined();
  });

  it("waits for no home folder that nothing reads", async () => {
    vi.mocked(invoke).mockResolvedValue(REPO);
    const { foldersKnown } = await started();
    await foldersKnown(REPO);
    expect(homeDir).not.toHaveBeenCalled();
  });

  it("settles when both lookups fail", async () => {
    vi.mocked(homeDir).mockRejectedValue(new Error("no home"));
    vi.mocked(invoke).mockRejectedValue(new Error("no git"));
    const { foldersKnown, loadHomeFolder, ownFolders } = await started();
    void loadHomeFolder();
    await expect(foldersKnown(REPO)).resolves.toBeUndefined();
    expect(ownFolders(REPO)).toEqual(only(REPO));
  });
});

describe("createRunCleaner", () => {
  const TEXT = "D:/wt/shop-2/a.ts C:/Work/shop/a.ts C:/Users/jo/a.ts";

  it("shortens a folder that becomes known during the run", async () => {
    vi.mocked(homeDir).mockResolvedValue("C:/Users/jo");
    const { createRunCleaner, loadHomeFolder } = await started();
    const clean = createRunCleaner("D:/wt/shop-2");
    expect(clean(TEXT)).toBe("a.ts C:/Work/shop/a.ts C:/Users/jo/a.ts");
    await loadHomeFolder();
    expect(clean(TEXT)).toBe("a.ts C:/Work/shop/a.ts ~/a.ts");
    const { repoIdentityStrict } = await import("@/lib/git/repo-identity");
    vi.mocked(invoke).mockResolvedValueOnce("C:/Work/shop/.git");
    await repoIdentityStrict("D:/wt/shop-2");
    expect(clean(TEXT)).toBe("a.ts .../shop/a.ts ~/a.ts");
  });

  it("keeps its work while the folders stay the same", async () => {
    vi.mocked(homeDir).mockResolvedValue("C:/Users/jo");
    const { createRunCleaner, loadHomeFolder } = await started();
    const clean = createRunCleaner(REPO, "D:/review");
    for (let end = 1; end < TEXT.length; end++) clean(TEXT.slice(0, end));
    expect(made).toHaveBeenCalledTimes(1);
    await loadHomeFolder();
    clean(TEXT);
    clean(TEXT);
    expect(made).toHaveBeenCalledTimes(2);
    expect(clean("C:/ProjectRepos/app/a.ts D:/review/b.ts")).toBe("a.ts b.ts");
  });
});
