// The file viewer's one read: what sits at a path at one version, named and decoded, and how an
// open view stays fresh while the file changes, vanishes or turns into a link under it.
import {
  focusManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFileAtSource } from "@/features/diff/content-source";
import { useViewedFile } from "@/features/files/use-viewed-file";
import type { ViewTarget } from "@/features/files/viewed-file";
import { TabPanel } from "@/features/repository/TabPanel";
import {
  type FileBytes,
  forgeFileAtSha,
  gitFileBase64,
  gitPathAtRev,
  type PathAtRev,
} from "@/lib/git/api";
import { fileAtRevOptions, repoKeys } from "@/lib/git/queries";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeFileAtSha: vi.fn(),
  gitFileBase64: vi.fn(),
  gitPathAtRev: vi.fn(),
}));

const REPO = "C:/repo";
const PATH = "src/a.txt";
const NEW = "a".repeat(40);
const OLD = "b".repeat(40);

const at = (
  kind: PathAtRev["kind"],
  target: string | null = null,
): PathAtRev => ({ kind, target });
const FILE = at("file");
const bytesOf = (text: string, over: Partial<FileBytes> = {}): FileBytes => ({
  base64: btoa(text),
  mime: null,
  tooLarge: false,
  size: text.length,
  ...over,
});
/** A refusal, which no read retries. */
const REFUSED = { kind: "invalidArgument", message: "refused" };

const kinds = vi.mocked(gitPathAtRev);
const reads = vi.mocked(gitFileBase64);
const forge = vi.mocked(forgeFileAtSha);

let client: QueryClient;
let tabShown: boolean;
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>
    <TabPanel active={tabShown}>{children}</TabPanel>
  </QueryClientProvider>
);

const targetAt = (over: Partial<ViewTarget> = {}): ViewTarget => ({
  repoPath: REPO,
  path: PATH,
  rev: null,
  source: "local",
  ...over,
});
const view = (over: Partial<ViewTarget> = {}, enabled = true) =>
  renderHook(
    (props: { enabled: boolean }) =>
      useViewedFile(targetAt(over), props.enabled),
    { wrapper, initialProps: { enabled } },
  );
/** The view once its first read has settled. */
async function settled(over: Partial<ViewTarget> = {}) {
  const hook = view(over);
  await waitFor(() => expect(hook.result.current.isFetching).toBe(false));
  return hook;
}

beforeEach(() => {
  client = new QueryClient();
  tabShown = true;
  kinds.mockReset().mockResolvedValue(FILE);
  reads.mockReset().mockResolvedValue(bytesOf("one\n"));
  forge.mockReset().mockResolvedValue(bytesOf("one\n"));
});
afterEach(() => {
  cleanup();
  client.clear();
  focusManager.setFocused(undefined);
  vi.useRealTimers();
});

const POINTER = `version https://git-lfs.github.com/spec/v1\noid sha256:${"0".repeat(64)}\nsize 5\n`;

