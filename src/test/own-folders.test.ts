import { homeDir } from "@tauri-apps/api/path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withoutLocalFileLinks } from "@/lib/ai/local-file-links";

vi.mock("@tauri-apps/api/path", () => ({ homeDir: vi.fn() }));

const REPO = "C:/ProjectRepos/app";

/** The module as a fresh app start has it: the home folder is not known yet. */
async function started() {
  vi.resetModules();
  return import("@/lib/ai/own-folders");
}

beforeEach(() => {
  vi.mocked(homeDir).mockReset();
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
    expect(ownFolders(REPO)).toEqual({ projects: [REPO], home: null });
    resolve("C:\\Users\\Jo Li");
    await loading;
    expect(ownFolders(REPO)).toEqual({
      projects: [REPO],
      home: "C:\\Users\\Jo Li",
    });
    expect(
      withoutLocalFileLinks(
        "C:/ProjectRepos/app/a.ts C:/Users/Jo Li",
        ownFolders(REPO),
      ),
    ).toBe("a.ts ~");
  });

  it("returns only the given folders when reading the home folder fails", async () => {
    vi.mocked(homeDir).mockRejectedValue(new Error("no home"));
    const { loadHomeFolder, ownFolders } = await started();
    await expect(loadHomeFolder()).resolves.toBeUndefined();
    expect(ownFolders(REPO)).toEqual({ projects: [REPO], home: null });
  });

  it("asks for no home folder outside Tauri", async () => {
    vi.stubGlobal("isTauri", undefined);
    const { loadHomeFolder, ownFolders } = await started();
    await loadHomeFolder();
    expect(homeDir).not.toHaveBeenCalled();
    expect(ownFolders(REPO)).toEqual({ projects: [REPO], home: null });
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
