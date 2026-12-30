// `takeLaunchRequest`'s shape guard, over a mocked `invoke`: a payload that isn't
// one of the known shapes beside its moment reads as nothing pending.
import { beforeEach, expect, it, vi } from "vitest";
import { takeLaunchRequest } from "@/lib/git/api";

const h = vi.hoisted(() => ({ invoke: vi.fn<(cmd: string) => unknown>() }));

vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: async (cmd: string) => h.invoke(cmd),
}));

beforeEach(() => {
  h.invoke.mockReset();
});

it.each([
  [
    "terminal's open",
    { kind: "open", path: "C:\\my repos\\café\\", origin: "terminal" },
  ],
  [
    "folder menu's open",
    { kind: "open", path: "C:\\my repos\\café\\", origin: "folderMenu" },
  ],
  [
    "clone",
    {
      kind: "clone",
      source: " git@github.com:owner/name.git ",
      parentDir: "/home/me/code/",
    },
  ],
  ["invalid", { kind: "invalid", message: "Unknown option --x." }],
])("passes a valid %s request through as received", async (_kind, raw) => {
  const pending = { askedAt: 1_700_000_000_123, request: raw };
  h.invoke.mockReturnValue(pending);
  await expect(takeLaunchRequest()).resolves.toEqual(pending);
  expect(h.invoke.mock.calls).toEqual([["take_launch_request"]]);
});

it.each<[string, unknown]>([
  ["null", null],
  ["undefined", undefined],
  ["a bare string", "open"],
  ["no kind", { path: "/repo" }],
  ["an unknown kind", { kind: "review", path: "/repo" }],
  ["open without its path", { kind: "open", origin: "terminal" }],
  [
    "open with a non-string path",
    { kind: "open", path: 7, origin: "folderMenu" },
  ],
  ["open without its origin", { kind: "open", path: "/repo" }],
  [
    "open with an unknown origin",
    { kind: "open", path: "/repo", origin: "finder" },
  ],
  [
    "open with the origin in the analytics' spelling",
    { kind: "open", path: "/repo", origin: "folder_menu" },
  ],
  [
    "open with a non-string origin",
    { kind: "open", path: "/repo", origin: ["terminal"] },
  ],
  ["clone without its source", { kind: "clone", parentDir: "/code" }],
  ["clone without its folder", { kind: "clone", source: "owner/name" }],
  [
    "clone in the Rust field's spelling",
    { kind: "clone", source: "owner/name", parent_dir: "/code" },
  ],
  [
    "clone with a non-string source",
    { kind: "clone", source: null, parentDir: "/code" },
  ],
  [
    "clone with a non-string folder",
    { kind: "clone", source: "owner/name", parentDir: {} },
  ],
  ["invalid without its message", { kind: "invalid" }],
  ["invalid with a non-string message", { kind: "invalid", message: ["x"] }],
])("reads %s as nothing pending", async (_name, raw) => {
  h.invoke.mockReturnValue({ askedAt: 1, request: raw });
  await expect(takeLaunchRequest()).resolves.toBeNull();
});

const OPEN = { kind: "open", path: "/repo", origin: "terminal" };
it.each<[string, unknown]>([
  ["null", null],
  ["undefined", undefined],
  ["a bare string", "open"],
  ["a request without its moment around it", OPEN],
  ["a missing moment", { request: OPEN }],
  ["a moment as text", { askedAt: "1", request: OPEN }],
  ["a moment that is no number", { askedAt: Number.NaN, request: OPEN }],
  ["an endless moment", { askedAt: Number.POSITIVE_INFINITY, request: OPEN }],
  ["a negative moment", { askedAt: -1, request: OPEN }],
  ["the moment in the Rust field's spelling", { asked_at: 1, request: OPEN }],
])("reads an answer with %s as nothing pending", async (_name, raw) => {
  h.invoke.mockReturnValue(raw);
  await expect(takeLaunchRequest()).resolves.toBeNull();
});

it("takes the epoch itself as a moment", async () => {
  h.invoke.mockReturnValue({ askedAt: 0, request: OPEN });
  await expect(takeLaunchRequest()).resolves.toEqual({
    askedAt: 0,
    request: OPEN,
  });
});

const LINK = {
  kind: "link",
  host: "github.com",
  owner: "acme",
  name: "widgets",
  url: "https://github.com/acme/widgets",
  pr: null,
  branch: null,
  filepath: null,
};
it.each([
  ["a repository alone", LINK],
  ["a pull request", { ...LINK, pr: 12 }],
  [
    "a branch and a file",
    { ...LINK, branch: "feat/café", filepath: "docs/my notes.md" },
  ],
  ["links turned off", { kind: "linkRefused", reason: "off" }],
  ["an unsupported link", { kind: "linkRefused", reason: "unsupported" }],
])("passes a link through as received: %s", async (_name, raw) => {
  const pending = { askedAt: 5, request: raw };
  h.invoke.mockReturnValue(pending);
  await expect(takeLaunchRequest()).resolves.toEqual(pending);
});

it.each<[string, Record<string, unknown>]>([
  ["host: 7", { host: 7 }],
  ["an empty host", { host: "" }],
  ["owner: null", { owner: null }],
  ["an empty owner", { owner: "" }],
  ["name: {}", { name: {} }],
  ["an empty name", { name: "" }],
  ["url: undefined", { url: undefined }],
  ["an empty url", { url: "" }],
  ['pr: "12"', { pr: "12" }],
  ["pr: 0", { pr: 0 }],
  ["pr: -1", { pr: -1 }],
  ["pr: 1.5", { pr: 1.5 }],
  ["a pr past the safe integers", { pr: 2 ** 53 }],
  ["pr: undefined", { pr: undefined }],
  ["branch: 7", { branch: 7 }],
  ["an empty branch", { branch: "" }],
  ["branch: undefined", { branch: undefined }],
  ["filepath: []", { filepath: [] }],
  ["an empty filepath", { filepath: "" }],
  ["filepath: undefined", { filepath: undefined }],
])("reads a link with %s as nothing pending", async (_name, over) => {
  h.invoke.mockReturnValue({ askedAt: 1, request: { ...LINK, ...over } });
  await expect(takeLaunchRequest()).resolves.toBeNull();
});

it.each([
  ["an unknown reason", "signedOut"],
  ["no reason", undefined],
  ["a non-string reason", 1],
])("reads a refused link with %s as nothing pending", async (_name, reason) => {
  h.invoke.mockReturnValue({
    askedAt: 1,
    request: { kind: "linkRefused", reason },
  });
  await expect(takeLaunchRequest()).resolves.toBeNull();
});
