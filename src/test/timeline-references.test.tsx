import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type TimelineReferences,
  useTimelineReferences,
} from "@/features/conversations/useTimelineReferences";
import {
  PrActivityFeed,
  usePrThreadClaims,
} from "@/features/pulls/PrActivityFeed";
import { TimelineEventRow } from "@/features/pulls/PrTimeline";
import type {
  ForgeProvider,
  ForgeTimelineEvent,
  ForgeUserRef,
  PrDetails,
  RemoteLens,
} from "@/lib/git/types";
import { lensKey } from "@/lib/repo-lens/queries";
import { loadRepoLens } from "@/lib/repo-lens/store";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// The seeded caches answer every lens input; a read of any of them never lands.
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(() => new Promise(() => undefined)),
  gitRemotes: vi.fn(() => new Promise(() => undefined)),
}));
vi.mock("@/lib/repo-lens/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-lens/store")>()),
  loadRepoLens: vi.fn(() => new Promise(() => undefined)),
}));
// The browser arm's seam: the plugin bypasses the test transport.
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => undefined),
}));

const REPO = "C:/repos/app";
const openPr = vi.fn();
const openIssue = vi.fn();
const onOpenRef = vi.fn();

afterAll(() => expect(unmockedCommands).toEqual([]));

beforeEach(() => {
  vi.clearAllMocks();
  useUiStore.setState({
    repoPath: REPO,
    repoName: "Acme app",
    openPr,
    openIssue,
  });
});

const actor = {
  id: "",
  label: "",
  avatarUrl: "",
  isBot: false,
} as ForgeUserRef;
const ORIGIN: TimelineReferences = { onOpenRef, selfRepo: "acme/app" };
const OFF_LENS: TimelineReferences = {
  onOpenRef: undefined,
  selfRepo: undefined,
};

type Mention = Extract<ForgeTimelineEvent, { kind: "crossReferenced" }>;
const mention = (over: Partial<Mention> = {}): Mention => ({
  kind: "crossReferenced",
  sourceKind: "pr",
  sourceNumber: 850,
  sourceTitle: "Clickable rows",
  sourceRepo: "acme/app",
  sourceUrl: "https://github.com/acme/app/pull/850",
  willClose: false,
  actor,
  date: "",
  ...over,
});
const connected = (
  added: boolean,
  over: Partial<Extract<ForgeTimelineEvent, { kind: "connected" }>> = {},
): ForgeTimelineEvent => ({
  kind: "connected",
  sourceKind: "issue",
  sourceNumber: 7,
  sourceTitle: "Broken row",
  sourceRepo: "acme/app",
  sourceUrl: "https://github.com/acme/app/issues/7",
  added,
  actor,
  date: "",
  ...over,
});
const duplicate = (
  over: Partial<
    Extract<ForgeTimelineEvent, { kind: "markedAsDuplicate" }>
  > = {},
): ForgeTimelineEvent => ({
  kind: "markedAsDuplicate",
  canonicalKind: "issue",
  canonicalNumber: 3,
  canonicalRepo: "acme/app",
  canonicalUrl: "https://github.com/acme/app/issues/3",
  actor,
  date: "",
  ...over,
});

const renderRow = (
  event: ForgeTimelineEvent,
  {
    references = ORIGIN,
    ghHost = "github.com",
    provider = "github",
  }: {
    references?: TimelineReferences;
    ghHost?: string | null;
    provider?: ForgeProvider;
  } = {},
) =>
  render(
    <TimelineEventRow
      event={event}
      ghHost={ghHost}
      references={references}
      provider={provider}
    />,
  );