describe("what a view is", () => {
  const shown = { rev: NEW, older: false };
  const text = (value: string, lines: string[]) => ({
    text: value,
    lines,
    lossy: false,
    encoding: "utf-8",
    bom: false,
  });
  it.each([
    [
      "text",
      bytesOf("a\nb\n"),
      { kind: "text", text: text("a\nb\n", ["a", "b"]), size: 4, shown },
    ],
    [
      "text whose size is unknown",
      bytesOf("a\nb", { size: null }),
      { kind: "text", text: text("a\nb", ["a", "b"]), size: 3, shown },
    ],
    [
      "an empty file",
      bytesOf(""),
      { kind: "text", text: text("", []), size: 0, shown },
    ],
    [
      "a Git LFS pointer",
      bytesOf(POINTER),
      {
        kind: "lfsPointer",
        text: text(POINTER, POINTER.trimEnd().split("\n")),
        size: POINTER.length,
        shown,
      },
    ],
    [
      "a Git LFS pointer that was read as an image",
      bytesOf(POINTER, { mime: "image/png" }),
      {
        kind: "lfsPointer",
        text: text(POINTER, POINTER.trimEnd().split("\n")),
        size: POINTER.length,
        shown,
      },
    ],
    [
      "an image",
      bytesOf("pixels", { mime: "image/png" }),
      {
        kind: "image",
        base64: btoa("pixels"),
        mime: "image/png",
        size: 6,
        shown,
      },
    ],
    ["a binary file", bytesOf("a\0b"), { kind: "binary", size: 3, shown }],
    [
      "a file over the cap",
      bytesOf("", { base64: null, tooLarge: true, size: 30_000_000 }),
      { kind: "tooLarge", size: 30_000_000, shown },
    ],
    [
      "an image with too many pixels",
      bytesOf("", {
        base64: null,
        mime: "image/png",
        tooLarge: true,
        size: null,
      }),
      { kind: "tooLarge", size: null, shown },
    ],
    [
      "a file that starts like a picture, with a header that can't be read",
      bytesOf("", { base64: null, tooLarge: true, size: null }),
      { kind: "unreadable", shown },
    ],
  ])("%s", async (_name, bytes, want) => {
    reads.mockResolvedValue(bytes);
    const { result } = await settled({ rev: NEW });
    expect(result.current.data).toEqual(want);
  });

  const SVG = '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n';
  const bin = (...codes: number[]) => String.fromCharCode(...codes);
  const wide = (value: string) => [...value].map((c) => c + bin(0)).join("");
  it.each([
    ["a plain SVG", "a.svg", SVG, "image"],
    ["an SVG with a mark", "a.svg", bin(0xef, 0xbb, 0xbf) + SVG, "image"],
    ["an SVG with a NUL after its root tag", "a.svg", SVG + bin(0), "image"],
    ["a gzipped SVG", "a.svg", bin(0x1f, 0x8b, 8, 0, 0, 0, 0, 0), "binary"],
    ["an icon", "a.ico", bin(0, 0, 1, 0, 1, 0, 16, 16), "binary"],
    ["a UTF-16 SVG", "a.svg", bin(0xff, 0xfe) + wide(SVG), "text"],
    ["an empty file named as an SVG", "a.svg", "", "text"],
    ["HTML named as an SVG", "a.svg", "<html><svg></svg></html>", "text"],
    ["an SVG under another name", "a.txt", SVG, "text"],
    ["a pointer named as an SVG", "a.svg", POINTER, "lfsPointer"],
  ])("%s, whose type the backend leaves open (%s)", async (...row) => {
    const [, path, content, want] = row;
    reads.mockResolvedValue(bytesOf(content));
    const { result } = await settled({ rev: NEW, path });
    expect(result.current.data?.kind).toBe(want);
    if (want === "image")
      expect(result.current.data).toEqual({
        kind: "image",
        base64: btoa(content),
        mime: "image/svg+xml",
        size: content.length,
        shown,
      });
  });

  it.each([
    [at("link", "../b.txt"), { kind: "link", target: "../b.txt", shown }],
    [at("link"), { kind: "link", target: null, shown }],
    [at("behindLink"), { kind: "behindLink", shown }],
    [at("submodule"), { kind: "submodule", shown }],
    [at("folder"), { kind: "folder", shown }],
    [null, { kind: "absent" }],
  ])("%o is named without reading bytes", async (kind, want) => {
    kinds.mockResolvedValue(kind);
    const { result } = await settled({ rev: NEW });
    expect(result.current.data).toEqual(want);
    expect(reads).not.toHaveBeenCalled();
  });

  it("content that didn't come is an error, never an empty file", async () => {
    reads.mockResolvedValue(bytesOf("", { base64: null }));
    const { result } = view({ rev: NEW });
    await waitFor(() => expect(result.current.isError).toBe(true), {
      timeout: 4_000,
    });
    expect(result.current.data).toBeUndefined();
  });
});

