import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { LANDING_RING_CLASS } from "@/features/conversations/ConversationListPanel";
import { TabPanel } from "@/features/repository/TabPanel";
import { FindingsPanel } from "@/features/security-findings/FindingsPanel";
import type {
  BbAnnotationOut,
  BbFindingsOut,
  BbReportOut,
} from "@/lib/bitbucket/security-findings";
import { forgeStatus } from "@/lib/git/api";
import { repoKeys } from "@/lib/git/queries";
import type {
  ForgeImplemented,
  ForgeProvider,
  ForgeStatus,
  SessionHealth,
} from "@/lib/git/types";
import type {
  DependabotAlertOut,
  DependabotAlertsOut,
} from "@/lib/github/security-findings";
import type {
  GlFindingsOut,
  GlSecureCategoryOut,
} from "@/lib/gitlab/security-findings";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { invoke } from "@/lib/tauri/invoke";

import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
}));
vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: vi.fn(),
}));

// The list nav scrolls the row it activates; jsdom implements no scrolling.
Element.prototype.scrollIntoView ??= () => undefined;

const REPO = "C:/repo";

function status(provider: ForgeProvider): ForgeStatus {
  return {
    provider,
    installed: true,
    authenticated: true,
    repo: "owner/repo",
    host: "example.com",
    login: "me",
    capabilities: {
      pullRequests: true,
      draftPrs: true,
      issues: true,
      labels: true,
      milestones: true,
      reactions: true,
      discussions: true,
      stars: true,
      ci: true,
      webhooks: true,
      approvals: true,
      securityFindings: true,
    },
    implemented: {} as ForgeImplemented,
  };
}

function alert(n: number): DependabotAlertOut {
  return {
    number: n,
    state: "open",
    packageName: "left-pad",
    ecosystem: "npm",
    manifestPath: "package.json",
    scope: null,
    severity: "high",
    summary: `Alert ${n}`,
    description: "",
    ghsaId: `GHSA-${n}`,
    cveId: null,
    cvssScore: null,
    vulnerableVersionRange: null,
    firstPatchedVersion: null,
    htmlUrl: `https://github.com/owner/repo/security/dependabot/${n}`,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    relationship: null,
    cvss: [],
    references: [],
    cwes: [],
  };
}

function alertsPage(count: number, truncated: boolean): DependabotAlertsOut {
  return {
    availability: "available",
    detail: null,
    alerts: Array.from({ length: count }, (_, i) => alert(i + 1)),
    truncated,
  };
}

const OFF = { availability: "notEnabled", detail: null, truncated: false };

function glCategory(
  prefix: string,
  count: number,
  truncated: boolean,
): GlSecureCategoryOut {
  return {
    availability: "available",
    detail: null,
    truncated,
    findings: Array.from({ length: count }, (_, i) => ({
      id: `${prefix}-${i + 1}`,
      name: `${prefix} finding ${i + 1}`,
      severity: "High",
      description: "",
      file: "src/a.ts",
      startLine: i + 1,
      endLine: null,
      scannerName: "scanner",
      identifiers: [],
    })),
  };
}

function glPage(count: number, truncated: boolean): GlFindingsOut {
  return {
    pipelineState: "found",
    pipeline: {
      id: 1,
      iid: 1,
      status: "success",
      sha: "abc123",
      ref: "main",
      webUrl: "https://gitlab.com/owner/repo/-/pipelines/1",
      createdAt: "2026-01-01T00:00:00Z",
      finishedAt: null,
    },
    requestedRef: "main",
    usedFallback: false,
    fallbackRef: null,
    defaultRef: "main",
    projectWebUrl: "https://gitlab.com/owner/repo",
    sast: glCategory("sast", count, truncated),
    secretDetection: glCategory("secret", count, truncated),
    codeQuality: {
      availability: "available",
      detail: null,
      truncated,
      findings: Array.from({ length: count }, (_, i) => ({
        fingerprint: `fp-${i + 1}`,
        checkName: `check-${i + 1}`,
        severity: "major",
        description: `Quality ${i + 1}`,
        path: "src/a.ts",
        line: i + 1,
      })),
    },
  };
}

function bbAnnotation(report: string, n: number): BbAnnotationOut {
  return {
    uuid: `${report}-a${n}`,
    externalId: null,
    annotationType: "VULNERABILITY",
    severity: "HIGH",
    summary: `${report} annotation ${n}`,
    details: null,
    path: "src/a.ts",
    line: n,
    link: null,
    result: "FAILED",
    createdOn: "2026-01-01T00:00:00Z",
  };
}

