// Jira worklog edit: Escape and Cancel ask before dropping a changed time or
// note, the save holds every close, and focus crosses the Edit/editor swap.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { JiraTimeTrackingSection } from "@/features/issues/JiraIssueView";
import { jiraWorklogUpdate } from "@/lib/jira/api";
import type { JiraLink } from "@/lib/jira/store";
import type { JiraWorklog } from "@/lib/jira/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/jira/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/api")>()),
  jiraWorklogUpdate: vi.fn(),
}));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    dismiss: vi.fn(),
  }),
}));

const LINK: JiraLink = {
  siteHost: "acme.atlassian.net",
  projectKey: "PROJ",
  projectName: "Project",
};
const DECIDED = "The worklog keeps its current time and note.";
const FALLBACK = "What you've changed here will be lost.";
const realAsk = useConfirm.getState().ask;

const worklog = (commentMd = "Old note"): JiraWorklog => ({
  id: "w1",
  author: { id: "me", label: "Me", avatarUrl: "" } as JiraWorklog["author"],
  timeSpent: "3h",
  timeSpentSeconds: 10800,
  started: "2026-01-01T00:00:00Z",
  commentMd,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: null,
});

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const ui = (w: JiraWorklog) => (
    <QueryClientProvider client={client}>
      <JiraTimeTrackingSection
        repoPath="C:/repo"
        link={LINK}
        issueKey="PROJ-1"
        tracking={{
          originalEstimate: null,
          remainingEstimate: null,
          timeSpent: "3h",
          originalEstimateSeconds: null,
          remainingEstimateSeconds: null,
          timeSpentSeconds: 10800,
        }}
        worklogs={[w]}
        worklogsTotal={1}
        viewerAccountId="me"
        issueUrl=""
        canLogWork={false}
        canEditEstimates={false}
        canEditOwnWorklogs
        canDeleteOwnWorklogs={false}
        canEditAllWorklogs={false}
        canDeleteAllWorklogs={false}
      />
      <ConfirmDialogHost />
    </QueryClientProvider>
  );
  const view = render(ui(worklog()));
  return {
    user: userEvent.setup(),
    rerender: (w: JiraWorklog) => view.rerender(ui(w)),
  };
}

beforeEach(() => {
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(jiraWorklogUpdate).mockReset();
});

const editButton = () => screen.getByRole("button", { name: "Edit worklog" });
const queryEditButton = () =>
  screen.queryByRole("button", { name: "Edit worklog" });
const timeBox = () =>
  screen.getByRole<HTMLInputElement>("textbox", { name: "Edit time spent" });
const noteBox = () =>
  screen.getByRole<HTMLInputElement>("textbox", { name: "Edit worklog note" });
const queryNoteBox = () =>
  screen.queryByRole("textbox", { name: "Edit worklog note" });
const cancel = () => screen.getByRole("button", { name: "Cancel" });
const prompts = () => screen.queryAllByRole("dialog", { name: /^Discard/ });
const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));

/** A key meant for the prompt reaches it only once it holds focus. */
async function promptTakesFocus() {
  const prompt = await screen.findByRole("dialog", {
    name: "Discard your changes?",
  });
  await waitFor(() =>
    expect(prompt).toContainElement(document.activeElement as HTMLElement),
  );
  return prompt;
}

async function openEditor(user: ReturnType<typeof userEvent.setup>) {
  await user.click(editButton());
  expect(noteBox().value).toBe("Old note");
}

async function changeNote(
  user: ReturnType<typeof userEvent.setup>,
  text = "New note",
) {
  await user.clear(noteBox());
  await user.type(noteBox(), text);
}

