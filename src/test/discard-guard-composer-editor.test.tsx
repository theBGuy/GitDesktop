// The shared comment edit editor: Cancel asks before dropping a draft that
// differs from the text the edit began from, and each of its four hosts passes
// the text its Edit seeded, so an untouched edit closes at once, a refresh
// under it included.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactElement, type ReactNode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { CommentEditor } from "@/features/conversations/CommentEditor";
import { LocalComment } from "@/features/conversations/LocalComment";
import { Thread } from "@/features/conversations/Thread";
import { JiraCommentItem } from "@/features/issues/JiraIssueView";
import { DraftCommentCard } from "@/features/pulls/PendingReviewBar";
import { forgeStatus } from "@/lib/git/api";
import type { ForgeStatus, PrThreadOut } from "@/lib/git/types";
import type { JiraComment } from "@/lib/jira/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/pulls/review-drafts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/review-drafts")>()),
  useUpdateReviewDraft: () => ({
    mutateAsync: async () => undefined,
    isPending: false,
  }),
  useRemoveReviewDraft: () => ({
    mutateAsync: async () => undefined,
    isPending: false,
  }),
}));
vi.mock("@/lib/jira/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/queries")>()),
  useJiraCommentEdit: () => ({ mutateAsync: async () => undefined }),
  useJiraCommentDelete: () => ({ mutateAsync: async () => undefined }),
  usePendingJiraWrites: () => [],
}));

// jsdom has no layout: the editors scroll themselves into view on focus.
Element.prototype.scrollIntoView = vi.fn();

const realAsk = useConfirm.getState().ask;

