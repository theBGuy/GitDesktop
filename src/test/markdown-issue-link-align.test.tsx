import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "@/components/markdown/markdown";
import type { MarkdownRefs } from "@/components/markdown/markdown-refs";
import { forgeIssueView } from "@/lib/git/api";
import { remotesOptions } from "@/lib/git/queries";
import { lensKey } from "@/lib/repo-lens/queries";
import { useUiStore } from "@/lib/stores/ui";

// An issue opened from a body's reference arms the Issues list's tab align.

// The uncached `#N` lookup's one IPC seam.
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeIssueView: vi.fn(),
}));

const REPO = "C:/repos/demo";

beforeEach(() => {
  useUiStore.setState({
    repoPath: REPO,
    selectedPr: null,
    selectedIssue: null,
    pendingPrAlign: false,
    pendingIssueAlign: false,
    repoTab: "pulls",
  });
});

/** Renders a body under `refs` with every lens input answered, then clicks its
 *  one reference. */
async function clickRef(refs: MarkdownRefs, body: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(["repo", REPO, "forge-status"], {
    provider: refs.provider,
    authenticated: true,
  });
  client.setQueryData(remotesOptions(REPO).queryKey, ["origin"]);
  client.setQueryData(lensKey(REPO), "origin");
  const view = render(
    <QueryClientProvider client={client}>
      <Markdown refs={refs}>{body}</Markdown>
    </QueryClientProvider>,
  );
  const anchor = view.container.querySelector<HTMLAnchorElement>("a[data-ref]");
  if (!anchor) throw new Error("no reference rendered");
  await act(async () => {
    fireEvent.click(anchor);
  });
}

function expectAlignedIssue(id: string) {
  const s = useUiStore.getState();
  expect(s.selectedIssue).toEqual({ kind: "remote", id });
  expect(s.repoTab).toBe("issues");
  expect(s.pendingIssueAlign).toBe(true);
}

describe("an issue link in a markdown body", () => {
  it("opens a GitLab #N issue with the list's tab align armed", async () => {
    await clickRef(
      { provider: "gitlab", repoPath: REPO, lens: "origin" },
      "Relates to #42.",
    );
    expectAlignedIssue("42");
  });

  /** Clicks an uncached GitHub `#700` whose lookup settles, as an issue, when
   *  the returned function runs. */
  async function clickDeferred() {
    let resolve!: () => void;
    vi.mocked(forgeIssueView).mockImplementation(
      () =>
        new Promise((done) => {
          resolve = () =>
            done({
              url: "https://github.com/o/r/issues/700",
            } as Awaited<ReturnType<typeof forgeIssueView>>);
        }),
    );
    await clickRef(
      { provider: "github", repoPath: REPO, lens: "origin" },
      "See #700.",
    );
    expect(forgeIssueView).toHaveBeenCalledWith(REPO, 700, "origin");
    return () => act(async () => resolve());
  }

  it("opens a GitHub #N whose lookup resolves to an issue with the align armed", async () => {
    const settle = await clickDeferred();
    await settle();
    expectAlignedIssue("700");
  });

  it("arms nothing when a navigation retired the lookup", async () => {
    const settle = await clickDeferred();
    useUiStore.setState((s) => ({ interactionEpoch: s.interactionEpoch + 1 }));
    await settle();
    const s = useUiStore.getState();
    expect(s.selectedIssue).toBeNull();
    expect(s.pendingIssueAlign).toBe(false);
    expect(s.repoTab).toBe("pulls");
  });
});