describe("close paths", () => {
  // Control: the note's Escape closes without asking; the prompt lookup fails.
  it("Escape in the note asks; Keep editing keeps both drafts; Discard reseeds", async () => {
    const { user } = mount();
    await openEditor(user);
    await user.clear(timeBox());
    await user.type(timeBox(), "4h");
    await changeNote(user);
    await user.keyboard("{Escape}");
    const prompt = await promptTakesFocus();
    expect(within(prompt).getByText(DECIDED)).toBeInTheDocument();
    await user.click(
      within(prompt).getByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() => expect(prompts()).toHaveLength(0));
    expect(timeBox().value).toBe("4h");
    expect(noteBox().value).toBe("New note");
    await waitFor(() => expect(document.activeElement).toBe(noteBox()));

    await user.keyboard("{Escape}");
    const again = await promptTakesFocus();
    await user.click(
      within(again).getByRole("button", { name: "Discard changes" }),
    );
    await waitFor(() => expect(queryNoteBox()).toBeNull());
    await user.click(editButton());
    expect(timeBox().value).toBe("3h");
    expect(noteBox().value).toBe("Old note");
  });

  // Control: the time field's Escape closes without asking; the prompt lookup fails.
  it("Escape in the time spent asks over a changed time", async () => {
    const { user } = mount();
    await openEditor(user);
    await user.clear(timeBox());
    await user.type(timeBox(), "5h");
    await user.keyboard("{Escape}");
    await promptTakesFocus();
  });

  // Control: Cancel closes without asking; the prompt lookup fails.
  it("Cancel over a changed draft asks", async () => {
    const { user } = mount();
    await openEditor(user);
    await changeNote(user);
    await user.click(cancel());
    await promptTakesFocus();
  });

  // Control: `isDirty` always true; `prompts()` has length 1.
  it("unchanged drafts and outer-whitespace edits close with no prompt", async () => {
    const { user } = mount();
    await openEditor(user);
    await user.keyboard("{Escape}");
    await flush();
    expect(prompts()).toHaveLength(0);
    expect(queryNoteBox()).toBeNull();

    await user.click(editButton());
    await user.type(noteBox(), "  ");
    await user.type(timeBox(), " ");
    await user.click(cancel());
    await flush();
    expect(prompts()).toHaveLength(0);
    expect(queryNoteBox()).toBeNull();
  });

  // Control: the `!e.repeat` check dropped from Escape; `prompts()` has length 1.
  it("a held Escape neither closes nor asks", async () => {
    const { user } = mount();
    await openEditor(user);
    await changeNote(user);
    fireEvent.keyDown(noteBox(), { key: "Escape", repeat: true });
    await flush();
    expect(prompts()).toHaveLength(0);
    expect(queryNoteBox()).not.toBeNull();
  });

  // Control: `isDirty` compares the live worklog; `prompts()` has length 1.
  it("the baseline is the seed, not a refetched worklog", async () => {
    const { user, rerender } = mount();
    await openEditor(user);
    rerender(worklog("Edited elsewhere"));
    expect(noteBox().value).toBe("Old note");
    await user.keyboard("{Escape}");
    await flush();
    expect(prompts()).toHaveLength(0);
    expect(queryNoteBox()).toBeNull();
  });
});

