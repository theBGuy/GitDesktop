import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgePrList,
  forgePrsForBranch,
  forgeStatus,
  gitRemotes,
} from "@/lib/git/api";
import type { ForgeStatus, PrInfo, RemoteLens } from "@/lib/git/types";
import {
  type PrAudit,
  useOpenAuditedPr,
  usePrAuditByBranch,
} from "@/lib/pulls/audit";
import { type LocalPr, listLocalPrs } from "@/lib/pulls/local";
import { lensKey } from "@/lib/repo-lens/queries";
import { saveRepoLens } from "@/lib/repo-lens/store";
import {
  markPrCreated,
  startPrCreate,
  usePrCreateStore,
} from "@/lib/stores/pr-create";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgePrList: vi.fn(),
  forgePrsForBranch: vi.fn(),
  forgeStatus: vi.fn(),
  gitRemotes: vi.fn(),
}));
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  listLocalPrs: vi.fn(),
}));
vi.mock("@/lib/repo-lens/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-lens/store")>()),
  loadRepoLens: vi.fn(async () => "origin"),
  saveRepoLens: vi.fn(async () => undefined),
}));

const REPO = "C:/repos/audit";
const SHA = "abcdef0123456789abcdef0123456789abcdef01";

function pr(number: number, head: string, over: Partial<PrInfo> = {}): PrInfo {
  return {
    number,
    url: `https://example.test/pr/${number}`,
    title: `PR ${number}`,
    baseRefName: "main",
    headRefName: head,
    isDraft: false,
    state: "OPEN",
    author: { login: "me" },
    labels: [],
    createdAt: "2026-11-01T10:00:00Z",
    headSha: SHA,
    ...over,
  };
}

const localPr = (head: string): LocalPr => ({
  id: `local-${head}`,
  title: `Local ${head}`,
  body: "",
  base: "main",
  head,
  status: "open",
  approved: false,
  labels: [],
  comments: [],
  createdAt: "2026-11-01T10:00:00Z",
});

let open: PrInfo[];
let closed: PrInfo[];
let parent: PrInfo[];

