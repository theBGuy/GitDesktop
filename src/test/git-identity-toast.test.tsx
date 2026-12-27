// The toast for a commit Git refused for want of a name and email, in a real Toaster,
// and where its button leads.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Toaster } from "@/components/ui/sonner";
import { GitIdentitySection } from "@/features/settings/GitSection";
import { SettingsScreen } from "@/features/settings/SettingsScreen";
import * as api from "@/lib/git/api";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useErrorDialog } from "@/lib/stores/error-dialog";
import { useUiStore } from "@/lib/stores/ui";
import type { AppError } from "@/lib/tauri/invoke";
import {
  toastComposedError,
  toastError,
  toastErrorWithNote,
} from "@/lib/toast";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitGlobalIdentity: vi.fn(async () => ({ name: "", email: "" })),
  gitSetGlobalIdentity: vi.fn(async () => undefined),
  gitGlobalDefaultBranch: vi.fn(async () => "main"),
  gitGlobalAutocrlf: vi.fn(async () => ""),
}));

/** What a commit prints with nothing configured (git 2.51.1). */
const REFUSAL = `Author identity unknown

*** Please tell me who you are.

Run

  git config --global user.email "you@example.com"
  git config --global user.name "Your Name"

to set your account's default identity.
Omit --global to set the identity only in this repository.

fatal: unable to auto-detect email address (got 'me@host.(none)')`;
const gitError = (text: string): AppError => ({
  kind: "git",
  code: 128,
  message: text,
  stderr: `${text}\n`,
});
const TITLE = "Git doesn't have your name and email yet";
const HINT = "Add them in Settings.";

const st = () => useUiStore.getState();
const scrollIntoView = vi.fn();
const nameField = () => screen.getByRole("textbox", { name: "Name" });

/** The field stays mounted, so a focus return to it can always land. */
function Host() {
  const view = useUiStore((s) => s.view);
  return (
    <>
      <input aria-label="Commit title" />
      {view === "settings" && <SettingsScreen />}
      <Toaster />
    </>
  );
}
function mount(ui = <Host />) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
}

// sonner captures the pointer on a press, which jsdom doesn't implement.
Element.prototype.setPointerCapture ??= () => undefined;

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue(structuredClone(DEFAULT_SETTINGS));
  Element.prototype.scrollIntoView = scrollIntoView;
  useUiStore.setState(useUiStore.getInitialState(), true);
  useErrorDialog.setState(useErrorDialog.getInitialState(), true);
});
afterEach(async () => {
  act(() => void toast.dismiss());
  // biome-ignore lint/suspicious/noExplicitAny: removing the test-only stub
  delete (Element.prototype as any).scrollIntoView;
});

it.each(["click", "Enter"])(
  "leads to the Name field in Settings, and focus stays there (%s)",
  async (press) => {
    const user = userEvent.setup();
    mount();
    await user.click(screen.getByRole("textbox", { name: "Commit title" }));
    act(() => toastError(gitError(REFUSAL)));
    expect(await screen.findByText(TITLE)).toBeInTheDocument();
    expect(screen.getByText(HINT)).toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Open Settings" });
    if (press === "click") await user.click(button);
    else {
      act(() => button.focus());
      await user.keyboard("{Enter}");
    }
    await waitFor(() => expect(st().view).toBe("settings"));
    await waitFor(() => expect(nameField()).toHaveFocus());
    // sonner takes the toast out a moment later, and gives focus back then too.
    await waitFor(() => expect(screen.queryByText(TITLE)).toBeNull());
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(nameField()).toHaveFocus();
  },
);

it("asks the live store for the panel and the anchor", async () => {
  const openSettings = vi.fn();
  useUiStore.setState({ openSettings });
  mount();
  act(() => toastError(gitError(REFUSAL)));
  fireEvent.click(await screen.findByRole("button", { name: "Open Settings" }));
  expect(openSettings.mock.calls).toEqual([["git", "git-identity"]]);
});

it("offers the same button on a composed toast of that one error, and keeps a caller's note", async () => {
  mount();
  act(() => {
    toastComposedError({
      title: "Created harbor without its first commit",
      errors: [gitError(REFUSAL)],
      description: TITLE,
    });
  });
  await screen.findByText("Created harbor without its first commit");
  expect(screen.getByRole("button", { name: "Open Settings" })).toBeVisible();
  act(() => toastErrorWithNote(gitError(REFUSAL), "In harbor."));
  expect(await screen.findByText("In harbor.")).toBeInTheDocument();
  expect(screen.queryByText(HINT)).toBeNull();
});