describe("own save", () => {
  // Controls: `readOnly` dropped from the Inputs (or the native `disabled`
  // back) reds the readonly check; `!editHeld` dropped from Escape reds
  // `prompts()` (length 1).
  it("holds every close while pending; a landed save closes with no prompt", async () => {
    let resolve: (w: JiraWorklog) => void = () => undefined;
    vi.mocked(jiraWorklogUpdate).mockImplementation(
      () => new Promise<JiraWorklog>((r) => (resolve = r)),
    );
    const { user } = mount();
    await openEditor(user);
    await changeNote(user);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(timeBox()).toHaveAttribute("readonly");
    expect(noteBox()).toHaveAttribute("readonly");
    expect(noteBox()).not.toBeDisabled();
    await user.type(noteBox(), "X");
    expect(noteBox().value).toBe("New note");
    const escapeKey = createEvent.keyDown(noteBox(), { key: "Escape" });
    fireEvent(noteBox(), escapeKey);
    expect(escapeKey.defaultPrevented).toBe(true);
    await flush();
    expect(prompts()).toHaveLength(0);
    expect(queryNoteBox()).not.toBeNull();
    expect(cancel()).toHaveAttribute("aria-disabled", "true");
    await act(async () => resolve(worklog("New note")));
    await waitFor(() => expect(queryNoteBox()).toBeNull());
    expect(prompts()).toHaveLength(0);
  });

  // Controls: `setOwnSaving(false)` dropped reds the readonly wait;
  // `setSaveFailed(true)` dropped reds the fallback text lookup.
  it("after a failed save the prompt shows the fallback; a new session restores the sentence", async () => {
    let reject: (e: unknown) => void = () => undefined;
    vi.mocked(jiraWorklogUpdate).mockImplementation(
      () => new Promise<JiraWorklog>((_r, j) => (reject = j)),
    );
    const { user } = mount();
    await openEditor(user);
    await changeNote(user);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await act(async () => reject({ kind: "network", message: "boom" }));
    await waitFor(() => expect(noteBox()).not.toHaveAttribute("readonly"));
    expect(noteBox().value).toBe("New note");
    await user.click(cancel());
    const prompt = await promptTakesFocus();
    expect(within(prompt).getByText(FALLBACK)).toBeInTheDocument();
    expect(within(prompt).queryByText(DECIDED)).toBeNull();
    await user.click(
      within(prompt).getByRole("button", { name: "Discard changes" }),
    );
    await waitFor(() => expect(queryNoteBox()).toBeNull());

    await user.click(editButton());
    await changeNote(user, "Another note");
    await user.click(cancel());
    const next = await promptTakesFocus();
    expect(within(next).getByText(DECIDED)).toBeInTheDocument();
  });

  // Pin: cannot go red in jsdom. Dropping `!ownSaving` from `canSaveEdit`, or
  // the Save's own-save reason, stays green: query-core 5.108.4 marks the
  // write pending at the press and the cache read sees it in that render.
  it("a second Save press before the settle sends one write", async () => {
    vi.mocked(jiraWorklogUpdate).mockImplementation(
      () => new Promise<JiraWorklog>(() => undefined),
    );
    const { user } = mount();
    await openEditor(user);
    await changeNote(user);
    const save = screen.getByRole("button", { name: "Save" });
    act(() => {
      fireEvent.click(save);
    });
    act(() => {
      fireEvent.click(save);
    });
    await flush();
    expect(jiraWorklogUpdate).toHaveBeenCalledTimes(1);
    expect(save).toHaveAttribute("aria-disabled", "true");
  });

  // Pin: cannot go red in jsdom, as above (control: `!ownSaving` dropped from
  // `canSaveEdit`, green).
  it("a second Enter before the settle sends one write", async () => {
    vi.mocked(jiraWorklogUpdate).mockImplementation(
      () => new Promise<JiraWorklog>(() => undefined),
    );
    const { user } = mount();
    await openEditor(user);
    await changeNote(user);
    act(() => {
      fireEvent.keyDown(noteBox(), { key: "Enter" });
    });
    act(() => {
      fireEvent.keyDown(noteBox(), { key: "Enter" });
    });
    await flush();
    expect(jiraWorklogUpdate).toHaveBeenCalledTimes(1);
  });

  // Pin for the focus half: the native `disabled` back stays green, since jsdom
  // never blurs a disabled field. `setOwnSaving(false)` dropped reds the wait.
  it("a failed save leaves focus in the field Enter was pressed in", async () => {
    let reject: (e: unknown) => void = () => undefined;
    vi.mocked(jiraWorklogUpdate).mockImplementation(
      () => new Promise<JiraWorklog>((_r, j) => (reject = j)),
    );
    const { user } = mount();
    await openEditor(user);
    await changeNote(user);
    await user.keyboard("{Enter}");
    expect(jiraWorklogUpdate).toHaveBeenCalledTimes(1);
    await act(async () => reject({ kind: "network", message: "boom" }));
    await waitFor(() => expect(noteBox()).not.toHaveAttribute("readonly"));
    expect(document.activeElement).toBe(noteBox());
  });
});

describe("focus", () => {
  // Control: Edit's swap ref dropped; focus lands on <body>.
  it("Edit lands in the time spent; every close lands back on Edit", async () => {
    const { user } = mount();
    await user.click(editButton());
    await waitFor(() => expect(document.activeElement).toBe(timeBox()));

    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(editButton()));

    await user.click(editButton());
    await user.click(cancel());
    await waitFor(() => expect(document.activeElement).toBe(editButton()));

    await user.click(editButton());
    await changeNote(user);
    await user.keyboard("{Escape}");
    const prompt = await promptTakesFocus();
    await user.click(
      within(prompt).getByRole("button", { name: "Discard changes" }),
    );
    await waitFor(() => expect(queryEditButton()).not.toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(editButton()));
  });

  // Control: the `!e.repeat` check dropped from Enter; one write is sent.
  it("a held Enter in an Input saves nothing", async () => {
    vi.mocked(jiraWorklogUpdate).mockResolvedValue(worklog());
    const { user } = mount();
    await openEditor(user);
    fireEvent.keyDown(timeBox(), { key: "Enter", repeat: true });
    fireEvent.keyDown(noteBox(), { key: "Enter", repeat: true });
    await flush();
    expect(jiraWorklogUpdate).toHaveBeenCalledTimes(0);
  });
});