function bbReport(id: string, count: number, truncated: boolean): BbReportOut {
  return {
    uuid: id,
    externalId: null,
    title: `Report ${id}`,
    details: null,
    reportType: "SECURITY",
    reporter: null,
    result: "FAILED",
    link: null,
    createdOn: id === "r1" ? "2026-01-02T00:00:00Z" : "2026-01-01T00:00:00Z",
    data: [],
    annotations: Array.from({ length: count }, (_, i) =>
      bbAnnotation(id, i + 1),
    ),
    annotationsTruncated: truncated,
    annotationsUnreadable: false,
  };
}

function bbPage(count: number, truncated: boolean): BbFindingsOut {
  return {
    availability: "available",
    detail: null,
    requestedRef: "main",
    usedFallback: false,
    fallbackRef: null,
    defaultRef: "main",
    commitSha: "abc123",
    commitWebUrl: null,
    reports: [
      bbReport("r1", count, truncated),
      bbReport("r2", count, truncated),
    ],
    truncated,
  };
}

/** A read whose answer the test supplies later. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Backend answers by command; a page read at the cap limit waits on `cap`. */
function serve(
  pages: Record<string, (limit: number) => unknown>,
  capCommand: string,
) {
  const cap = deferred<unknown>();
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    // Recorded before the args are read, so an argless stray call is caught.
    const page = pages[cmd];
    if (!page) {
      unmockedCommands.push(cmd);
      throw new Error(`unmocked command: ${cmd}`);
    }
    const limit = (args as { limit: number }).limit;
    if (cmd === capCommand && limit === 500) return cap.promise;
    return page(limit);
  });
  return cap;
}

const GH_OFF = {
  gh_code_scanning_alerts: () => ({ ...OFF, alerts: [] }),
  gh_secret_scanning_alerts: () => ({ ...OFF, alerts: [] }),
  gh_repo_advisories: () => ({ ...OFF, advisories: [] }),
};

function githubAt400() {
  vi.mocked(forgeStatus).mockResolvedValue(status("github"));
  return serve(
    { ...GH_OFF, gh_dependabot_alerts: () => alertsPage(4, true) },
    "gh_dependabot_alerts",
  );
}

beforeEach(() => {
  useUiStore.setState({
    listFilters: useUiStore.getInitialState().listFilters,
  });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  useUiStore.setState({
    repoPath: REPO,
    repoTab: "findings",
    selectedFinding: null,
  });
  useUiStore.setState({
    findingsLimits: {
      alerts: 400,
      codeScanning: 100,
      secretScanning: 100,
      advisories: 100,
      gitlab: 400,
      bitbucket: 400,
    },
  });
});

afterEach(() => {
  cleanup();
  vi.mocked(invoke).mockReset();
  vi.mocked(forgeStatus).mockReset();
});

function newClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function renderPanel(client = newClient()) {
  render(
    <QueryClientProvider client={client}>
      <FindingsPanel repoPath={REPO} active />
    </QueryClientProvider>,
  );
}

const loadMore = (name = /Load 100 more/) =>
  screen.findAllByRole("button", { name });

/** The provider arm's list div: the focusable box around the section's load
 *  gate, which is itself the nearest focusable box around the row. */
function listHostOf(el: Element): HTMLElement {
  const gate = el.closest<HTMLElement>('[tabindex="-1"]');
  const host = gate?.parentElement?.closest<HTMLElement>('[tabindex="-1"]');
  if (!host) throw new Error("no list host");
  return host;
}

async function pressBusy(button: HTMLElement) {
  const user = userEvent.setup();
  button.focus();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "true"));
  expect(button).not.toHaveAttribute("disabled");
  expect(document.activeElement).toBe(button);
}

// Recorded as well as thrown: React Query swallows a read's rejection.
afterAll(() => expect(unmockedCommands).toEqual([]));

