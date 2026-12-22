import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChangesEmptyState } from "@/features/repository/ChangesEmptyState";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

let client: QueryClient;

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => client.clear());

function renderState(isUnborn: boolean) {
  const { container } = render(
    <QueryClientProvider client={client}>
      <ChangesEmptyState
        repoPath="C:/repo"
        isUnborn={isUnborn}
        ghReady={!isUnborn}
        proposeCount={isUnborn ? 0 : 2}
        currentName="feature"
        defaultName="main"
      />
    </QueryClientProvider>,
  );
  return container.firstElementChild as HTMLElement;
}

// jsdom lays nothing out: the widths are stubbed, the truncation is pinned.
describe("ChangesEmptyState's editor button", () => {
  it("truncates a long editor name and titles it only on hover", async () => {
    const name = "An editor with a very long configured display name";
    vi.mocked(loadSettings).mockResolvedValue({
      ...DEFAULT_SETTINGS,
      externalEditor: "C:/editor.exe",
      externalEditorName: name,
    });
    renderState(false);
    const text = await screen.findByText(`Open in ${name}`);
    expect(text.tagName).toBe("SPAN");
    expect(text).toHaveClass("min-w-0", "truncate");
    expect(screen.getByRole("button", { name: `Open in ${name}` })).toHaveClass(
      "max-w-full",
    );
    Object.defineProperty(text, "clientWidth", { value: 100 });
    Object.defineProperty(text, "scrollWidth", { value: 300 });
    expect(text).not.toHaveAttribute("title");
    await userEvent.hover(text);
    expect(text).toHaveAttribute("title", `Open in ${name}`);
  });

  it("drops the hover title when the editor is renamed", async () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      externalEditor: "C:/editor.exe",
      externalEditorName: "First editor",
    };
    vi.mocked(loadSettings).mockResolvedValue(settings);
    renderState(false);
    const first = await screen.findByText("Open in First editor");
    Object.defineProperty(first, "clientWidth", { value: 100 });
    Object.defineProperty(first, "scrollWidth", { value: 300 });
    await userEvent.hover(first);
    expect(first).toHaveAttribute("title", "Open in First editor");
    act(() => {
      client.setQueryData(settingsKeys.settings, {
        ...settings,
        externalEditorName: "Second",
      });
    });
    expect(await screen.findByText("Open in Second")).not.toHaveAttribute(
      "title",
    );
  });
});

// jsdom lays nothing out: these pin the classes that let the state scroll in
// its own space, not the scrolling.
describe("ChangesEmptyState in a short pane", () => {
  it.each([
    {
      name: "a clean repository",
      isUnborn: false,
      title: "No local changes",
      buttons: [
        "Open pull request",
        "View on GitHub",
        "Show in Explorer",
        "Open in terminal",
        "View history",
      ],
    },
    {
      name: "a repository with no commits",
      isUnborn: true,
      title: "Make your first commit",
      buttons: ["Show in Explorer", "Open in terminal"],
    },
  ])(
    "scrolls inside its own space for $name",
    ({ isUnborn, title, buttons }) => {
      const scroller = renderState(isUnborn);
      expect(scroller).toHaveClass("min-h-0", "flex-1", "overflow-y-auto");
      expect(scroller).not.toHaveClass("justify-center");
      const empty = screen.getByText(title).closest("[data-slot=empty]");
      expect(empty).toHaveClass("min-h-full", "py-4");
      expect(empty?.parentElement).toBe(scroller);
      expect(
        within(scroller)
          .getAllByRole("button")
          .map((b) => b.textContent),
      ).toEqual(buttons);
    },
  );
});
