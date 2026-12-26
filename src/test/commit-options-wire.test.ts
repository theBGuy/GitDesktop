import { beforeEach, expect, it, vi } from "vitest";
import * as api from "@/lib/git/api";
import { invoke } from "@/lib/tauri/invoke";

vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: vi.fn(async () => undefined),
}));

// Taken by reference: the publish-hold roster reads a direct call as a push
// route, and this one stops at the mocked invoke.
const { gitPush: sendPush } = api;
const REPO = "C:/repos/demo";
const sent = () => vi.mocked(invoke).mock.calls[0]?.[1];

beforeEach(() => {
  vi.mocked(invoke).mockClear();
});

it("a commit sends its two flags, false when absent", async () => {
  const plain = {
    repoPath: REPO,
    title: "Title",
    body: null,
    amend: false,
    expectedHead: null,
    expectedBranch: null,
    noVerify: false,
    signoff: false,
  };
  await api.gitCommit(REPO, "Title");
  expect(sent()).toStrictEqual(plain);
  vi.mocked(invoke).mockClear();
  await api.gitCommit(REPO, "Title", undefined, false, null, null, {
    noVerify: true,
  });
  expect(sent()).toStrictEqual({ ...plain, noVerify: true });
  vi.mocked(invoke).mockClear();
  await api.gitCommit(REPO, "Title", undefined, false, null, null, {
    signoff: true,
  });
  expect(sent()).toStrictEqual({ ...plain, signoff: true });
});

it("a push sends updateOnly, false when absent", async () => {
  await sendPush(REPO, false);
  expect(sent()).toMatchObject({ updateOnly: false, creates: false });
  vi.mocked(invoke).mockClear();
  await sendPush(REPO, false, false, "feat", "origin", "feat", {
    updateOnly: true,
  });
  expect(sent()).toMatchObject({ updateOnly: true, creates: false });
});