describe("a reference in the viewed repository opens in the app", () => {
  it.each<[string, ForgeTimelineEvent, string, "pr" | "issue", number]>([
    ["a mention", mention(), "#850Clickable rows", "pr", 850],
    [
      "a mention whose repo differs in letter case",
      mention({ sourceRepo: "Acme/App" }),
      "#850Clickable rows",
      "pr",
      850,
    ],
    ["a link", connected(true), "#7Broken row", "issue", 7],
    ["a removed link", connected(false), "#7Broken row", "issue", 7],
    ["a duplicate", duplicate(), "#3", "issue", 3],
  ])("%s", (_, event, text, kind, number) => {
    renderRow(event);
    const chip = screen.getByRole("button");
    expect(chip.textContent).toBe(text);
    expect(chip).not.toHaveAttribute("title");
    expect(chip.querySelector("svg")).toBeNull();
    fireEvent.click(chip);
    expect(onOpenRef.mock.calls).toEqual([[kind, number]]);
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("a GitLab same-project mention, which names no repo and no url", () => {
    renderRow(mention({ sourceRepo: "", sourceUrl: "", sourceTitle: "" }), {
      ghHost: null,
      provider: "gitlab",
    });
    fireEvent.click(screen.getByRole("button", { name: "!850" }));
    expect(onOpenRef.mock.calls).toEqual([["pr", 850]]);
  });
});

describe("a reference the app can't show opens on GitHub", () => {
  const LONG = "A title far longer than any row can hold ".repeat(8).trim();
  it.each<[string, ForgeTimelineEvent, string, string]>([
    [
      "a mention",
      mention({
        sourceRepo: "octo/lib",
        sourceTitle: LONG,
        sourceUrl: "https://github.com/octo/lib/pull/850",
      }),
      `octo/lib#850${LONG}`,
      "https://github.com/octo/lib/pull/850",
    ],
    [
      "a removed link",
      connected(false, {
        sourceRepo: "octo/lib",
        sourceUrl: "https://github.com/octo/lib/issues/7",
      }),
      "octo/lib#7Broken row",
      "https://github.com/octo/lib/issues/7",
    ],
    [
      "a duplicate",
      duplicate({
        canonicalRepo: "octo/lib",
        canonicalUrl: "https://github.com/octo/lib/issues/3",
      }),
      "octo/lib#3",
      "https://github.com/octo/lib/issues/3",
    ],
  ])("%s in another repository", (_, event, text, url) => {
    renderRow(event);
    const chip = screen.getByRole("button");
    expect(chip.textContent).toBe(text);
    expect(chip).toHaveAccessibleDescription("Open on GitHub");
    expect(chip.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    fireEvent.click(chip);
    expect(vi.mocked(openUrl).mock.calls).toEqual([[url]]);
    expect(onOpenRef).not.toHaveBeenCalled();
  });

  it.each([
    [
      "an Enterprise host",
      "ghe.example.com",
      "https://ghe.example.com/o/r/pull/1",
    ],
    [
      "a host with a port",
      "ghe.example.com:8443",
      "https://ghe.example.com:8443/o/r/pull/1",
    ],
    [
      "a port the viewed host doesn't name",
      "ghe.example.com",
      "https://ghe.example.com:8443/o/r/pull/1",
    ],
    [
      "a host in another letter case",
      "GHE.Example.com",
      "https://ghe.example.com/o/r/pull/1",
    ],
  ])("%s", (_, ghHost, sourceUrl) => {
    renderRow(mention({ sourceRepo: "o/r", sourceUrl }), { ghHost });
    fireEvent.click(screen.getByRole("button"));
    expect(vi.mocked(openUrl).mock.calls).toEqual([[sourceUrl]]);
  });
});

describe("a reference with no url to trust stays plain text", () => {
  it.each<[string, string, string | null]>([
    ["an empty url", "", "github.com"],
    ["an http url", "http://github.com/octo/lib/pull/850", "github.com"],
    ["a javascript url", "javascript:alert(1)", "github.com"],
    ["another host", "https://example.com/octo/lib/pull/850", "github.com"],
    [
      "a host that only ends in the right name",
      "https://evilgithub.com/octo/lib/pull/850",
      "github.com",
    ],
    ["another port", "https://github.com:8443/octo/lib/pull/850", "github.com"],
    [
      "a ported host that only ends in the right name",
      "https://evilghe.example.com:8443/octo/lib/pull/850",
      "ghe.example.com",
    ],
    [
      "a port other than the one the viewed host names",
      "https://ghe.example.com:9000/octo/lib/pull/850",
      "ghe.example.com:8443",
    ],
    ["a user name", "https://me@github.com/octo/lib/pull/850", "github.com"],
    ["a password", "https://:pw@github.com/octo/lib/pull/850", "github.com"],
    ["no known host", "https://github.com/octo/lib/pull/850", null],
  ])("%s", (_, sourceUrl, ghHost) => {
    renderRow(mention({ sourceRepo: "octo/lib", sourceUrl }), { ghHost });
    expect(document.body.textContent).toContain("octo/lib#850");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each<[string, ForgeTimelineEvent]>([
    ["mentioned this", mention({ sourceNumber: 0 })],
    ["linked this", connected(true, { sourceNumber: 0 })],
    ["unlinked this", connected(false, { sourceNumber: 0 })],
    ["marked this as a duplicate", duplicate({ canonicalNumber: 0 })],
  ])("a deleted referent reads only %s", (label, event) => {
    renderRow(event, { references: OFF_LENS });
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

const PR = {
  number: 3,
  comments: [],
  reviews: [],
  commits: [],
  commitsUnknown: false,
} as unknown as PrDetails;

/** The feed wired as the pull request view wires it. */
function Feed({ events }: { events: ForgeTimelineEvent[] }) {
  const claims = usePrThreadClaims(PR, []);
  return (
    <PrActivityFeed
      pr={PR}
      timeline={{
        data: events,
        isError: false,
        isPaused: false,
        isFetching: false,
        refetch: vi.fn(),
      }}
      references={useTimelineReferences(REPO)}
      stale={false}
      reactions={undefined}
      claims={claims}
      providerKey="github"
      suggestionApply={{} as never}
      fileDiffLookup={() => undefined}
      disabledReason={undefined}
      revealThreadId={null}
      setRevealThreadId={() => undefined}
      setSection={() => undefined}
      onSelectCommit={() => undefined}
      canWrite
      canThreadReply={false}
      canThreadResolve={false}
      canEditOwnThreadComments={false}
      canEditOwnComments={false}
      canReact={false}
      onThreadReply={async () => undefined}
      onThreadResolve={async () => undefined}
      onHideComment={() => undefined}
      onUnhideComment={() => undefined}
      onToggleReaction={() => undefined}
    />
  );
}

const SIGNED_IN = {
  provider: "github",
  host: "github.com",
  repo: "acme/app",
  authenticated: true,
};

/** A signed-in GitHub fork with an upstream remote, so the stored lens decides;
 *  null leaves that read to `loadRepoLens`, unanswered by default. */
function renderFeed(
  stored: RemoteLens | null,
  events: ForgeTimelineEvent[],
  forge: object = SIGNED_IN,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(["repo", REPO, "forge-status"], forge);
  client.setQueryData(["repo", REPO, "remotes"], ["origin", "upstream"]);
  if (stored) client.setQueryData(lensKey(REPO), stored);
  render(
    <QueryClientProvider client={client}>
      <Feed events={events} />
    </QueryClientProvider>,
  );
}

describe("a pull request's feed opens its references by lens", () => {
  it("origin: a same-repo pull request goes through openPr", () => {
    renderFeed("origin", [mention()]);
    const chip = screen.getByRole("button");
    expect(chip.textContent).toBe("#850Clickable rows");
    fireEvent.click(chip);
    expect(openPr.mock.calls).toEqual([
      [
        {
          kind: "remote",
          repoPath: REPO,
          repoName: "Acme app",
          ref: "850",
          section: null,
        },
      ],
    ]);
    expect(openIssue).not.toHaveBeenCalled();
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("origin: a same-repo issue goes through openIssue", () => {
    renderFeed("origin", [connected(true)]);
    fireEvent.click(screen.getByRole("button"));
    expect(openIssue.mock.calls).toEqual([
      [{ repoPath: REPO, repoName: "Acme app", number: 7 }],
    ]);
    expect(openPr).not.toHaveBeenCalled();
  });

  it("origin: with no stored name, the folder's name goes along", () => {
    useUiStore.setState({ repoName: null });
    renderFeed("origin", [mention(), connected(true)]);
    for (const chip of screen.getAllByRole("button")) fireEvent.click(chip);
    expect(openPr).toHaveBeenCalledWith(
      expect.objectContaining({ repoName: "app" }),
    );
    expect(openIssue).toHaveBeenCalledWith(
      expect.objectContaining({ repoName: "app" }),
    );
  });

  it("stored lens not answered yet: a same-repo reference opens on GitHub", () => {
    renderFeed(null, [mention()]);
    const chip = screen.getByRole("button");
    expect(chip.textContent).toBe("acme/app#850Clickable rows");
    fireEvent.click(chip);
    expect(vi.mocked(openUrl).mock.calls).toEqual([
      ["https://github.com/acme/app/pull/850"],
    ]);
    expect(openPr).not.toHaveBeenCalled();
    expect(openIssue).not.toHaveBeenCalled();
  });

  it("stored lens failed to read: a same-repo reference opens in the app", async () => {
    vi.mocked(loadRepoLens).mockRejectedValueOnce(new Error("no identity"));
    renderFeed(null, [mention()]);
    await waitFor(() =>
      expect(screen.getByRole("button").textContent).toBe("#850Clickable rows"),
    );
    fireEvent.click(screen.getByRole("button"));
    expect(openPr).toHaveBeenCalledTimes(1);
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("a forge status that names no host leaves plain text", () => {
    renderFeed("origin", [mention()], {
      provider: null,
      host: null,
      repo: null,
      authenticated: true,
    });
    expect(document.body.textContent).toContain("acme/app#850Clickable rows");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("origin: another repository's reference opens on GitHub", () => {
    const sourceUrl = "https://github.com/octo/lib/pull/850";
    renderFeed("origin", [mention({ sourceRepo: "octo/lib", sourceUrl })]);
    fireEvent.click(screen.getByRole("button"));
    expect(vi.mocked(openUrl).mock.calls).toEqual([[sourceUrl]]);
    expect(openPr).not.toHaveBeenCalled();
    expect(openIssue).not.toHaveBeenCalled();
  });

  it.each([
    ["the origin repository", "acme/app"],
    ["the upstream repository", "parent/app"],
  ])("upstream: a reference in %s opens on GitHub", (_, sourceRepo) => {
    const sourceUrl = `https://github.com/${sourceRepo}/pull/850`;
    renderFeed("upstream", [mention({ sourceRepo, sourceUrl })]);
    const chip = screen.getByRole("button");
    expect(chip.textContent).toBe(`${sourceRepo}#850Clickable rows`);
    fireEvent.click(chip);
    expect(vi.mocked(openUrl).mock.calls).toEqual([[sourceUrl]]);
    expect(openPr).not.toHaveBeenCalled();
    expect(openIssue).not.toHaveBeenCalled();
  });
});