beforeEach(() => {
  vi.clearAllMocks();
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue({
    provider: "github",
    installed: true,
    authenticated: false,
  } as unknown as ForgeStatus);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const ORIGINAL = "Original words";

function Host({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={new QueryClient()}>
      {children}
      <ConfirmDialogHost />
    </QueryClientProvider>
  );
}

const prompts = () => screen.queryAllByRole("dialog", { name: /^Discard/ });

/** No prompt is up, in the store or on screen. */
function expectNoPrompt() {
  expect(useConfirm.getState().request).toBeNull();
  expect(prompts()).toHaveLength(0);
}

async function expectChangesPrompt() {
  await waitFor(() => expect(prompts()).toHaveLength(1));
  expect(prompts()[0]).toHaveTextContent("Discard your changes?");
  expect(prompts()[0]).toHaveTextContent("The comment keeps its current text.");
  expect(screen.getByRole("button", { name: "Keep editing" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Discard changes" })).toBeTruthy();
}

async function answer(
  user: ReturnType<typeof userEvent.setup>,
  label: "Keep editing" | "Discard changes",
) {
  await user.click(screen.getByRole("button", { name: label }));
  await waitFor(() => expect(prompts()).toHaveLength(0));
}

describe("CommentEditor's Cancel", () => {
  /** The editor under a host that owns `value`, seeded with `initial`. */
  function Editor({
    onCancel,
    initial = ORIGINAL,
    pending = false,
  }: {
    onCancel: () => void;
    initial?: string;
    pending?: boolean;
  }) {
    const [value, setValue] = useState(initial);
    return (
      <CommentEditor
        ariaLabel="Edit comment"
        value={value}
        original={ORIGINAL}
        onChange={setValue}
        onSubmit={() => undefined}
        onCancel={onCancel}
        canSubmit
        pending={pending}
      />
    );
  }

  function mount() {
    const onCancel = vi.fn();
    render(
      <Host>
        <Editor onCancel={onCancel} />
      </Host>,
    );
    const field = screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: "Edit comment",
    });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    return { onCancel, field, cancel, user: userEvent.setup() };
  }

  const set = (field: HTMLTextAreaElement, value: string) =>
    fireEvent.change(field, { target: { value } });

  it("closes at once when the text is unchanged", async () => {
    const { onCancel, cancel, user } = mount();
    await user.click(cancel);
    expectNoPrompt();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("closes at once when the text was edited back to the original", async () => {
    const { onCancel, field, cancel, user } = mount();
    set(field, "Something else");
    set(field, ORIGINAL);
    await user.click(cancel);
    expectNoPrompt();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("closes at once when only surrounding whitespace differs", async () => {
    const { onCancel, field, cancel, user } = mount();
    set(field, `  ${ORIGINAL}\n\n`);
    await user.click(cancel);
    expectNoPrompt();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["changed", "Revised words"],
    ["emptied", ""],
  ])(
    "asks before dropping a %s draft, and keeps it until answered",
    async (_case, text) => {
      const { onCancel, field, cancel, user } = mount();
      set(field, text);
      await user.click(cancel);
      await expectChangesPrompt();
      expect(onCancel).not.toHaveBeenCalled();
      expect(field.isConnected).toBe(true);
      expect(field).toHaveValue(text);
    },
  );

  it("Keep editing leaves the text and puts focus back on Cancel", async () => {
    const { onCancel, field, cancel, user } = mount();
    set(field, "Revised words");
    await user.click(cancel);
    await expectChangesPrompt();
    await answer(user, "Keep editing");
    expect(field).toHaveValue("Revised words");
    await waitFor(() => expect(document.activeElement).toBe(cancel));
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("Discard changes runs onCancel once, after the prompt has closed", async () => {
    const { onCancel, field, cancel, user } = mount();
    set(field, "Revised words");
    await user.click(cancel);
    await expectChangesPrompt();
    await answer(user, "Discard changes");
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
    await act(async () => undefined);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("a running save freezes Cancel, so nothing prompts", async () => {
    const onCancel = vi.fn();
    render(
      <Host>
        <Editor onCancel={onCancel} initial="Revised words" pending />
      </Host>,
    );
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveAttribute("aria-disabled", "true");
    await userEvent.setup().click(cancel);
    expectNoPrompt();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("Escape in the box neither prompts nor closes", async () => {
    const { onCancel, field, user } = mount();
    set(field, "Revised words");
    act(() => field.focus());
    await user.keyboard("{Escape}");
    expectNoPrompt();
    expect(onCancel).not.toHaveBeenCalled();
    expect(field.isConnected).toBe(true);
    expect(field).toHaveValue("Revised words");
  });
});

// ------------------------------------------------------- the four hosts

const thread: PrThreadOut = {
  author: "ada",
  authorAvatarUrl: "",
  state: "",
  body: ORIGINAL,
  date: "2026-11-01T10:00:00Z",
  id: "c1",
  url: "",
  viewerDidAuthor: true,
  isMinimized: false,
  minimizedReason: "",
  reviewId: "",
};
const jiraComment: JiraComment = {
  id: "10001",
  author: null,
  bodyMd: ORIGINAL,
  createdAt: "2026-11-01T10:00:00Z",
  updatedAt: null,
};
const noop = () => undefined;

type HostCase = {
  name: string;
  /** The host showing a comment whose current text is `body`. */
  element: (body: string) => ReactElement;
  /** The control that opens the edit, and where its close lands. */
  trigger: () => HTMLElement;
  /** Opens the edit through the host's own Edit action. */
  open: (user: ReturnType<typeof userEvent.setup>) => Promise<void>;
  label: string;
};

const actionsTrigger = () =>
  screen.getByRole("button", { name: "Comment actions" });
const openFromMenu = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(actionsTrigger());
  await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
};

const HOSTS: HostCase[] = [
  {
    name: "Thread",
    element: (body) => (
      <Host>
        <Thread thread={{ ...thread, body }} onSaveEdit={vi.fn(() => true)} />
      </Host>
    ),
    trigger: actionsTrigger,
    open: openFromMenu,
    label: "Edit comment",
  },
  {
    name: "DraftCommentCard",
    element: (body) => (
      <Host>
        <DraftCommentCard
          repoPath="C:/repo"
          lens="origin"
          number={1}
          draft={{
            id: "d1",
            path: "f.txt",
            line: 2,
            side: "new",
            body,
            createdAt: "2026-11-01T10:00:00Z",
          }}
        />
      </Host>
    ),
    trigger: () => screen.getByRole("button", { name: "Edit pending comment" }),
    open: async (user) => {
      await user.click(
        screen.getByRole("button", { name: "Edit pending comment" }),
      );
    },
    label: "Edit pending comment",
  },
  {
    name: "LocalComment",
    element: (body) => (
      <Host>
        <LocalComment
          comment={{ body, createdAt: "2026-11-01T10:00:00Z" }}
          onSaveEdit={vi.fn(() => true)}
          onDelete={noop}
          onHide={noop}
          onUnhide={noop}
        />
      </Host>
    ),
    trigger: actionsTrigger,
    open: openFromMenu,
    label: "Edit comment",
  },
  {
    name: "JiraCommentItem",
    element: (body) => (
      <Host>
        <JiraCommentItem
          repoPath="C:/repo"
          link={{
            siteHost: "x.atlassian.net",
            projectKey: "P",
            projectName: "P",
          }}
          issueKey="P-1"
          comment={{ ...jiraComment, bodyMd: body }}
          isOwn
          canEditOwn
          canDeleteOwn
          canEditAll={false}
          canDeleteAll={false}
        />
      </Host>
    ),
    trigger: actionsTrigger,
    open: openFromMenu,
    label: "Edit comment",
  },
];

describe.each(HOSTS)("$name's comment edit", (host) => {
  const box = () =>
    screen.queryByRole<HTMLTextAreaElement>("textbox", {
      name: host.label,
      hidden: true,
    });

  it("closes an untouched edit on Cancel with no prompt", async () => {
    const user = userEvent.setup();
    render(host.element(ORIGINAL));
    await host.open(user);
    const field = await waitFor(() => box() as HTMLTextAreaElement);
    expect(field).toHaveValue(ORIGINAL);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expectNoPrompt();
    await waitFor(() => expect(box()).toBeNull());
  });

  it("asks on Cancel after typing; Discard changes closes onto the comment's text and its trigger", async () => {
    const user = userEvent.setup();
    render(host.element(ORIGINAL));
    await host.open(user);
    const field = await waitFor(() => box() as HTMLTextAreaElement);
    await user.type(field, " revised");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await expectChangesPrompt();
    expect(box()).toBe(field);
    await answer(user, "Discard changes");
    await waitFor(() => expect(box()).toBeNull());
    expect(screen.getByText(ORIGINAL)).toBeTruthy();
    expect(screen.queryByText(`${ORIGINAL} revised`)).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(host.trigger()));
  });

  it("Escape in the edit box neither prompts nor closes", async () => {
    const user = userEvent.setup();
    render(host.element(ORIGINAL));
    await host.open(user);
    const field = await waitFor(() => box() as HTMLTextAreaElement);
    await user.type(field, " revised");
    await user.keyboard("{Escape}");
    expectNoPrompt();
    expect(box()).toBe(field);
    expect(field).toHaveValue(`${ORIGINAL} revised`);
  });

  // Control: pass the live body as `original` (the host's `comment.body`);
  // first failure: a "Discard your changes?" prompt is up.
  it("an untouched edit still closes on Cancel after a refresh brings another revision", async () => {
    const user = userEvent.setup();
    const view = render(host.element(ORIGINAL));
    await host.open(user);
    const field = await waitFor(() => box() as HTMLTextAreaElement);
    view.rerender(host.element("Revised elsewhere"));
    expect(box()).toBe(field);
    expect(field).toHaveValue(ORIGINAL);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expectNoPrompt();
    await waitFor(() => expect(box()).toBeNull());
  });
});

describe("Thread's edit when its saver goes away", () => {
  it("a changed draft still asks on Cancel, then discards", async () => {
    const user = userEvent.setup();
    const view = render(
      <Host>
        <Thread thread={thread} onSaveEdit={vi.fn(() => true)} />
      </Host>,
    );
    await openFromMenu(user);
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Edit comment",
    });
    view.rerender(
      <Host>
        <Thread thread={thread} />
      </Host>,
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(field, { target: { value: "Revised again" } });
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await expectChangesPrompt();
    await answer(user, "Discard changes");
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "Edit comment", hidden: true }),
      ).toBeNull(),
    );
  });
});
