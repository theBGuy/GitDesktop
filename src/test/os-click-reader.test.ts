// What comes back from a clicked Windows notification left the process, so the reader takes
// checked fields only. Every producer's own click must still pass it.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readOsClick, takeOsClicks } from "@/lib/notifications/os-clicks";
import type { NotificationClick } from "@/lib/stores/notifications";
import { installTransport } from "@/lib/transport";

const CLICK = {
  id: "3b241101-e2bb-4255-8caf-4136c566a962",
  kind: "pr-opened",
  repoPath: String.raw`C:\repos\my repo é`,
  repoName: "my repo é",
  repoId: "C:/repos/my repo é/.git",
};
const wire = (x: unknown) => JSON.parse(JSON.stringify(x));
const PR = { type: "pr", kind: "remote", ref: "7", lens: "origin" };

describe("every producer's click passes", () => {
  // One entry per file that calls `emitNotification`, with the number of its calls: a
  // new producer fails here until its target joins the rows below.
  const PRODUCERS: Record<string, number> = {
    "features/actions/useRunNotifications.ts": 1,
    "features/agent/store/news.ts": 1,
    "features/repository/usePrNotifications.ts": 2,
    "lib/automations/runner.ts": 4,
    "lib/notifications/pr-create-failed.ts": 1,
    "lib/stores/reviews.ts": 1,
  };
  it("over the whole list of producers", () => {
    const src = join(process.cwd(), "src");
    const found: Record<string, number> = {};
    for (const file of readdirSync(src, {
      recursive: true,
      encoding: "utf8",
    })) {
      const rel = file.replaceAll("\\", "/");
      if (!/\.tsx?$/.test(rel) || rel.startsWith("test/")) continue;
      const calls = readFileSync(join(src, file), "utf8").match(
        /(?<!function )\bemitNotification\(/g,
      );
      if (calls) found[rel] = calls.length;
    }
    expect(found).toEqual(PRODUCERS);
  });

  const UUID = "9b2f8a54-0d6c-4f0e-9f0b-0f5a4a3e8c11";
  it.each<[string, Partial<NotificationClick>]>([
    [
      "useRunNotifications",
      { kind: "ci-run", target: { type: "run", runId: 48_170_978_875 } },
    ],
    [
      "news, a turn that ended",
      { kind: "agent-done", target: { type: "agent", sessionId: UUID } },
    ],
    [
      "news, a session that asks",
      { kind: "agent-needs-you", target: { type: "agent", sessionId: UUID } },
    ],
    [
      "usePrNotifications",
      {
        kind: "pr-changes-requested",
        target: {
          type: "pr",
          kind: "remote",
          ref: "9999999999",
          lens: "origin",
          reviewId: "PRR_kwDOLm5abc6abcDE",
        },
      },
    ],
    [
      "runner, a commit review",
      {
        kind: "review-ready",
        target: { type: "automation-result", id: UUID },
      },
    ],
    [
      "runner, a remote review",
      {
        kind: "review-posted",
        target: { type: "pr", kind: "remote", ref: "12", lens: "origin" },
      },
    ],
    [
      "runner, a local review",
      {
        kind: "review-posted",
        target: { type: "pr", kind: "local", ref: UUID, lens: "origin" },
      },
    ],
    ["runner, a failed commit review with nothing kept", { target: undefined }],
    [
      "pr-create-failed",
      { kind: "pr-create-failed", target: { type: "repo", tab: "pulls" } },
    ],
    [
      "reviews",
      {
        kind: "review-ready",
        target: {
          type: "pr",
          kind: "remote",
          ref: "12",
          lens: "upstream",
          upstreamProject: "group/sub group/name.js",
        },
      },
    ],
  ])("%s", (_n, own) => {
    const click = { ...CLICK, ...own };
    expect(readOsClick(wire(click))).toEqual(click);
  });

  it.each<[string, Partial<NotificationClick>]>([
    ["no row", { id: undefined }],
    ["no identity", { repoId: undefined }],
    ["forward slashes", { repoPath: "C:/repos/beta" }],
    [
      "a network share",
      {
        repoPath: String.raw`\\nas\repos\beta`,
        repoId: "//nas/repos/beta/.git",
      },
    ],
    ["an empty name", { repoName: "" }],
    ["a repo target with no tab", { target: { type: "repo" } }],
  ])("with %s", (_n, own) => {
    const click = { ...CLICK, target: { type: "agent" }, ...own };
    expect(readOsClick(wire(click))).toEqual(click);
  });
});

const NL = String.fromCharCode(10);
const NUL = String.fromCharCode(0);
const long = (n: number) => "x".repeat(n);

describe("a click with one field wrong is no click", () => {
  it.each<[string, unknown]>([
    ["nothing", null],
    ["text", "click"],
    ["an array", [CLICK]],
    ["no kind", { ...CLICK, kind: undefined }],
    ["an empty kind", { ...CLICK, kind: "" }],
    ["a kind that is a number", { ...CLICK, kind: 1 }],
    ["a kind too long", { ...CLICK, kind: long(65) }],
    ["no path", { ...CLICK, repoPath: undefined }],
    ["an empty path", { ...CLICK, repoPath: "" }],
    ["a path too long", { ...CLICK, repoPath: `C:/${long(4_094)}` }],
    ["a path with a line break", { ...CLICK, repoPath: `C:/a${NL}b` }],
    ["a relative path", { ...CLICK, repoPath: "repos/beta" }],
    ["a drive-relative path", { ...CLICK, repoPath: "C:beta" }],
    ["a root-relative path", { ...CLICK, repoPath: "/repos/beta" }],
    ["no name", { ...CLICK, repoName: undefined }],
    ["a name too long", { ...CLICK, repoName: long(301) }],
    ["a name with a NUL", { ...CLICK, repoName: `a${NUL}` }],
    ["a null id", { ...CLICK, id: null }],
    ["an empty id", { ...CLICK, id: "" }],
    ["an id too long", { ...CLICK, id: long(201) }],
    ["an id with a line break", { ...CLICK, id: `a${NL}` }],
    ["a null identity", { ...CLICK, repoId: null }],
    ["a relative identity", { ...CLICK, repoId: ".git" }],
    ["an identity with a line break", { ...CLICK, repoId: `C:/a${NL}` }],
  ])("%s", (_n, x) => {
    expect(readOsClick(x)).toBeNull();
  });

  it.each<[string, unknown]>([
    ["null", null],
    ["text", "agent"],
    ["no type", {}],
    ["an unknown type", { type: "url", url: "https://example.com" }],
    ["__proto__ as its type", { type: "__proto__" }],
    ["constructor as its type", { type: "constructor" }],
    ["another pr kind", { ...PR, kind: "draft" }],
    ["a numeric ref", { ...PR, ref: 7 }],
    ["no ref", { ...PR, ref: undefined }],
    ["ref zero", { ...PR, ref: "0" }],
    ["a negative ref", { ...PR, ref: "-7" }],
    ["a ref that is no number", { ...PR, ref: "7/files" }],
    ["a ref with a trailing line break", { ...PR, ref: `7${NL}` }],
    ["a ref too long", { ...PR, ref: "12345678901" }],
    ["an empty local ref", { ...PR, kind: "local", ref: "" }],
    ["a local ref too long", { ...PR, kind: "local", ref: long(201) }],
    ["a local ref with a NUL", { ...PR, kind: "local", ref: `a${NUL}` }],
    ["another lens", { ...PR, lens: "fork" }],
    ["a null lens", { ...PR, lens: null }],
    ["a numeric project", { ...PR, upstreamProject: 7 }],
    ["a project too long", { ...PR, upstreamProject: long(301) }],
    ["a project with a line break", { ...PR, upstreamProject: `a${NL}` }],
    ["a null review", { ...PR, reviewId: null }],
    ["a review too long", { ...PR, reviewId: long(301) }],
    ["run zero", { type: "run", runId: 0 }],
    ["a fractional run", { type: "run", runId: 1.5 }],
    ["an unsafe run", { type: "run", runId: 2 ** 53 }],
    ["a run in text", { type: "run", runId: "5" }],
    ["no result id", { type: "automation-result" }],
    ["an empty result id", { type: "automation-result", id: "" }],
    ["a result id too long", { type: "automation-result", id: long(201) }],
    ["another tab", { type: "repo", tab: "settings" }],
    ["__proto__ as its tab", { type: "repo", tab: "__proto__" }],
    ["constructor as its tab", { type: "repo", tab: "constructor" }],
    ["a null tab", { type: "repo", tab: null }],
  ])("a target: %s", (_n, target) => {
    expect(readOsClick({ ...CLICK, target })).toBeNull();
  });

  it("the same click with a good target passes", () => {
    expect(readOsClick({ ...CLICK, target: PR })).not.toBeNull();
  });
});

it("extra keys don't travel on", () => {
  const raw = {
    ...CLICK,
    target: { ...PR, carryHistory: false },
    url: "https://example.com",
  };
  expect(readOsClick(raw)).toEqual({ ...CLICK, target: PR });
});

describe("the clicks a take brings", () => {
  const taking = (answer: unknown) => {
    installTransport({ invoke: async () => answer as never });
    return takeOsClicks();
  };

  it("come with their moments, oldest first, and are read later", async () => {
    await expect(
      taking([
        { clickedAt: 0, click: CLICK },
        { clickedAt: 1_700_000_000_123, click: "unread here" },
      ]),
    ).resolves.toEqual([
      { at: 0, click: CLICK },
      { at: 1_700_000_000_123, click: "unread here" },
    ]);
  });

  it.each<[string, unknown]>([
    ["no moment", { click: CLICK }],
    ["a moment as text", { clickedAt: "5", click: CLICK }],
    ["a moment that is no number", { clickedAt: Number.NaN, click: CLICK }],
    ["a negative moment", { clickedAt: -1, click: CLICK }],
    ["the Rust field's spelling", { clicked_at: 5, click: CLICK }],
    ["the click alone", CLICK],
    ["null", null],
    ["text", "click"],
  ])("skip an item with %s and keep its neighbours", async (_name, item) => {
    await expect(
      taking([{ clickedAt: 1, click: 1 }, item, { clickedAt: 2, click: 2 }]),
    ).resolves.toEqual([
      { at: 1, click: 1 },
      { at: 2, click: 2 },
    ]);
  });

  it.each([null, undefined, "clicks", { clickedAt: 1, click: CLICK }])(
    "are none in an answer that is no list: %j",
    async (answer) => {
      await expect(taking(answer)).resolves.toEqual([]);
    },
  );
});
