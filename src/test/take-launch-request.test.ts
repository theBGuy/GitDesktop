// `takeLaunchRequest`'s shape guard, over a mocked `invoke`: a payload that isn't
// one of the three shapes beside its moment reads as nothing pending.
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
  ["open", { kind: "open", path: "C:\\my repos\\café\\" }],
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
  ["open without its path", { kind: "open" }],
  ["open with a non-string path", { kind: "open", path: 7 }],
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

const OPEN = { kind: "open", path: "/repo" };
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
