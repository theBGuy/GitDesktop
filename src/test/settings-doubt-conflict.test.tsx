// AI conflict resolution on settings that may not be the user's: neither one file nor a walk
// reads a version of a file, and the patterns never become an empty list.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConflictResolveView } from "@/features/repository/ConflictResolveView";
import { getSecret, readRepoAiIgnore } from "@/lib/git/api";
import { conflictSides } from "@/lib/git/conflict";
import { SIDES_READ_CHUNK } from "@/lib/git/conflict-prefilter";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { settingsKeys } from "@/lib/settings/queries";
import { useConflictResolve } from "@/lib/stores/conflict-resolve";
import { useUiStore } from "@/lib/stores/ui";
import { DOUBTS, sentence, settingsIn } from "./fixtures/settings-doubt";

vi.mock("@/lib/settings/api", async (original) => ({
  ...(await original<object>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<object>()),
  getSecret: vi.fn(async () => "sk-test"),
  readRepoAiIgnore: vi.fn(),
  readRepoInstructions: vi.fn(async () => null),
}));
vi.mock("@/lib/git/conflict", async (original) => ({
  ...(await original<object>()),
  conflictSides: vi.fn(),
}));
const stream = vi.hoisted(() => ({
  run: vi.fn(async () => null),
  cancel: vi.fn(),
  reset: vi.fn(),
}));
vi.mock("@/lib/ai/stream", () => ({
  useAiTextStream: () => ({
    ...stream,
    generating: false,
    text: "",
    status: "",
  }),
}));
vi.mock("sonner", () => ({
  toast: { info: vi.fn(), error: vi.fn(), success: vi.fn(), dismiss: vi.fn() },
}));

const REPO = "C:/repos/shop";
const MARKERS = "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> topic\n";
const walk = () => useConflictResolve.getState();
const files = (n: number) => Array.from({ length: n }, (_, i) => `f${i}.ts`);
const errors = () => vi.mocked(toast.error).mock.calls.map(([text]) => text);
const excludes = () =>
  vi.mocked(conflictSides).mock.calls.map(([, , exclude]) => exclude);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(readRepoAiIgnore).mockResolvedValue(["*.pem"]);
  vi.mocked(conflictSides).mockResolvedValue({
    working: MARKERS,
    base: "b\n",
    ours: "ours\n",
    theirs: "theirs\n",
    aiIgnored: { ignored: false, unreadable: false },
    workingExists: true,
    workingUndecodable: false,
    undecodable: false,
    workingHash: "h1",
    workingMatchesSurvivor: null,
  });
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ repoPath: REPO });
  useConflictResolve.setState(useConflictResolve.getInitialState(), true);
});

function resolveOne(settings: AppSettings) {
  vi.mocked(loadSettings).mockResolvedValue(settings);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
  });
  client.setQueryData(settingsKeys.settings, settings);
  client.setQueryData(settingsKeys.secret(settings.reviewAi.provider), {
    length: 7,
    masked: "sk-…",
  });
  render(
    <QueryClientProvider client={client}>
      <ConflictResolveView repoPath={REPO} path="a.ts" />
    </QueryClientProvider>,
  );
}

describe("one file", () => {
  it.each(DOUBTS)("is refused with %s settings", async (doubt) => {
    resolveOne(settingsIn(doubt));
    expect(
      await screen.findByRole("button", { name: /Try again/ }),
    ).toBeVisible();
    expect(errors()).toEqual([sentence(doubt)]);
    expect(conflictSides).not.toHaveBeenCalled();
    expect(readRepoAiIgnore).not.toHaveBeenCalled();
    expect(stream.run).not.toHaveBeenCalled();
    expect(getSecret).not.toHaveBeenCalled();
  });

  it("goes to the model with the user's settings", async () => {
    resolveOne(settingsIn(null, { aiIgnorePatterns: "*.env" }));
    await waitFor(() => expect(stream.run).toHaveBeenCalledOnce());
    expect(excludes()).toEqual([["*.pem", "*.env"]]);
  });
});

describe("Resolve all", () => {
  it.each(
    DOUBTS.flatMap((doubt) =>
      [2, SIDES_READ_CHUNK + 1].map((n) => [doubt, n] as const),
    ),
  )("is refused once with %s settings: %i files", async (doubt, n) => {
    vi.mocked(loadSettings).mockResolvedValue(settingsIn(doubt));
    walk().startAll(files(n), REPO);
    expect(walk().prefiltering).toBe(REPO);
    await vi.waitFor(() => expect(walk().prefiltering).toBeNull());
    expect(errors()).toEqual([sentence(doubt)]);
    expect(walk()).toMatchObject({ activePath: null, queue: [] });
    expect(conflictSides).not.toHaveBeenCalled();
  });

  it.each(DOUBTS)("leaves the file on screen: %s", async (doubt) => {
    vi.mocked(loadSettings).mockResolvedValue(settingsIn(doubt));
    walk().startOne("f1.ts", REPO);
    walk().startAll(files(3), REPO, { seeded: true });
    await vi.waitFor(() => expect(walk().prefiltering).toBeNull());
    expect(errors()).toHaveLength(1);
    expect(walk()).toMatchObject({
      activePath: "f1.ts",
      scopePath: REPO,
      queue: [],
    });
  });

  it("says nothing once it was superseded", async () => {
    let answer!: (settings: AppSettings) => void;
    vi.mocked(loadSettings).mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    walk().startAll(files(2), REPO);
    walk().stop();
    answer(settingsIn("unchecked"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(errors()).toEqual([]);
  });

  it("asks nothing of the settings for one file", async () => {
    vi.mocked(loadSettings).mockResolvedValue(settingsIn("unchecked"));
    walk().startAll(files(1), REPO);
    await vi.waitFor(() => expect(walk().activePath).toBe("f0.ts"));
    expect(loadSettings).not.toHaveBeenCalled();
  });

  it("walks on as before when the settings read fails for another reason", async () => {
    vi.mocked(loadSettings).mockRejectedValue(new Error("no store"));
    walk().startAll(files(2), REPO);
    await vi.waitFor(() => expect(walk().activePath).toBe("f0.ts"));
    expect(excludes()).toEqual([[], []]);
    expect(errors()).toEqual([]);
  });

  it("uses the user's patterns, with or without the repository's", async () => {
    vi.mocked(loadSettings).mockResolvedValue(
      settingsIn(null, { aiIgnorePatterns: "*.env" }),
    );
    vi.mocked(readRepoAiIgnore).mockRejectedValue(new Error("no read"));
    walk().startAll(files(2), REPO);
    await vi.waitFor(() => expect(walk().activePath).toBe("f0.ts"));
    expect(excludes()).toEqual([["*.env"], ["*.env"]]);
  });
});
