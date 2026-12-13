import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  resetFindStoreForTests,
  setPainterForTests,
} from "@/features/find/find-store";
import { highlightsSupported } from "@/features/find/highlight-registry";
import { TagDetailView } from "@/features/tags/TagDetailView";
import { forgeReleaseList, forgeReleaseView, forgeStatus } from "@/lib/git/api";
import type { ForgeStatus, ReleaseDetails } from "@/lib/git/types";
import { dispatchAction, useHotkeysListener } from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

vi.mock("@/features/find/highlight-registry", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/find/highlight-registry")
  >()),
  highlightsSupported: vi.fn(() => true),
}));

// The view's side reads never answer; the release read is driven.
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitListTags: vi.fn(() => new Promise(() => undefined)),
  gitStatus: vi.fn(() => new Promise(() => undefined)),
  gitBranches: vi.fn(() => new Promise(() => undefined)),
  forgeRepoWriteAccess: vi.fn(() => new Promise(() => undefined)),
  forgeStatus: vi.fn(),
  forgeReleaseView: vi.fn(),
  forgeReleaseList: vi.fn(),
}));

const REPO = "C:/repo";
const TAG = "v1.0.0";

const github = {
  provider: "github",
  installed: true,
  authenticated: true,
  repo: "o/r",
  host: "github.com",
  login: "me",
  capabilities: {},
  implemented: { releases: true, releaseEdit: true, releaseCreate: true },
} as unknown as ForgeStatus;

const RELEASE: ReleaseDetails = {
  tagName: TAG,
  name: "First",
  body: "The zebra release notes.",
  author: "me",
  publishedAt: "2026-11-01T00:00:00Z",
  isDraft: false,
  isPrerelease: false,
  targetCommitish: "main",
  url: `https://github.com/o/r/releases/tag/${TAG}`,
  assets: [],
};

function Host() {
  useHotkeysListener();
  return <TagDetailView repoPath={REPO} tag={TAG} />;
}

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Host />
    </QueryClientProvider>,
  );
}

const bar = () => screen.queryByRole("search", { name: "Find in page" });
const openByAction = () =>
  act(() => {
    dispatchAction("find-in-page");
  });

beforeEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(highlightsSupported).mockReturnValue(true);
  vi.mocked(forgeStatus).mockResolvedValue(github);
  vi.mocked(forgeReleaseView).mockResolvedValue(RELEASE);
  vi.mocked(forgeReleaseList).mockResolvedValue([
    {
      tagName: TAG,
      name: RELEASE.name,
      isDraft: false,
      isPrerelease: false,
      isLatest: true,
      publishedAt: RELEASE.publishedAt,
    },
  ]);
  setPainterForTests(() => ({ paint: vi.fn(), clear: vi.fn() }));
});

afterEach(() => {
  resetFindStoreForTests();
  setPainterForTests(null);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("find in a tag's release notes", () => {
  it("opens over the rendered tag while the selection still names it", async () => {
    useUiStore.setState({ repoPath: REPO, selectedTag: { tag: TAG } });
    mount();
    await screen.findByText("The zebra release notes.");
    openByAction();
    expect(bar()).not.toBeNull();
  });

  it("opens nothing while the selection has moved to another tag", async () => {
    useUiStore.setState({ repoPath: REPO, selectedTag: { tag: "v2.0.0" } });
    mount();
    await screen.findByText("The zebra release notes.");
    openByAction();
    expect(bar()).toBeNull();
  });
});
