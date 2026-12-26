// Escape in the Project field of the real Link Jira project dialog, over a stored
// account and an existing link. The field's own list takes the first press; with
// it closed the press is the dialog's, and the chosen project stays either way.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RepoJiraDialog } from "@/features/issues/RepoJiraDialog";
import { forgeBbAccount } from "@/lib/git/api";
import { jiraAccount, jiraProjectSearch } from "@/lib/jira/api";
import {
  clearJiraLink,
  getJiraLink,
  type JiraLink,
  setJiraLink,
} from "@/lib/jira/store";
import type { JiraProject } from "@/lib/jira/types";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeBbAccount: vi.fn(),
}));
vi.mock("@/lib/jira/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/api")>()),
  jiraAccount: vi.fn(),
  jiraProjectSearch: vi.fn(),
}));
vi.mock("@/lib/jira/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/store")>()),
  getJiraLink: vi.fn(),
  setJiraLink: vi.fn(),
  clearJiraLink: vi.fn(),
}));

const LINK: JiraLink = {
  siteHost: "team.atlassian.net",
  projectKey: "OLD",
  projectName: "Legacy",
};
const project = (key: string, name: string): JiraProject => ({
  id: key,
  key,
  name,
  avatarUrl: "",
});
// Neither is the linked project, which the search need not return.
const FOUND = [project("PAY", "Payments"), project("WEB", "Website")];

const onOpenChange = vi.fn<(open: boolean) => void>();

/** `held` keeps the dialog up after it asks to close, so what it holds can be read. */
function Host({ held }: { held: boolean }) {
  const [open, setOpen] = useState(true);
  return (
    <RepoJiraDialog
      repoPath="C:/repo"
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!held) setOpen(next);
      }}
    />
  );
}

const dialog = () => screen.queryByRole("dialog", { name: "Jira project" });
const field = () =>
  within(dialog() as HTMLElement).getByRole<HTMLInputElement>("combobox", {
    name: "Project",
  });
const list = () => screen.queryByRole("listbox");
const linking = () =>
  screen.queryByText(/^Linking/)?.textContent?.replace(/\s+/g, " ") ?? null;
const LINKED = "Linking OLD — Legacy.";

/** The dialog on the existing link, its Project field enabled and focused. */
async function open({ held = false } = {}) {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <Host held={held} />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(field()).toBeEnabled());
  act(() => field().focus());
  expect(list()).toBeNull();
  expect(linking()).toBe(LINKED);
  return userEvent.setup();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getJiraLink).mockResolvedValue(LINK);
  vi.mocked(forgeBbAccount).mockResolvedValue(null);
  vi.mocked(jiraAccount).mockResolvedValue({ email: "me@example.com" });
  vi.mocked(jiraProjectSearch).mockResolvedValue(FOUND);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe.each([
  ["before the search answers", () => new Promise<never>(() => undefined)],
  ["over two found projects", async () => FOUND],
])("Escape in the Project field %s", (_, search) => {
  beforeEach(
    () => void vi.mocked(jiraProjectSearch).mockImplementation(search),
  );

  it("with the list closed, keeps the project and asks the dialog to close", async () => {
    const user = await open({ held: true });
    const text = field().value;
    expect(text).not.toBe("");
    await user.keyboard("{Escape}");
    expect(linking()).toBe(LINKED);
    expect(field()).toHaveValue(text);
    expect(onOpenChange.mock.calls.map(([next]) => next)).toEqual([false]);
  });

  it("with the list closed, closes the dialog on that press and writes nothing", async () => {
    const user = await open();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(setJiraLink).not.toHaveBeenCalled();
    expect(clearJiraLink).not.toHaveBeenCalled();
  });

  it("with the list open, closes the list first, then the dialog", async () => {
    const user = await open();
    await user.click(field());
    expect(list()).not.toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(list()).toBeNull());
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(linking()).toBe(LINKED);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(onOpenChange.mock.calls.map(([next]) => next)).toEqual([false]);
    expect(setJiraLink).not.toHaveBeenCalled();
    expect(clearJiraLink).not.toHaveBeenCalled();
  });
});

it("deleting the text by hand clears the project", async () => {
  const user = await open();
  await user.clear(field());
  expect(field()).toHaveValue("");
  expect(linking()).toBeNull();
});

/** Searches for the second project and picks it from the list. */
async function pickWebsite(user: ReturnType<typeof userEvent.setup>) {
  await user.clear(field());
  await user.type(field(), "web");
  await user.click(await screen.findByRole("option", { name: /Website/ }));
  await waitFor(() => expect(list()).toBeNull());
}
const PICKED = "Linking WEB — Website.";

it("takes another project picked from the list", async () => {
  const user = await open();
  await pickWebsite(user);
  expect(linking()).toBe(PICKED);
  expect(onOpenChange).not.toHaveBeenCalled();
});

it("Escape keeps a project just picked, over its open list and then closed", async () => {
  const user = await open({ held: true });
  await pickWebsite(user);
  await user.click(field());
  expect(await screen.findByRole("option", { name: /Website/ })).toBeVisible();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(list()).toBeNull());
  expect(linking()).toBe(PICKED);
  expect(onOpenChange).not.toHaveBeenCalled();
  await user.keyboard("{Escape}");
  expect(linking()).toBe(PICKED);
  expect(onOpenChange.mock.calls.map(([next]) => next)).toEqual([false]);
});