const WITH_HOOK = gitError(`${REFUSAL}\nand the hook's own words`);
it.each([
  ["plain", () => toastError(WITH_HOOK)],
  [
    "composed",
    () =>
      toastComposedError({
        title: "Created harbor without its first commit",
        errors: [WITH_HOOK],
      }),
  ],
])(
  "offers Details beside Open Settings, with the full text (%s)",
  async (_kind, raise) => {
    mount();
    act(() => void raise());
    await screen.findByRole("button", { name: "Open Settings" });
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(useErrorDialog.getState().presentation?.fullText).toContain(
      "and the hook's own words",
    );
    expect(st().view).not.toBe("settings");
  },
);

it("keeps one button beside a composed toast's View", async () => {
  mount();
  act(
    () =>
      void toastComposedError({
        title: "Created it",
        errors: [gitError(REFUSAL)],
        view: { url: "https://example.com", open: () => undefined },
      }),
  );
  await screen.findByRole("button", { name: "View" });
  expect(screen.getByRole("button", { name: "Open Settings" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Details" })).toBeNull();
});

it("says so when the name is set but Git can't use it", async () => {
  mount();
  act(() =>
    toastError(
      gitError("fatal: name consists only of disallowed characters: ..."),
    ),
  );
  expect(
    await screen.findByText("Git can't use your name"),
  ).toBeInTheDocument();
  expect(
    screen.getByText(
      "It needs at least one letter or number. Change it in Settings.",
    ),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Open Settings" }),
  ).toBeInTheDocument();
});

it("leaves a git error that only quotes git's line as it was", async () => {
  mount();
  act(() =>
    toastError(
      gitError(
        "error: pathspec '*** Please tell me who you are.' did not match any file(s) known to git\nhint: more",
      ),
    ),
  );
  expect(
    await screen.findByRole("button", { name: "Details" }),
  ).toBeInTheDocument();
  expect(screen.queryByText(TITLE)).toBeNull();
  expect(screen.queryByRole("button", { name: "Open Settings" })).toBeNull();
});

it("keeps the commit text across Settings and back", () => {
  act(() => {
    useUiStore.setState({ view: "repo", repoPath: "/code/harbor" });
    st().loadCommitDraft("/code/harbor:main");
    st().setCommitTitle("a title");
    st().setCommitBody("a body");
    st().openSettings("git", "git-identity");
  });
  expect(st()).toMatchObject({
    view: "settings",
    settingsTarget: "git",
    settingsAnchor: "git-identity",
  });
  act(() => st().closeSettings());
  // What the commit box does when it mounts again.
  act(() => st().loadCommitDraft("/code/harbor:main"));
  expect(st()).toMatchObject({
    view: "repo",
    commitTitle: "a title",
    commitBody: "a body",
  });
});

it("lands on the Name field once, and an Enter still held submits nothing", async () => {
  const user = userEvent.setup();
  vi.mocked(api.gitGlobalIdentity).mockResolvedValue({
    name: "Sam",
    email: "sam@example.com",
  });
  useUiStore.setState({ settingsAnchor: "git-identity" });
  mount(<GitIdentitySection />);
  expect(scrollIntoView.mock.contexts).toEqual([
    nameField().closest("section"),
  ]);
  expect(st().settingsAnchor).toBeNull();
  await waitFor(() => expect(nameField()).toHaveFocus());
  await waitFor(() => expect(nameField()).toHaveValue("Sam"));
  // jsdom submits on no fired keydown, so the held key is read by its default.
  expect(fireEvent.keyDown(nameField(), { key: "Enter", repeat: true })).toBe(
    false,
  );
  expect(api.gitSetGlobalIdentity).not.toHaveBeenCalled();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(api.gitSetGlobalIdentity).toHaveBeenCalled());
  await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1));
});

it("stays put without the anchor", async () => {
  mount(<GitIdentitySection />);
  await act(() => new Promise((r) => setTimeout(r, 40)));
  expect(scrollIntoView).not.toHaveBeenCalled();
  expect(nameField()).not.toHaveFocus();
});