describe("Security findings Load more keeps keyboard focus", () => {
  it("stays a busy row at the last step below the cap, then lands on the list", async () => {
    const cap = githubAt400();
    renderPanel();
    const [button] = await loadMore();
    const host = listHostOf(button);
    expect(host).toHaveAttribute("data-landing-host");
    await pressBusy(button);
    expect(useUiStore.getState().findingsLimits.alerts).toBe(500);
    expect(screen.queryByText(/Showing the first/)).toBeNull();
    expect(screen.getByRole("button", { name: /Loading/ })).toBe(button);

    await act(async () => cap.resolve(alertsPage(5, true)));
    await screen.findByText("Showing the first 5 dependency alerts.");
    expect(screen.queryByRole("button", { name: /Load|Loading/ })).toBeNull();
    expect(document.activeElement).toBe(host);
    // The landing owns the list's arrow keys, unlike the ScrollArea root above it.
    fireEvent.keyDown(host, { key: "ArrowDown" });
    expect(useUiStore.getState().selectedFinding).toEqual({
      type: "alert",
      number: 1,
    });
  });

  it("keeps the cap sentence while the cap page re-reads under its own placeholder", async () => {
    useUiStore.setState({
      findingsLimits: { ...useUiStore.getState().findingsLimits, alerts: 500 },
    });
    vi.mocked(forgeStatus).mockResolvedValue(status("github"));
    const reread = deferred<unknown>();
    let reads = 0;
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "gh_dependabot_alerts") {
        reads += 1;
        return reads === 1 ? alertsPage(5, true) : reread.promise;
      }
      const page = GH_OFF[cmd as keyof typeof GH_OFF];
      if (!page) {
        unmockedCommands.push(cmd);
        throw new Error(`unmocked command: ${cmd}`);
      }
      return page();
    });
    const client = newClient();
    const view = (shown: boolean) => (
      <QueryClientProvider client={client}>
        <TabPanel active={shown}>
          <FindingsPanel repoPath={REPO} active />
        </TabPanel>
      </QueryClientProvider>
    );
    const { rerender } = render(view(true));
    await screen.findByText("Showing the first 5 dependency alerts.");
    // Hidden past gcTime: the observer unsubscribes and the cap entry goes.
    rerender(view(false));
    act(() =>
      client.removeQueries({
        queryKey: repoKeys.findingsPage(REPO, "alerts", 500),
      }),
    );
    rerender(view(true));
    await waitFor(() => expect(reads).toBe(2));
    // The re-read paints its own last page as placeholder, not a skeleton.
    expect(screen.getByText("Alert 1")).toBeTruthy();
    expect(
      screen.getByText("Showing the first 5 dependency alerts."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Load|Loading/ })).toBeNull();
  });

  it("keeps the focused row when the cap page fails", async () => {
    const cap = githubAt400();
    renderPanel();
    const [button] = await loadMore();
    await pressBusy(button);
    await act(async () => cap.reject(new Error("network down")));
    expect(button.isConnected).toBe(true);
    expect(document.activeElement).toBe(button);
    expect(button).not.toHaveAttribute("disabled");
    await waitFor(() => expect(button).not.toHaveAttribute("aria-disabled"));
    expect(document.activeElement).toBe(button);
  });

  it("lands on the list when the grown page is no longer truncated", async () => {
    const cap = githubAt400();
    renderPanel();
    const [button] = await loadMore();
    const host = listHostOf(button);
    await pressBusy(button);
    await act(async () => cap.resolve(alertsPage(5, false)));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Load|Loading/ })).toBeNull(),
    );
    expect(screen.queryByText(/Showing the first/)).toBeNull();
    expect(document.activeElement).toBe(host);
  });

  it("lands on the list when host and tail mount in one commit", async () => {
    vi.mocked(forgeStatus).mockResolvedValue(status("github"));
    const cap = serve(
      { ...GH_OFF, gh_dependabot_alerts: () => alertsPage(4, true) },
      "gh_dependabot_alerts",
    );
    const client = newClient();
    client.setQueryData(["repo", REPO, "forge-status"], status("github"));
    client.setQueryData(
      repoKeys.findingsPage(REPO, "alerts", 400),
      alertsPage(4, true),
    );
    client.setQueryData(repoKeys.findingsPage(REPO, "codeScanning", 100), {
      ...OFF,
      alerts: [],
    });
    client.setQueryData(repoKeys.findingsPage(REPO, "secretScanning", 100), {
      ...OFF,
      alerts: [],
    });
    client.setQueryData(repoKeys.findingsPage(REPO, "advisories", 100), {
      ...OFF,
      advisories: [],
    });
    renderPanel(client);
    // Present on the first commit: the tail mounted together with its host.
    const button = screen.getByRole("button", { name: /Load 100 more/ });
    const host = listHostOf(button);
    await pressBusy(button);
    await act(async () => cap.resolve(alertsPage(5, true)));
    await screen.findByText("Showing the first 5 dependency alerts.");
    expect(document.activeElement).toBe(host);
  });

  it("lands on the list when the grown page drops the focused row's report", async () => {
    vi.mocked(forgeStatus).mockResolvedValue(status("bitbucket"));
    const cap = serve(
      { forge_bb_commit_findings: () => bbPage(3, true) },
      "forge_bb_commit_findings",
    );
    renderPanel();
    const buttons = await loadMore();
    expect(buttons).toHaveLength(2);
    // Reports sort newest first, so the second row is report r2's.
    const host = listHostOf(buttons[1]);
    await pressBusy(buttons[1]);
    await act(async () =>
      cap.resolve({ ...bbPage(4, true), reports: [bbReport("r1", 4, true)] }),
    );
    await screen.findByText(/^Showing the first 4 /);
    expect(screen.queryByText("Report r2")).toBeNull();
    expect(screen.queryByRole("button", { name: /Load|Loading/ })).toBeNull();
    expect(host.isConnected).toBe(true);
    expect(document.activeElement).toBe(host);
  });

  it("lands on the list when the focused row's GitLab category turns unavailable", async () => {
    vi.mocked(forgeStatus).mockResolvedValue(status("gitlab"));
    const cap = serve(
      { forge_gl_pipeline_findings: () => glPage(3, true) },
      "forge_gl_pipeline_findings",
    );
    renderPanel();
    const buttons = await loadMore();
    expect(buttons).toHaveLength(3);
    // SAST is the first section.
    const host = listHostOf(buttons[0]);
    await pressBusy(buttons[0]);
    await act(async () =>
      cap.resolve({
        ...glPage(4, true),
        sast: {
          availability: "notConfigured",
          detail: null,
          truncated: false,
          findings: [],
        },
      }),
    );
    await waitFor(() =>
      expect(screen.getAllByText(/^Showing the first 4 /)).toHaveLength(2),
    );
    expect(screen.queryByText(/sast finding/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Load|Loading/ })).toBeNull();
    expect(host.isConnected).toBe(true);
    expect(document.activeElement).toBe(host);
  });

  it("forgets a row that held focus at a hide once the tab shows again", async () => {
    vi.mocked(forgeStatus).mockResolvedValue(status("github"));
    let truncated = true;
    serve(
      { ...GH_OFF, gh_dependabot_alerts: () => alertsPage(4, truncated) },
      "gh_dependabot_alerts",
    );
    const client = newClient();
    const view = (shown: boolean) => (
      <QueryClientProvider client={client}>
        <TabPanel active={shown}>
          <FindingsPanel repoPath={REPO} active />
        </TabPanel>
      </QueryClientProvider>
    );
    const { rerender } = render(view(true));
    const [button] = await loadMore();
    act(() => button.focus());
    expect(document.activeElement).toBe(button);
    rerender(view(false));
    // jsdom keeps focus on a hidden element and ignores its blur(), so focus
    // leaves through a visible control outside the panel.
    const away = document.createElement("button");
    document.body.append(away);
    act(() => away.focus());
    act(() => away.blur());
    away.remove();
    expect(document.activeElement).toBe(document.body);
    rerender(view(true));
    expect(button.isConnected).toBe(true);
    truncated = false;
    act(() =>
      client.setQueryData(
        repoKeys.findingsPage(REPO, "alerts", 400),
        alertsPage(4, false),
      ),
    );
    await waitFor(() => expect(button.isConnected).toBe(false));
    expect(document.activeElement).toBe(document.body);
  });

  /** The panel's scroll region, which outlives every arm inside it. */
  function regionOf(el: Element): HTMLElement {
    const region = listHostOf(el).closest<HTMLElement>(
      '[data-slot="scroll-area"]',
    );
    if (!region) throw new Error("no scroll region");
    return region;
  }

  it("lands on the panel's region when the forge signs out under the row", async () => {
    vi.mocked(forgeStatus).mockResolvedValue(status("github"));
    const health: SessionHealth = {
      provider: "github",
      host: "example.com",
      state: "notConnected",
      login: null,
      active: null,
      detail: null,
      method: null,
      expiresAt: null,
      daysLeft: null,
      resetAt: null,
    };
    serve(
      {
        ...GH_OFF,
        gh_dependabot_alerts: () => alertsPage(4, true),
        // The signed-out card's own reads.
        path_is_dir: () => true,
        git_remotes: () => ["origin"],
        forge_session_health: () => health,
      },
      "gh_dependabot_alerts",
    );
    const client = newClient();
    renderPanel(client);
    const [button] = await loadMore();
    const region = regionOf(button);
    // The region is its own frame: it rings on its own focus or an arm host's.
    expect(region).toHaveClass(...LANDING_RING_CLASS.split(" "));
    expect(region).not.toHaveAttribute("data-landing-host");
    act(() => button.focus());
    const signedOut = { ...status("github"), authenticated: false };
    vi.mocked(forgeStatus).mockResolvedValue(signedOut);
    act(() => client.setQueryData(["repo", REPO, "forge-status"], signedOut));
    await waitFor(() => expect(button.isConnected).toBe(false));
    expect(screen.queryByText("Dependency alerts")).toBeNull();
    expect(region.isConnected).toBe(true);
    expect(document.activeElement).toBe(region);
  });

  it("lands on the panel's region when the forge status re-reads to skeletons", async () => {
    githubAt400();
    const client = newClient();
    renderPanel(client);
    const [button] = await loadMore();
    const region = regionOf(button);
    act(() => button.focus());
    vi.mocked(forgeStatus).mockReturnValue(deferred<ForgeStatus>().promise);
    act(() => {
      void client.resetQueries({ queryKey: ["repo", REPO, "forge-status"] });
    });
    await waitFor(() => expect(button.isConnected).toBe(false));
    expect(screen.queryByText("Dependency alerts")).toBeNull();
    expect(document.activeElement).toBe(region);
  });

  describe.each([
    {
      provider: "gitlab" as const,
      command: "forge_gl_pipeline_findings",
      tails: 3,
      page: glPage,
    },
    {
      provider: "bitbucket" as const,
      command: "forge_bb_commit_findings",
      tails: 2,
      page: bbPage,
    },
  ])(
    "$provider tails sharing one read",
    ({ provider, command, tails, page }) => {
      function at400() {
        vi.mocked(forgeStatus).mockResolvedValue(status(provider));
        return serve({ [command]: () => page(3, true) }, command);
      }

      it("lands once on the list from the focused tail", async () => {
        const cap = at400();
        renderPanel();
        const buttons = await loadMore();
        expect(buttons).toHaveLength(tails);
        const host = listHostOf(buttons[1]);
        expect(host).toHaveAttribute("data-landing-host");
        await pressBusy(buttons[1]);
        for (const b of buttons) {
          expect(b).toHaveAttribute("aria-disabled", "true");
        }
        await act(async () => cap.resolve(page(4, true)));
        await waitFor(() =>
          expect(screen.getAllByText(/^Showing the first 4 /)).toHaveLength(
            tails,
          ),
        );
        expect(
          screen.queryByRole("button", { name: /Load|Loading/ }),
        ).toBeNull();
        expect(document.activeElement).toBe(host);
      });

      it("leaves focus on a list row when the tails leave", async () => {
        const cap = at400();
        renderPanel();
        const buttons = await loadMore();
        await pressBusy(buttons[0]);
        const row = document.querySelector<HTMLElement>("[data-row]");
        expect(row).not.toBeNull();
        row?.focus();
        await act(async () => cap.resolve(page(4, true)));
        await waitFor(() =>
          expect(screen.getAllByText(/^Showing the first 4 /)).toHaveLength(
            tails,
          ),
        );
        expect(document.activeElement).toBe(row);
      });

      it("claims nothing when no row held focus as the tails leave", async () => {
        const cap = at400();
        renderPanel();
        const buttons = await loadMore();
        await pressBusy(buttons[0]);
        act(() => buttons[0].blur());
        expect(document.activeElement).toBe(document.body);
        for (const b of buttons) {
          expect(b).toHaveAttribute("aria-disabled", "true");
        }
        await act(async () => cap.resolve(page(4, true)));
        await waitFor(() =>
          expect(screen.getAllByText(/^Showing the first 4 /)).toHaveLength(
            tails,
          ),
        );
        expect(
          screen.queryByRole("button", { name: /Load|Loading/ }),
        ).toBeNull();
        expect(document.activeElement).toBe(document.body);
      });
    },
  );
});
