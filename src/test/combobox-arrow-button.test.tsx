// The arrow button beside a search field: no Tab stop, a name, and a letter
// typed on it picks nothing. Base UI's typeahead would pick with the list closed.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  Combobox,
  ComboboxContent,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/components/ui/combobox";
import { JiraIssueView } from "@/features/issues/JiraIssueView";
import { AiProviderSection } from "@/features/settings/AiProviderSection";
import {
  type SettingsDraft,
  settingsFormOpts,
} from "@/features/settings/settings-form";
import { useAppForm } from "@/lib/form";
import {
  jiraIssueAssign,
  jiraIssueTransitions,
  jiraIssueView,
  jiraPermissions,
  jiraUserSearch,
} from "@/lib/jira/api";
import { getJiraLink } from "@/lib/jira/store";
import type { JiraIssueDetails, JiraPermissions } from "@/lib/jira/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/jira/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/store")>()),
  getJiraLink: vi.fn(),
}));
vi.mock("@/lib/jira/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/api")>()),
  jiraIssueView: vi.fn(),
  jiraPermissions: vi.fn(),
  jiraUserSearch: vi.fn(),
  jiraIssueTransitions: vi.fn(),
  jiraIssueAssign: vi.fn(),
}));

vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/agent")>()),
  detectAgentCli: vi.fn(async () => ({
    found: true,
    path: null,
    version: null,
    authed: "unknown",
  })),
}));
vi.mock("@/lib/ai/models", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/models")>()),
  useAvailableModels: () => ({
    data: { models: ["model-a", " model-b"] },
    isFetching: false,
  }),
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useSecretPreview: () => ({ data: null }),
}));

const FRUIT = ["apple", "Banana", "cherry", "7up"];