describe("which version is shown", () => {
  it("an older version stands in for a missing file, and says so", async () => {
    kinds.mockImplementation(async (_repo, rev) => (rev === OLD ? FILE : null));
    const { result } = await settled({ rev: NEW, olderRev: OLD });
    expect(result.current.data).toMatchObject({
      kind: "text",
      shown: { rev: OLD, older: true },
    });
    expect(reads.mock.calls).toEqual([[REPO, OLD, PATH, true]]);
  });

  it.each([null, undefined])(
    "without an older version (%s) a missing file is absent",
    async (olderRev) => {
      kinds.mockResolvedValue(null);
      const { result } = await settled({ rev: NEW, olderRev });
      expect(result.current.data).toEqual({ kind: "absent" });
      expect(kinds.mock.calls).toEqual([[REPO, NEW, PATH]]);
    },
  );

  it("a file missing at both versions is absent", async () => {
    kinds.mockResolvedValue(null);
    const { result } = await settled({ olderRev: "HEAD" });
    expect(result.current.data).toEqual({ kind: "absent" });
    expect(kinds.mock.calls.map(([, rev]) => rev)).toEqual([null, "HEAD"]);
  });

  it.each([
    ["folder", NEW, OLD],
    ["folder", null, "HEAD"],
    ["behindLink", NEW, OLD],
  ] as const)(
    "a deleted file whose place a %s took, at %s, opens at the older version",
    async (kind, rev, olderRev) => {
      kinds.mockImplementation(async (_repo, asked) =>
        asked === rev ? at(kind) : FILE,
      );
      const { result } = await settled({ rev, olderRev });
      expect(result.current.data).toMatchObject({
        kind: "text",
        shown: { rev: olderRev, older: true },
      });
    },
  );

  it("a file behind a link in the working tree stays that, since git calls it modified", async () => {
    kinds.mockImplementation(async (_repo, asked) =>
      asked === null ? at("behindLink") : FILE,
    );
    const { result } = await settled({ olderRev: "HEAD" });
    expect(result.current.data).toEqual({
      kind: "behindLink",
      shown: { rev: null, older: false },
    });
  });

  it.each([
    ["a folder", at("folder")],
    ["a path behind a link", at("behindLink")],
    ["nothing", null],
  ])("a folder with %s before it stays a folder", async (_name, before) => {
    kinds.mockImplementation(async (_repo, asked) =>
      asked === NEW ? at("folder") : before,
    );
    const { result } = await settled({ rev: NEW, olderRev: OLD });
    expect(result.current.data).toEqual({
      kind: "folder",
      shown: { rev: NEW, older: false },
    });
  });

  it.each(["submodule", "link"] as const)(
    "a file replaced by a %s opens as that",
    async (kind) => {
      kinds.mockImplementation(async (_repo, asked) =>
        asked === NEW ? at(kind) : FILE,
      );
      const { result } = await settled({ rev: NEW, olderRev: OLD });
      expect(result.current.data).toMatchObject({
        kind,
        shown: { rev: NEW, older: false },
      });
    },
  );

  it("only nothing falls back: a link at the version stays a link", async () => {
    kinds.mockResolvedValue(at("link", "b"));
    const { result } = await settled({ olderRev: OLD });
    expect(result.current.data).toMatchObject({
      kind: "link",
      shown: { rev: null, older: false },
    });
  });

  it("a failed read of the older version is an error, not an absent file", async () => {
    kinds.mockImplementation(async (_repo, rev) => {
      if (rev === OLD) throw REFUSED;
      return null;
    });
    const { result } = await settled({ olderRev: OLD });
    expect(result.current.error).toBe(REFUSED);
    expect(result.current.data).toBeUndefined();
  });

  it("every read of bytes checks the size first", async () => {
    kinds.mockImplementation(async (_repo, rev) =>
      rev === null ? null : FILE,
    );
    await settled({ olderRev: "HEAD" });
    await settled();
    kinds.mockResolvedValue(FILE);
    await settled({ rev: "main" });
    expect(reads.mock.calls).toEqual([
      [REPO, "HEAD", PATH, true],
      [REPO, "main", PATH, true],
    ]);
  });
});

describe("a forge read", () => {
  const source = { lens: "upstream" } as const;

  it("reads bytes alone, under no smaller limit, and never asks this clone", async () => {
    forge.mockImplementation(async (_repo, sha) =>
      sha === OLD ? bytesOf("old\n") : null,
    );
    const { result } = await settled({ source, rev: NEW, olderRev: OLD });
    expect(result.current.data).toMatchObject({
      kind: "text",
      text: { text: "old\n" },
      shown: { rev: OLD, older: true },
    });
    expect(forge.mock.calls).toEqual([
      [REPO, NEW, PATH, "upstream", null],
      [REPO, OLD, PATH, "upstream", null],
    ]);
    expect(kinds).not.toHaveBeenCalled();
    expect(reads).not.toHaveBeenCalled();
  });

  it("answers absent when the forge has nothing there", async () => {
    forge.mockResolvedValue(null);
    const { result } = await settled({ source, rev: NEW });
    expect(result.current.data).toEqual({ kind: "absent" });
  });
});

