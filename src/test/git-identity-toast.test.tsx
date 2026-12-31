// The toast for a commit Git refused for want of a name and email, in a real Toaster,
// and where its button leads.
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
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Toaster } from "@/components/ui/sonner";
import { ErrorDialog } from "@/features/errors/ErrorDialog";
import { GitIdentitySection } from "@/features/settings/GitSection";
import { SettingsScreen } from "@/features/settings/SettingsScreen";
import { presentError } from "@/lib/error-summary";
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
const emailField = () => screen.getByRole("textbox", { name: "Email" });
const saveButton = () => screen.getByRole("button", { name: "Save identity" });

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
  vi.mocked(api.gitGlobalIdentity)
    .mockReset()
    .mockResolvedValue({ name: "", email: "" });
  vi.mocked(api.gitSetGlobalIdentity).mockReset().mockResolvedValue(undefined);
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
      title: "Created harbor, but its first commit didn't finish",
      errors: [gitError(REFUSAL)],
      description: TITLE,
    });
  });
  await screen.findByText("Created harbor, but its first commit didn't finish");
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
        title: "Created harbor, but its first commit didn't finish",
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

it("puts Details beside a composed toast's View, and Open Settings in the dialog", async () => {
  mount(
    <>
      <Host />
      <ErrorDialog />
    </>,
  );
  act(
    () =>
      void toastComposedError({
        title: "Created it",
        errors: [WITH_HOOK],
        view: { url: "https://example.com", open: () => undefined },
      }),
  );
  await screen.findByRole("button", { name: "View" });
  expect(screen.queryByRole("button", { name: "Open Settings" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Details" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText(/and the hook's own words/)).toBeVisible();
  const footer = dialog.getByRole("button", { name: "Copy" }).parentElement;
  expect(
    within(footer as HTMLElement)
      .getAllByRole("button")
      .map((b) => b.textContent?.trim()),
  ).toEqual(["View", "Open Settings", "Close", "Copy"]);
  await waitFor(() => {
    expect(document.activeElement?.textContent).toBe("Close");
    expect(footer).toContainElement(document.activeElement as HTMLElement);
  });
});

it("has no Open Settings in the dialog of an error that names no fix", async () => {
  mount(<ErrorDialog />);
  act(() => useErrorDialog.getState().open(presentError(gitError("a\nb"))));
  await screen.findByRole("dialog");
  expect(screen.queryByRole("button", { name: "Open Settings" })).toBeNull();
});

/** Holds every close animation, as a browser does for a tenth of a second. */
function holdClosing() {
  let end!: () => void;
  const finished = new Promise<void>((r) => {
    end = r;
  });
  const running = vi
    .spyOn(Element.prototype, "getAnimations")
    .mockImplementation(function (this: Element) {
      return this.closest('[data-slot="dialog-content"]')
        ? ([{ finished, pending: false, playState: "running" }] as never)
        : [];
    });
  return () => {
    running.mockRestore();
    end();
  };
}

it.each([
  ["at once", false],
  ["after the landing", true],
])(
  "leads from the dialog to the Name field, and focus stays there (dialog gone %s)",
  async (_when, animated) => {
    const user = userEvent.setup();
    mount(
      <>
        <Host />
        <ErrorDialog />
      </>,
    );
    await user.click(screen.getByRole("textbox", { name: "Commit title" }));
    act(() => toastError(WITH_HOOK));
    await user.click(await screen.findByRole("button", { name: "Details" }));
    const dialog = await screen.findByRole("dialog");
    const button = within(dialog).getByRole("button", {
      name: "Open Settings",
    });
    act(() => button.focus());
    const release = animated ? holdClosing() : () => undefined;
    await user.keyboard("{Enter}");
    expect(useErrorDialog.getState().presentation).toBeNull();
    await waitFor(() => expect(nameField()).toHaveFocus());
    expect(dialog.isConnected).toBe(animated);
    release();
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(nameField()).toHaveFocus();
  },
);

it("says so when the name is set but Git can't use it, and Details lists where it can come from", async () => {
  mount(
    <>
      <Host />
      <ErrorDialog />
    </>,
  );
  act(() =>
    toastError(
      gitError("fatal: name consists only of disallowed characters: ,"),
    ),
  );
  expect(
    await screen.findByText("Git can't use your name"),
  ).toBeInTheDocument();
  expect(
    screen.getByText(
      "It's blank or has only punctuation that Git leaves out. Change it in Settings. If that doesn't help, Details lists where else it can come from.",
    ),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Open Settings" }),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Details" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(
    dialog.getByText(/GIT_AUTHOR_NAME and GIT_COMMITTER_NAME/),
  ).toHaveTextContent("fatal: name consists only of disallowed characters: ,");
  expect(
    dialog.getByRole("button", { name: "Open Settings" }),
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

describe("the Git identity form", () => {
  type Identity = { name: string; email: string };
  const SAM = { name: "Sam", email: "sam@example.com" };
  const read = vi.mocked(api.gitGlobalIdentity);
  const save = vi.mocked(api.gitSetGlobalIdentity);
  function held<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }
  const shows = ({ name, email }: Identity) =>
    waitFor(() => {
      expect(nameField()).toHaveValue(name);
      expect(emailField()).toHaveValue(email);
    });
  /** The form over a saved identity that `change` replaces, as another program would. */
  function mountOver(first: Identity) {
    let saved = first;
    read.mockImplementation(async () => saved);
    save.mockImplementation(async (name, email) => {
      saved = { name, email };
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <GitIdentitySection />
        <Toaster />
      </QueryClientProvider>,
    );
    const change = async (next: Identity) => {
      saved = next;
      await act(() => client.invalidateQueries());
    };
    return { change, client };
  }

  it("keeps a name typed before the saved identity is read, and fills the email", async () => {
    const reading = held<Identity>();
    read.mockReset().mockReturnValue(reading.promise);
    mount(<GitIdentitySection />);
    await userEvent.type(nameField(), "Samantha");
    reading.resolve(SAM);
    await shows({ ...SAM, name: "Samantha" });
    expect(saveButton()).toBeEnabled();
  });

  it("takes a press's errors away when the saved identity arrives", async () => {
    const reading = held<Identity>();
    read.mockReset().mockReturnValue(reading.promise);
    mount(<GitIdentitySection />);
    await userEvent.click(saveButton());
    await waitFor(() => expect(saveButton()).toBeDisabled());
    reading.resolve(SAM);
    await shows(SAM);
    expect(saveButton()).toBeEnabled();
    expect(save).not.toHaveBeenCalled();
  });

  it("shows what was saved, and a later change of it", async () => {
    const { change } = mountOver(SAM);
    await shows(SAM);
    fireEvent.change(nameField(), { target: { value: "  Sam Doe " } });
    await userEvent.click(saveButton());
    await shows({ ...SAM, name: "Sam Doe" });
    expect(save.mock.calls).toEqual([["Sam Doe", SAM.email]]);
    const LEE = { name: "Lee", email: "lee@example.com" };
    await change(LEE);
    await shows(LEE);
  });

  it("trims the field even when the saved identity stays the same", async () => {
    mountOver(SAM);
    await shows(SAM);
    fireEvent.change(nameField(), { target: { value: " Sam " } });
    await userEvent.click(saveButton());
    await shows(SAM);
  });

  it("keeps what was typed while the save ran", async () => {
    const { change } = mountOver(SAM);
    await shows(SAM);
    const saving = held<undefined>();
    save.mockReturnValueOnce(saving.promise);
    fireEvent.change(nameField(), { target: { value: " Sam Doe " } });
    await userEvent.click(saveButton());
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    fireEvent.change(emailField(), { target: { value: "new@example.com" } });
    saving.resolve(undefined);
    await shows({ name: "Sam Doe", email: "new@example.com" });
    await change({ name: "Lee", email: "lee@example.com" });
    await shows({ name: "Lee", email: "new@example.com" });
  });

  it("keeps the text of a save that fails", async () => {
    mountOver(SAM);
    await shows(SAM);
    save.mockRejectedValueOnce(new Error("could not lock config file"));
    fireEvent.change(nameField(), { target: { value: " Sam Doe " } });
    await userEvent.click(saveButton());
    await screen.findByText("could not lock config file");
    await shows({ ...SAM, name: " Sam Doe " });
  });

  it("shows what was saved while the first read still ran", async () => {
    const reading = held<Identity>();
    read.mockReturnValueOnce(reading.promise).mockResolvedValue(SAM);
    mount(<GitIdentitySection />);
    fireEvent.change(nameField(), { target: { value: SAM.name } });
    fireEvent.change(emailField(), { target: { value: SAM.email } });
    await userEvent.click(saveButton());
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    // Read from the config as it was before the save.
    reading.resolve({ name: "", email: "" });
    await waitFor(() => expect(saveButton()).toBeEnabled());
    await act(() => new Promise((r) => setTimeout(r, 50)));
    await shows(SAM);
  });

  it("leaves another read that is under way running through a save", async () => {
    const { client } = mountOver(SAM);
    await shows(SAM);
    const reading = held<string>();
    const other = ["global-default-branch"];
    void client.prefetchQuery({
      queryKey: other,
      queryFn: () => reading.promise,
    });
    fireEvent.change(nameField(), { target: { value: " Sam Doe " } });
    await userEvent.click(saveButton());
    await shows({ ...SAM, name: "Sam Doe" });
    expect(client.isFetching({ queryKey: other })).toBe(1);
    reading.resolve("trunk");
    await waitFor(() => expect(client.getQueryData(other)).toBe("trunk"));
  });
});