function mountField({ disabled = false } = {}) {
  const onValueChange = vi.fn();
  const onInputValueChange = vi.fn();
  const onOpenChange = vi.fn();
  const ui = (items: string[]) => (
    <>
      <button type="button">Before</button>
      <Combobox
        items={items}
        onValueChange={onValueChange}
        onInputValueChange={onInputValueChange}
        onOpenChange={onOpenChange}
        openOnInputClick
      >
        <ComboboxInput aria-label="Fruit" disabled={disabled} />
        <ComboboxContent>
          <ComboboxList>
            {(name: string) => (
              <ComboboxItem key={name} value={name}>
                {name}
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
      <button type="button">After</button>
    </>
  );
  const view = render(ui(FRUIT));
  return {
    user: userEvent.setup(),
    showItems: (items: string[]) => view.rerender(ui(items)),
    onOpenChange,
    expectNothingChanged: () => {
      expect(onValueChange).not.toHaveBeenCalled();
      expect(onInputValueChange).not.toHaveBeenCalled();
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(arrow()).toHaveFocus();
    },
  };
}

const field = () => screen.getByRole("combobox", { name: "Fruit" });
/** Found by its slot: the name has a test of its own. */
function arrow() {
  const el = document.querySelector<HTMLElement>(
    '[data-slot="input-group-button"]',
  );
  if (!el) throw new Error("no arrow button");
  return el;
}
/** Focus by script, then the task in which Base UI records the rows' labels. */
async function focusArrow() {
  act(() => arrow().focus());
  await act(() => new Promise((r) => setTimeout(r, 10)));
  expect(arrow()).toHaveFocus();
}
const expectOpenInField = async () => {
  await screen.findByRole("listbox");
  expect(arrow()).toHaveAttribute("aria-expanded", "true");
  await waitFor(() => expect(field()).toHaveFocus());
};

describe("the arrow button beside a search field", () => {
  it("is no Tab stop in either direction", async () => {
    const { user } = mountField();
    expect(arrow()).toHaveAttribute("tabindex", "-1");
    await user.tab();
    await user.tab();
    expect(field()).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "After" })).toHaveFocus();
    await user.tab({ shift: true });
    expect(field()).toHaveFocus();
  });

  it("has a name and says the list is closed; open, its field says so", async () => {
    const { user } = mountField();
    const named = screen.getByRole("button", { name: "Show options" });
    expect(named).toBe(arrow());
    expect(named).toHaveAttribute("aria-expanded", "false");
    await user.click(named);
    await screen.findByRole("listbox");
    // A mouse press moves focus into the field, and Base UI then hides the button
    // from the accessibility tree while the list is open.
    await waitFor(() => expect(field()).toHaveFocus());
    expect(screen.queryByRole("button", { name: "Show options" })).toBeNull();
    expect(field()).toHaveAttribute("aria-expanded", "true");
  });

  it.each([
    ["a letter", "b"],
    ["a digit", "7"],
    ["Shift and a letter", "{Shift>}B{/Shift}"],
  ])("%s typed on it changes nothing", async (_, keys) => {
    const { user, expectNothingChanged } = mountField();
    await focusArrow();
    await user.keyboard(keys);
    expectNothingChanged();
  });

  it.each([
    ["composing", { isComposing: true }],
    ["keyCode 229", { keyCode: 229 }],
  ])(
    "an input method's letter on it changes nothing (%s)",
    async (_, composing) => {
      const { expectNothingChanged } = mountField();
      await focusArrow();
      fireEvent.keyDown(arrow(), { key: "b", ...composing });
      expectNothingChanged();
    },
  );

  it.each(["b", "7", "{Shift>}B{/Shift}"])(
    "%s changes nothing after a row arrived under its focus",
    async (keys) => {
      const { user, showItems, expectNothingChanged } = mountField();
      await focusArrow();
      showItems(["apricot", ...FRUIT]);
      await user.keyboard(keys);
      expectNothingChanged();
    },
  );

  it.each(["{ArrowDown}", "{ArrowUp}"])(
    "%s on it opens the list and moves to the field",
    async (key) => {
      const { user } = mountField();
      await focusArrow();
      await user.keyboard(key);
      await expectOpenInField();
    },
  );

  it.each([
    ["Enter", "{Enter}"],
    ["Space", " "],
    // The letter must not leave a search for Space to continue.
    ["Space right after a letter", "b "],
  ])("%s on it opens the list", async (_, keys) => {
    const { user, onOpenChange } = mountField();
    await focusArrow();
    await user.keyboard(keys);
    await screen.findByRole("listbox");
    expect(onOpenChange).toHaveBeenCalledTimes(1);
  });

  it("a click opens the list from the field, and a second one closes it", async () => {
    const { user } = mountField();
    await user.click(arrow());
    await expectOpenInField();
    await user.click(arrow());
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(field()).toHaveFocus();
  });

  it("stays disabled with its field", async () => {
    const { user, onOpenChange } = mountField({ disabled: true });
    expect(field()).toBeDisabled();
    expect(arrow()).toBeDisabled();
    await user.click(arrow());
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

describe("the Assignee field of a Jira issue", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
    vi.mocked(getJiraLink).mockResolvedValue({
      siteHost: "acme.atlassian.net",
      projectKey: "PROJ",
      projectName: "Project",
    });
    vi.mocked(jiraPermissions).mockResolvedValue({
      assignIssues: true,
    } as JiraPermissions);
    vi.mocked(jiraUserSearch).mockResolvedValue([]);
    vi.mocked(jiraIssueTransitions).mockResolvedValue([]);
    vi.mocked(jiraIssueAssign).mockResolvedValue({} as never);
    vi.mocked(jiraIssueView).mockResolvedValue({
      key: "PROJ-1",
      summary: "Summary",
      statusName: "In Progress",
      statusCategory: "indeterminate",
      issueTypeName: "Task",
      issueTypeIconUrl: "",
      priorityName: "Medium",
      assignee: { id: "u1", label: "Robin", avatarUrl: "", isBot: false },
      labels: [],
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      url: "https://acme.atlassian.net/browse/PROJ-1",
      storyPoints: null,
      sprintName: null,
      sprintState: null,
      parent: null,
      components: [],
      fixVersions: [],
      reporter: null,
      dueDate: null,
      resolutionName: null,
      descriptionMd: "Words",
      comments: [],
      viewerAccountId: "me",
      timeTracking: null,
      worklogs: [],
      worklogsTotal: 0,
    } as unknown as JiraIssueDetails);
  });

  function mountIssue() {
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <JiraIssueView repoPath="C:/repo" issueKey="PROJ-1" />
      </QueryClientProvider>,
    );
    return screen.findByPlaceholderText("Robin");
  }

  it("assigns a name that starts with a space from its row, never by Space on the arrow", async () => {
    vi.mocked(jiraUserSearch).mockResolvedValue([
      { id: "u2", label: " Robin", avatarUrl: "", isBot: false },
    ]);
    const box = await mountIssue();
    const user = userEvent.setup();
    // An open and a close leave the users read.
    await user.click(arrow());
    await screen.findByRole("option", { name: "Robin" });
    await user.click(arrow());
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    await focusArrow();
    await user.keyboard(" ");
    await screen.findByRole("option", { name: "Robin" });
    expect(jiraIssueAssign).not.toHaveBeenCalled();
    expect(box).toHaveValue("");

    act(() => box.focus());
    await user.keyboard("{ArrowDown}");
    const row = screen.getByRole("option", { name: "Robin" });
    if (!row.hasAttribute("data-highlighted"))
      await user.keyboard("{ArrowDown}");
    expect(row).toHaveAttribute("data-highlighted");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(jiraIssueAssign).toHaveBeenCalledTimes(1));
    expect(vi.mocked(jiraIssueAssign).mock.calls[0]).toEqual([
      "acme.atlassian.net",
      "PROJ-1",
      "u2",
    ]);
  });

  it("keeps its assignee when u, for Unassign, is typed on the arrow", async () => {
    const box = await mountIssue();
    expect(
      within(box.parentElement as HTMLElement).getByRole("button", {
        name: "Show options",
      }),
    ).toBe(arrow());
    const user = userEvent.setup();
    await focusArrow();
    await user.keyboard("u");
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(jiraIssueAssign).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).toBeNull();

    // The field opens the list by keyboard, and the same row there does write.
    act(() => box.focus());
    await user.keyboard("{ArrowDown}");
    await user.click(await screen.findByRole("option", { name: "Unassign" }));
    await waitFor(() =>
      expect(jiraIssueAssign).toHaveBeenCalledWith(
        "acme.atlassian.net",
        "PROJ-1",
        null,
      ),
    );
  });
});

describe("the Model field in Settings > AI", () => {
  const DRAFT: SettingsDraft = {
    ...settingsFormOpts.defaultValues,
    ai: {
      ...settingsFormOpts.defaultValues.ai,
      provider: "claude-cli",
      model: "",
    },
  };
  function Harness() {
    const form = useAppForm({ ...settingsFormOpts, defaultValues: DRAFT });
    return <AiProviderSection form={form} seeded />;
  }

  it("sets a model id that starts with a space from its row, never by Space on the arrow", async () => {
    vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <Harness />
      </QueryClientProvider>,
    );
    const box = document.getElementById("ai-model") as HTMLInputElement;
    expect(box.parentElement).toContainElement(arrow());
    const user = userEvent.setup();
    await focusArrow();
    await user.keyboard(" ");
    const row = await screen.findByRole("option", { name: "model-b" });
    expect(box).toHaveValue("");
    await user.click(row);
    expect(box).toHaveValue(" model-b");
  });
});