describe("a path that changes while it is read", () => {
  /** The bytes a link would lead to, which must never show. */
  const BEHIND = bytesOf("behind the link\n");

  /** Every view the hook gave, a link's bytes included if they ever showed. */
  async function everShown(over: Partial<ViewTarget> = {}) {
    const seen: string[] = [];
    const hook = renderHook(
      () => {
        const answer = useViewedFile(targetAt(over), true);
        seen.push(JSON.stringify(answer.data ?? null));
        return answer;
      },
      { wrapper },
    );
    await waitFor(() => expect(hook.result.current.isFetching).toBe(false));
    return { result: hook.result, seen: seen.join("\n") };
  }

  it("a file refused as a link by then is shown as the link", async () => {
    kinds.mockResolvedValueOnce(FILE).mockResolvedValue(at("link", "b"));
    reads.mockRejectedValue(REFUSED);
    const { result } = await everShown();
    expect(result.current.data).toMatchObject({ kind: "link", target: "b" });
  });

  it("a file that vanished gives the older text", async () => {
    let gone = false;
    kinds.mockImplementation(async (_repo, rev) =>
      rev === null && gone ? null : FILE,
    );
    reads.mockImplementation(async (_repo, rev) => {
      if (rev !== null) return bytesOf("old\n");
      gone = true;
      return null;
    });
    const { result } = await everShown({ olderRev: "HEAD" });
    expect(result.current.data).toMatchObject({
      text: { text: "old\n" },
      shown: { rev: "HEAD", older: true },
    });
  });

  it.each([
    ["the working tree", null],
    ["a branch name", "main"],
  ])(
    "at %s, bytes read as the file became a link never show",
    async (_name, rev) => {
      kinds
        .mockResolvedValueOnce(FILE)
        .mockResolvedValueOnce(at("link", "b"))
        .mockResolvedValueOnce(at("link", "b"));
      reads.mockResolvedValue(BEHIND);
      const { result, seen } = await everShown({ rev });
      expect(result.current.data).toMatchObject({ kind: "link", target: "b" });
      expect(seen).not.toContain("behind the link");
      expect(kinds).toHaveBeenCalledTimes(3);
    },
  );

  it("a full sha is asked its kind once", async () => {
    await settled({ rev: NEW });
    expect(kinds).toHaveBeenCalledTimes(1);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("a full sha that lists a file with no content is an error", async () => {
    reads.mockResolvedValue(null);
    const { result } = view({ rev: NEW });
    await waitFor(() => expect(result.current.isError).toBe(true), {
      timeout: 4_000,
    });
    expect(result.current.data).toBeUndefined();
  });

  it("a file that keeps changing ends in an error after three rounds", async () => {
    reads.mockResolvedValue(null);
    const { result } = view();
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(result.current.isError).toBe(true), {
      timeout: 4_000,
    });
    expect(result.current.error?.message).toBe(
      "This file keeps changing. Try again.",
    );
  });

  it("a file refused in every round ends in its refusal", async () => {
    reads.mockRejectedValue(REFUSED);
    const { result } = await settled();
    expect(result.current.error).toBe(REFUSED);
    expect(reads).toHaveBeenCalledTimes(3);
  });
});

describe("staying fresh", () => {
  const tick = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  /** A view that has settled, under a clock the test moves. */
  async function openView(over: Partial<ViewTarget> = {}) {
    vi.useFakeTimers();
    const hook = view(over);
    await tick(0);
    await tick(0);
    expect(hook.result.current.isFetching).toBe(false);
    return hook;
  }
  const lookups = () => kinds.mock.calls.length;

  it("a small working-tree file is read again every 5 s, the window unfocused", async () => {
    focusManager.setFocused(false);
    const { result } = await openView();
    const before = lookups();
    reads.mockResolvedValue(bytesOf("two\n"));
    await tick(4_900);
    expect(lookups()).toBe(before);
    await tick(200);
    expect(lookups()).toBeGreaterThan(before);
    expect(result.current.data).toMatchObject({ text: { text: "two\n" } });
  });

  it.each([
    ["a link", at("link", "b")],
    ["a missing file", null],
  ])("%s is read again every 5 s", async (_name, kind) => {
    kinds.mockResolvedValue(kind);
    const { result } = await openView();
    kinds.mockResolvedValue(FILE);
    await tick(5_100);
    expect(result.current.data).toMatchObject({ kind: "text" });
  });

  it("a file is polled below 1,000,000 bytes and not from there on", async () => {
    reads.mockResolvedValue(bytesOf("a", { size: 999_999 }));
    await openView();
    const before = lookups();
    reads.mockResolvedValue(bytesOf("a", { size: 1_000_000 }));
    await tick(5_100);
    const after = lookups();
    expect(after).toBeGreaterThan(before);
    await tick(30_000);
    expect(lookups()).toBe(after);
  });

  it.each([
    ["a full sha", { rev: NEW }],
    ["a branch name", { rev: "main" }],
    ["a forge source", { rev: NEW, source: { lens: "origin" } as const }],
  ])("%s is never polled", async (_name, over) => {
    await openView(over);
    const before = lookups() + forge.mock.calls.length;
    expect(before).toBeGreaterThan(0);
    await tick(30_000);
    expect(lookups() + forge.mock.calls.length).toBe(before);
  });

  it.each(["folder", "submodule", "behindLink"] as const)(
    "a %s is never polled",
    async (kind) => {
      kinds.mockResolvedValue(at(kind));
      await openView();
      await tick(30_000);
      expect(lookups()).toBe(1);
    },
  );

  it("a disabled view reads nothing, and closing one ends its poll", async () => {
    vi.useFakeTimers();
    const hook = view({}, false);
    await tick(30_000);
    expect(lookups()).toBe(0);
    hook.rerender({ enabled: true });
    await tick(5_100);
    const before = lookups();
    expect(before).toBeGreaterThan(2);
    hook.rerender({ enabled: false });
    await tick(30_000);
    expect(lookups()).toBe(before);
  });

  it("a hidden view isn't polled, and a shown one is again", async () => {
    const hook = await openView();
    const before = lookups();
    tabShown = false;
    hook.rerender({ enabled: true });
    await tick(30_000);
    expect(lookups()).toBe(before);
    tabShown = true;
    hook.rerender({ enabled: true });
    await tick(5_100);
    expect(lookups()).toBeGreaterThan(before);
  });

  it("an error with nothing loaded isn't polled", async () => {
    kinds.mockRejectedValue(REFUSED);
    const { result } = await openView();
    expect(result.current.isError).toBe(true);
    await tick(30_000);
    expect(lookups()).toBe(1);
  });

  it("a failed refresh keeps the text, and the next good one clears the error", async () => {
    const { result } = await openView();
    const { data } = result.current;
    kinds.mockRejectedValue(REFUSED);
    await tick(5_100);
    expect(result.current.isError).toBe(true);
    expect(result.current.data).toBe(data);
    kinds.mockResolvedValue(FILE);
    await tick(5_100);
    expect(result.current.isError).toBe(false);
    expect(result.current.data).toBe(data);
  });

  it("an unchanged re-read keeps the same answer, a changed one replaces it", async () => {
    const { result } = await openView();
    const { data, dataUpdatedAt } = result.current;
    await tick(5_100);
    expect(result.current.dataUpdatedAt).toBeGreaterThan(dataUpdatedAt);
    expect(result.current.data).toBe(data);
    // The same length, so only the text tells.
    reads.mockResolvedValue(bytesOf("eno\n"));
    await tick(5_100);
    expect(result.current.data).toMatchObject({ text: { text: "eno\n" } });
  });

  it("a changed mark, target or kind is a changed answer", async () => {
    kinds.mockResolvedValue(at("link", "b"));
    const { result } = await openView();
    kinds.mockResolvedValue(at("link", "c"));
    await tick(5_100);
    expect(result.current.data).toMatchObject({ kind: "link", target: "c" });
    kinds.mockResolvedValue(FILE);
    await tick(5_100);
    expect(result.current.data).toMatchObject({ text: { bom: false } });
    const marked = String.fromCharCode(0xef, 0xbb, 0xbf);
    reads.mockResolvedValue(bytesOf(`${marked}one\n`, { size: 4 }));
    await tick(5_100);
    expect(result.current.data).toMatchObject({
      text: { text: "one\n", bom: true },
    });
  });

  it("an unmodified file deleted while open is shown as the older version", async () => {
    const { result } = await openView({ olderRev: "HEAD" });
    expect(result.current.data).toMatchObject({
      text: { text: "one\n" },
      shown: { rev: null, older: false },
    });
    kinds.mockImplementation(async (_repo, rev) =>
      rev === null ? null : FILE,
    );
    await tick(5_100);
    expect(result.current.data).toMatchObject({
      text: { text: "one\n" },
      shown: { rev: "HEAD", older: true },
    });
  });

  it("a picture whose bytes change while open gives a new view", async () => {
    const image = (content: string) => bytesOf(content, { mime: "image/png" });
    reads.mockResolvedValue(image("pixels"));
    const { result } = await openView();
    expect(result.current.data).toMatchObject({ base64: btoa("pixels") });
    // The same length, so only the bytes tell.
    reads.mockResolvedValue(image("slexip"));
    await tick(5_100);
    expect(result.current.data).toMatchObject({
      kind: "image",
      base64: btoa("slexip"),
    });
  });

  it("each older version has an answer of its own", async () => {
    kinds.mockImplementation(async (_repo, rev) =>
      rev === null ? null : FILE,
    );
    reads.mockImplementation(async (_repo, rev) => bytesOf(`at ${rev}\n`));
    for (const olderRev of [OLD, "HEAD"]) {
      const { result } = await openView({ olderRev });
      expect(result.current.data).toMatchObject({
        text: { text: `at ${olderRev}\n` },
        shown: { rev: olderRev, older: true },
      });
    }
    expect(client.getQueryCache().getAll()).toHaveLength(2);
  });

  it.each([
    ["a local view", { rev: NEW }, 60_000],
    [
      "a forge view",
      { rev: NEW, source: { lens: "origin" } as const },
      5 * 60_000,
    ],
  ])(
    "%s leaves memory some time after it is closed",
    async (_name, over, kept) => {
      const { unmount } = await openView(over);
      unmount();
      await tick(kept - 1_000);
      expect(client.getQueryCache().getAll()).toHaveLength(1);
      await tick(2_000);
      expect(client.getQueryCache().getAll()).toHaveLength(0);
    },
  );

  it("a poll never writes the diff panes' own entry", async () => {
    const { queryKey } = fileAtRevOptions(REPO, null, PATH);
    const theirs = bytesOf("theirs\n");
    client.setQueryData(queryKey, theirs);
    const wrote = client.getQueryState(queryKey)?.dataUpdatedAt;
    const { result } = await openView();
    await tick(5_100);
    expect(reads.mock.calls.length).toBeGreaterThan(1);
    expect(result.current.isError).toBe(false);
    expect(result.current.data).toMatchObject({
      kind: "text",
      text: { text: "one\n" },
    });
    expect(client.getQueryData(queryKey)).toBe(theirs);
    expect(client.getQueryState(queryKey)?.dataUpdatedAt).toBe(wrote);
  });

  it.each([
    ["the working tree", null, ["repo", REPO, "file-b64", "worktree"]],
    ["HEAD", "HEAD", ["repo", REPO, "file-b64", "HEAD"]],
    ["a branch name", "main", repoKeys.compareFileText(REPO)],
  ])(
    "what refreshes the bytes at %s refreshes an open view",
    async (_name, rev, queryKey) => {
      const { result } = await settled({ rev });
      reads.mockResolvedValue(bytesOf("two\n"));
      await act(() => client.invalidateQueries({ queryKey }));
      await waitFor(() =>
        expect(result.current.data).toMatchObject({ text: { text: "two\n" } }),
      );
    },
  );

  it.each([
    [NEW, null, false],
    [`${NEW}^`, OLD, false],
    [NEW, "main", true],
    ["main", OLD, true],
    ["HEAD", null, true],
    [null, null, true],
  ])(
    "at %s over %s, whether focus reads it again: %s",
    async (rev, olderRev, stale) => {
      const { result } = await settled({ rev, olderRev });
      expect(result.current.isStale).toBe(stale);
    },
  );
});

it("the diff panes' own read asks no size first", async () => {
  const args = { repo: REPO, source: "local", rev: NEW, path: PATH } as const;
  const initialProps = { ...args, enabled: true };
  const { result } = renderHook(useFileAtSource, { wrapper, initialProps });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  expect(reads.mock.calls).toEqual([[REPO, NEW, PATH, false]]);
});
