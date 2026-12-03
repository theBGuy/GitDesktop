import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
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
import { RepositoryFilesDialog } from "@/features/repository/RepositoryFilesDialog";
import {
  gitAiIgnoreVerdicts,
  gitListTracked,
  gitListUntracked,
  readRepoAiIgnore,
} from "@/lib/git/api";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";

import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  readRepoAiIgnore: vi.fn(),
  gitListTracked: vi.fn(),
  gitListUntracked: vi.fn(),
  gitAiIgnoreVerdicts: vi.fn(),
}));

// The list nav scrolls the row it marks; jsdom implements no scrolling.
Element.prototype.scrollIntoView ??= () => undefined;

const REPO = "C:/repo";

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue({
    ...DEFAULT_SETTINGS,
    aiIgnorePatterns: "",
  });
  vi.mocked(readRepoAiIgnore).mockResolvedValue(["*.log", "*.tmp"]);
  vi.mocked(gitListTracked).mockResolvedValue([
    { path: "a.log", undecodable: false },
    { path: "b.tmp", undecodable: false },
    { path: "c.ts", undecodable: false },
  ]);
  vi.mocked(gitListUntracked).mockResolvedValue([]);
  vi.mocked(gitAiIgnoreVerdicts).mockResolvedValue([
    { path: "a.log", patternIndex: 0, pattern: "*.log", negated: false },
    { path: "b.tmp", patternIndex: 1, pattern: "*.tmp", negated: false },
  ]);
});

afterEach(cleanup);

function renderDialog() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <RepositoryFilesDialog
        repoPath={REPO}
        open
        onOpenChange={() => undefined}
        initialTab="ai"
      />
    </QueryClientProvider>,
  );
}

afterAll(() => {
  if (unmockedCommands.length > 0)
    console.warn(`unmocked commands: ${unmockedCommands.join(", ")}`);
});

describe("Repository files Show all keeps keyboard focus", () => {
  it("hands focus to the filter, where a held Enter toggles nothing", async () => {
    const user = userEvent.setup();
    renderDialog();
    const rule = await screen.findByRole("button", {
      name: /\*\.log/,
      pressed: false,
    });
    await user.click(rule);
    await screen.findByText("1 file hidden by this rule");
    const showAll = screen.getByRole("button", { name: "Show all" });
    showAll.focus();
    await user.keyboard("{Enter}");
    await screen.findByText("2 AI-excluded files");
    expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
    const filter = screen.getByRole("textbox", {
      name: "Filter AI-excluded files",
    });
    expect(document.activeElement).toBe(filter);

    fireEvent.keyDown(filter, { key: "ArrowDown" });
    expect(fireEvent.keyDown(filter, { key: "Enter", repeat: true })).toBe(
      false,
    );
    expect(screen.queryByText("1 selected")).toBeNull();
    fireEvent.keyDown(filter, { key: "Enter" });
    await waitFor(() => expect(screen.getByText("1 selected")).toBeTruthy());
  });
});