beforeEach(() => {
  vi.clearAllMocks();
  open = [];
  closed = [];
  parent = [];
  vi.mocked(forgeStatus).mockResolvedValue({
    provider: "github",
    installed: true,
    authenticated: true,
    repo: "me/r",
    host: "github.com",
    login: "me",
    capabilities: {},
    implemented: { pullRequests: true },
  } as unknown as ForgeStatus);
  vi.mocked(gitRemotes).mockResolvedValue(["origin", "upstream"]);
  vi.mocked(forgePrList).mockImplementation(async (_repo, state) =>
    state === "open" ? open : closed,
  );
  vi.mocked(forgePrsForBranch).mockImplementation(async () => parent);
  vi.mocked(listLocalPrs).mockResolvedValue([]);
  usePrCreateStore.setState({ byRepo: {} });
  useUiStore.setState({ repoPath: REPO, repoName: "audit" });
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

function newClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
}

function renderAudit({
  enabled = true,
  parentOf,
}: {
  enabled?: boolean;
  parentOf?: string | null;
} = {}) {
  const { client, wrapper } = newClient();
  const { result } = renderHook(
    () =>
      usePrAuditByBranch(
        REPO,
        enabled,
        parentOf === undefined ? undefined : { parentOf },
      ),
    { wrapper },
  );
  return { client, audits: () => result.current };
}

/** Every read has answered and is drawn. The lists and the parent lookup start
 *  only from the render that follows the forge status, hence the rounds. */
async function settled(client: QueryClient) {
  for (let round = 0; round < 3; round++) {
    await waitFor(() => {
      expect(client.getQueryData(["repo", REPO, "forge-status"])).toBeDefined();
      expect(client.isFetching()).toBe(0);
    });
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  }
}

function created(
  head: string,
  number: number,
  { draft = false, lens = "origin" as RemoteLens } = {},
) {
  startPrCreate(REPO, head, "main", {
    title: "T",
    draft,
    lens,
    noun: "pull request",
  });
  markPrCreated(REPO, head, { number, url: "" });
}

describe("each audit names its pull request", () => {
  it("a forge row by number, lens and head commit, an empty commit as unknown", async () => {
    open = [pr(12, "feat"), pr(13, "bare", { headSha: "" })];
    closed = [pr(3, "done", { state: "MERGED" })];
    const { client, audits } = renderAudit();
    await settled(client);
    expect(audits().get("feat")).toEqual({
      state: "open",
      label: "#12",
      pull: { kind: "remote", number: 12, lens: "origin", headSha: SHA },
    });
    expect(audits().get("bare")?.pull?.headSha).toBeNull();
    expect(audits().get("done")).toMatchObject({
      state: "merged",
      pull: { number: 3 },
    });
  });

  it("a local record by id, with no head commit", async () => {
    vi.mocked(listLocalPrs).mockResolvedValue([localPr("feat")]);
    const { client, audits } = renderAudit();
    await settled(client);
    expect(audits().get("feat")).toEqual({
      state: "open",
      label: "local",
      pull: { kind: "local", id: "local-feat", headSha: null },
    });
  });
});

describe("a pull request that was just created", () => {
  it("counts before the list has its row, which then takes its place", async () => {
    const { client, audits } = renderAudit();
    await settled(client);
    expect(audits().has("feat")).toBe(false);

    act(() => created("feat", 14, { draft: true }));
    expect(audits().get("feat")).toEqual({
      state: "draft",
      label: "#14",
      pull: { kind: "remote", number: 14, lens: "origin", headSha: null },
    });

    open = [pr(14, "feat", { isDraft: true })];
    await act(() => client.refetchQueries());
    await settled(client);
    expect(audits().get("feat")).toEqual({
      state: "draft",
      label: "#14",
      pull: { kind: "remote", number: 14, lens: "origin", headSha: SHA },
    });
  });

  it("doesn't count while the forge has yet to answer", async () => {
    const { client, audits } = renderAudit();
    await settled(client);
    act(() => {
      startPrCreate(REPO, "feat", "main", {
        title: "T",
        draft: false,
        lens: "origin",
        noun: "pull request",
      });
    });
    expect(audits().has("feat")).toBe(false);
  });

  it("yields to its own row once that row is closed", async () => {
    closed = [pr(14, "feat", { state: "CLOSED" })];
    created("feat", 14);
    const { client, audits } = renderAudit();
    await settled(client);
    expect(audits().get("feat")?.state).toBe("closed");
  });

  it("names the same one of two open requests before and after its row lands", async () => {
    open = [pr(12, "feat")];
    const { client, audits } = renderAudit();
    await settled(client);
    act(() => created("feat", 14));
    expect(audits().get("feat")?.label).toBe("#14");
    open = [pr(14, "feat"), pr(12, "feat")];
    await act(() => client.refetchQueries());
    await settled(client);
    expect(audits().get("feat")?.label).toBe("#14");
  });

  it("keeps the parent's lens, and isn't taken for the fork's own number", async () => {
    open = [pr(14, "other")];
    const { client, audits } = renderAudit({ parentOf: "feat" });
    await settled(client);
    act(() => created("feat", 14, { lens: "upstream" }));
    expect(audits().get("feat")?.pull).toEqual({
      kind: "remote",
      number: 14,
      lens: "upstream",
      headSha: null,
    });
  });

  // No list read for the others would hold its row once the create has settled.
  it.each([null, "other"])(
    "on the parent counts for no branch but the asked one: %j",
    async (parentOf) => {
      const { client, audits } = renderAudit({ parentOf });
      await settled(client);
      act(() => {
        created("feat", 14, { lens: "upstream" });
        created("own", 15);
      });
      expect(audits().has("feat")).toBe(false);
      expect(audits().get("own")?.label).toBe("#15");
    },
  );

  it("on the parent stops counting once no upstream remote is left", async () => {
    vi.mocked(gitRemotes).mockResolvedValue(["origin"]);
    created("feat", 14, { lens: "upstream" });
    const { client, audits } = renderAudit({ parentOf: "feat" });
    await settled(client);
    expect(audits().has("feat")).toBe(false);
  });
});

describe("a pull request to the fork's parent", () => {
  it("is found for the asked branch, past a contributor's branch of that name", async () => {
    open = [pr(9, "feat", { crossRepository: true })];
    parent = [pr(77, "feat", { headSha: "" })];
    const { client, audits } = renderAudit({ parentOf: "feat" });
    await settled(client);
    expect(audits().get("feat")).toEqual({
      state: "open",
      label: "#77",
      pull: { kind: "remote", number: 77, lens: "upstream", headSha: null },
    });
    expect(vi.mocked(forgePrsForBranch).mock.calls).toEqual([
      [REPO, "feat", "upstream"],
    ]);
  });

  it("outranks the branch's merged one on the fork", async () => {
    closed = [pr(5, "feat", { state: "MERGED" })];
    parent = [pr(77, "feat")];
    const { client, audits } = renderAudit({ parentOf: "feat" });
    await settled(client);
    expect(audits().get("feat")?.label).toBe("#77");
  });

  it("no parent lookup without parentOf", async () => {
    parent = [pr(77, "feat")];
    for (const parentOf of [undefined, null, ""]) {
      const { client, audits } = renderAudit({ parentOf });
      await settled(client);
      expect(forgePrsForBranch).not.toHaveBeenCalled();
      expect(audits().size).toBe(0);
    }
  });

  it("no parent lookup while disabled or without an upstream remote", async () => {
    const off = renderAudit({ enabled: false, parentOf: "feat" });
    await settled(off.client);
    vi.mocked(gitRemotes).mockResolvedValue(["origin"]);
    const plain = renderAudit({ parentOf: "feat" });
    await settled(plain.client);
    expect(forgePrList).toHaveBeenCalled();
    expect(forgePrsForBranch).not.toHaveBeenCalled();
  });
});

describe("opening an audited pull request", () => {
  const remote = (lens: RemoteLens): PrAudit => ({
    state: "open",
    label: "#77",
    pull: { kind: "remote", number: 77, lens, headSha: null },
  });

  function renderOpener(cached: RemoteLens) {
    const { client, wrapper } = newClient();
    client.setQueryData(lensKey(REPO), cached);
    const openPr = vi.spyOn(useUiStore.getState(), "openPr");
    useUiStore.setState({ openPr, repoTab: "agent", selectedPr: null });
    const { result } = renderHook(() => useOpenAuditedPr(REPO), { wrapper });
    return {
      openPr,
      press: (audit: PrAudit) => act(() => result.current(audit)),
      lens: () => client.getQueryData(lensKey(REPO)),
    };
  }

  it("a parent pull request opens under the upstream lens", () => {
    const { openPr, press, lens } = renderOpener("origin");
    press(remote("upstream"));
    expect(openPr).toHaveBeenCalledTimes(1);
    expect(useUiStore.getState()).toMatchObject({
      repoTab: "pulls",
      selectedPr: { kind: "remote", id: "77" },
    });
    expect(lens()).toBe("upstream");
    expect(saveRepoLens).not.toHaveBeenCalled();
  });

  it("the fork's own opens under the origin lens", () => {
    const { openPr, press, lens } = renderOpener("upstream");
    press(remote("origin"));
    expect(openPr).toHaveBeenCalledTimes(1);
    expect(useUiStore.getState().selectedPr).toEqual({
      kind: "remote",
      id: "77",
    });
    expect(lens()).toBe("origin");
    expect(saveRepoLens).not.toHaveBeenCalled();
  });

  it("a local one opens and leaves the lens alone", () => {
    const { press, lens } = renderOpener("upstream");
    press({
      state: "open",
      label: "local",
      pull: { kind: "local", id: "local-feat", headSha: null },
    });
    expect(useUiStore.getState()).toMatchObject({
      repoTab: "pulls",
      selectedPr: { kind: "local", id: "local-feat" },
    });
    expect(lens()).toBe("upstream");
  });

  it("an audit that names none opens nothing", () => {
    const { openPr, press } = renderOpener("origin");
    press({ state: "open", label: "#77" });
    expect(openPr).not.toHaveBeenCalled();
    expect(useUiStore.getState().repoTab).toBe("agent");
  });
});
