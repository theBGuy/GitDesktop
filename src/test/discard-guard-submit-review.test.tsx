// Submit review: a user close over a typed summary asks before discarding it;
// the submit's own close and a parent-side close never ask; from the press of
// Submit to its settle the summary is read-only and every user close is refused.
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
import { useState } from "react";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import {
  SubmitReviewDialog,
  useEntityOpenChange,
} from "@/features/pulls/SubmitReviewDialog";
import { TabPanel } from "@/features/repository/TabPanel";
import { forgePrReviewSubmit } from "@/lib/git/api";
import { ACT_PENDING_REASON } from "@/lib/offline-writes";
import type {
  ClearReviewDraftsVars,
  ReviewDraft,
} from "@/lib/pulls/review-drafts";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgePrReviewSubmit: vi.fn(),
}));
vi.mock("@/lib/git/host", () => ({ useForgeGhHost: () => null }));
const { DRAFTS, NO_DRAFTS, shownDrafts, clearDrafts } = vi.hoisted(() => {
  const DRAFTS: ReviewDraft[] = [
    {
      id: "d1",
      path: "src/a.ts",
      line: 3,
      side: "new",
      body: "Rename this.",
      createdAt: "2026-11-01T00:00:00Z",
    },
  ];
  return {
    DRAFTS,
    NO_DRAFTS: [] as ReviewDraft[],
    shownDrafts: { list: DRAFTS },
    clearDrafts: {
      mutateAsync: async (_: ClearReviewDraftsVars) => undefined,
    },
  };
});
vi.mock("@/lib/pulls/review-drafts", () => ({
  LOCAL_REVIEW_WRITES_FAMILY: "local-review-write",
  useWritingReviewDraft: () => false,
  useReviewDrafts: () => ({ data: shownDrafts.list }),
  storedDrafts: async () => shownDrafts.list,
  knownStoreKey: (repo: string) => repo,
  useClearReviewDrafts: () => ({
    isPending: false,
    mutateAsync: (v: ClearReviewDraftsVars) => clearDrafts.mutateAsync(v),
  }),
}));
// The editor stands in as a textarea; the dialog reads value/onChange/readOnly.
vi.mock("@/components/markdown-editor", () => ({
  MarkdownEditor: ({
    value,
    onChange,
    readOnly,
    "aria-label": label,
  }: {
    value: string;
    onChange: (v: string) => void;
    readOnly?: boolean;
    "aria-label": string;
  }) => (
    <textarea
      aria-label={label}
      value={value}
      readOnly={readOnly}
      onChange={(e) => onChange(e.target.value)}
    />
  ),
}));
vi.mock("sonner", () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    message: vi.fn(),
    dismiss: vi.fn(),
  },
}));

const REPO = "C:/repos/review";
const PROMPT = "Discard this summary?";
const ONE_SENTENCE = "What you've written will be lost.";
const TWO_SENTENCES =
  "What you've written will be lost. Your pending comments stay in the review.";

type User = ReturnType<typeof userEvent.setup>;

const control = { setOpen: (_open: boolean) => undefined as void };

function Host({ onOpenChange }: { onOpenChange: (o: boolean) => void }) {
  const [open, setOpen] = useState(true);
  control.setOpen = setOpen;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Reopen
      </button>
      <SubmitReviewDialog
        repoPath={REPO}
        number={7}
        open={open}
        onOpenChange={(o) => {
          onOpenChange(o);
          setOpen(o);
        }}
        caps={{ canApprove: true, canRequestChanges: true }}
        remoteLabel="Bitbucket"
        prNoun="pull request"
        lens="origin"
      />
    </>
  );
}

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const onOpenChange = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <Host onOpenChange={onOpenChange} />
      <ConfirmDialogHost />
    </QueryClientProvider>,
  );
  return { user: userEvent.setup(), onOpenChange };
}

function deferredSubmit() {
  let finish: () => void = () => undefined;
  vi.mocked(forgePrReviewSubmit).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ posted: 1, total: 1, verdictApplied: false });
      }),
  );
  return { finish: () => finish() };
}

beforeEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ repoPath: REPO });
  useConfirm.setState({ request: null, requestHold: null });
  shownDrafts.list = DRAFTS;
  vi.mocked(forgePrReviewSubmit).mockReset();
  clearDrafts.mutateAsync = vi.fn(async () => undefined);
});

afterEach(() => useConfirm.getState().answer(false));

afterAll(() => expect(unmockedCommands).toEqual([]));

const dialog = () =>
  screen.queryByRole("dialog", { name: "Submit review", hidden: true });
const inDialog = () => within(dialog() as HTMLElement);
const summaryBox = () =>
  inDialog().getByRole("textbox", {
    name: "Review summary",
    hidden: true,
  }) as HTMLTextAreaElement;
const cancelButton = () =>
  inDialog().getByRole("button", { name: "Cancel", hidden: true });
const submitButton = () =>
  inDialog().getByRole("button", { name: "Submit review", hidden: true });
const promptDialog = () => screen.queryByRole("dialog", { name: PROMPT });
const closedCalls = (spy: ReturnType<typeof vi.fn>) =>
  spy.mock.calls.filter((c) => c[0] === false).length;

// A key reaches the prompt only once it holds focus: before that it lands on
// the dialog behind, whose guard vetoes an Escape.
const promptTakesFocus = async () => {
  const prompt = await screen.findByRole("dialog", { name: PROMPT });
  await waitFor(() =>
    expect(prompt).toContainElement(document.activeElement as HTMLElement),
  );
  return prompt;
};

const ROUTES: {
  name: string;
  backdrop?: boolean;
  /** The element focus returns to after Keep editing, when it is checked. */
  returnTo?: () => HTMLElement;
  close: (user: User) => Promise<void>;
}[] = [
  {
    name: "Escape",
    returnTo: summaryBox,
    close: async (user) => {
      act(() => summaryBox().focus());
      await user.keyboard("{Escape}");
    },
  },
  {
    name: "the corner X",
    close: (user) =>
      user.click(
        inDialog().getByRole("button", { name: "Close", hidden: true }),
      ),
  },
  {
    name: "a backdrop click",
    backdrop: true,
    close: (user) => {
      const el = document.querySelector<HTMLElement>(
        '[data-slot="dialog-overlay"]',
      );
      if (el === null) throw new Error("no backdrop");
      return user.click(el);
    },
  },
  {
    name: "Cancel",
    returnTo: cancelButton,
    close: (user) => user.click(cancelButton()),
  },
];

describe("the four close routes (AC-S1, AC-S6)", () => {
  // Control: `isDirty: () => false`; first failure: findByRole(PROMPT).
  it.each(ROUTES)(
    "$name over a typed summary asks; Keep editing keeps the dialog and its state",
    async ({ close, backdrop, returnTo }) => {
      const { user, onOpenChange } = mount();
      await user.click(inDialog().getByRole("radio", { name: /Approve/ }));
      await user.type(summaryBox(), "Half a summary");
      await close(user);
      const prompt = await screen.findByRole("dialog", { name: PROMPT });
      expect(
        within(prompt).getByRole("button", { name: "Discard summary" }),
      ).toBeInTheDocument();
      expect(closedCalls(onOpenChange)).toBe(0);

      await promptTakesFocus();
      await user.click(
        within(prompt).getByRole("button", { name: "Keep editing" }),
      );
      await waitFor(() => expect(promptDialog()).toBeNull());
      expect(dialog()).not.toBeNull();
      expect(summaryBox()).toHaveValue("Half a summary");
      expect(inDialog().getByRole("radio", { name: /Approve/ })).toBeChecked();
      expect(closedCalls(onOpenChange)).toBe(0);
      // AC-S6. Control: move focus to Submit before the guard asks (in Cancel's
      // onClick, or around the Dialog's onOpenChange for Escape); first failure:
      // this assertion. jsdom blurs to <body> on a backdrop click, so only keyboard and
      // button routes can show focus coming back.
      if (returnTo !== undefined && !backdrop)
        await waitFor(() => expect(document.activeElement).toBe(returnTo()));
    },
  );

  it.each(ROUTES)(
    "$name over an empty or whitespace-only summary closes without asking",
    async ({ close }) => {
      const { user, onOpenChange } = mount();
      const ask = vi.spyOn(useConfirm.getState(), "ask");
      await user.type(summaryBox(), "   ");
      await user.click(inDialog().getByRole("radio", { name: /Approve/ }));
      await close(user);
      await waitFor(() => expect(dialog()).toBeNull());
      expect(ask).not.toHaveBeenCalled();
      expect(closedCalls(onOpenChange)).toBe(1);
      ask.mockRestore();
    },
  );
});

describe("the prompt's body (AC-S2)", () => {
  // Control: a constant `body: ""`; first failure: the two-sentence lookup.
  it("says pending comments stay when there are any", async () => {
    const { user } = mount();
    await user.type(summaryBox(), "Notes");
    await user.click(cancelButton());
    const prompt = await screen.findByRole("dialog", { name: PROMPT });
    expect(within(prompt).getByText(TWO_SENTENCES)).toBeInTheDocument();
  });

  it("is the one sentence with no pending comments", async () => {
    shownDrafts.list = NO_DRAFTS;
    const { user } = mount();
    await user.type(summaryBox(), "Notes");
    await user.click(cancelButton());
    const prompt = await screen.findByRole("dialog", { name: PROMPT });
    expect(within(prompt).getByText(ONE_SENTENCE)).toBeInTheDocument();
    expect(within(prompt).queryByText(TWO_SENTENCES)).toBeNull();
  });
});

describe("Keep editing and Discard (AC-S3 prompt half, AC-S5)", () => {
  it("Keep editing keeps the failure line; Discard closes, resets, and leaves the drafts", async () => {
    vi.mocked(forgePrReviewSubmit).mockRejectedValueOnce({
      kind: "bitbucket",
      message: "Bitbucket API error (403): forbidden",
    });
    const { user, onOpenChange } = mount();
    await user.click(inDialog().getByRole("radio", { name: /Approve/ }));
    await user.type(summaryBox(), "Ship it");
    await user.click(submitButton());
    await inDialog().findByText("Bitbucket API error (403): forbidden");

    await user.click(cancelButton());
    let prompt = await promptTakesFocus();
    await user.click(
      within(prompt).getByRole("button", { name: "Keep editing" }),
    );
    await waitFor(() => expect(promptDialog()).toBeNull());
    expect(
      inDialog().getByText("Bitbucket API error (403): forbidden"),
    ).toBeInTheDocument();
    expect(summaryBox()).toHaveValue("Ship it");

    await user.click(cancelButton());
    prompt = await promptTakesFocus();
    await user.click(
      within(prompt).getByRole("button", { name: "Discard summary" }),
    );
    await waitFor(() => expect(dialog()).toBeNull());
    expect(closedCalls(onOpenChange)).toBe(1);
    // AC-S5. Control: add `void clearDrafts.mutateAsync({ number });` to
    // closeAndReset; first failure: this assertion.
    expect(clearDrafts.mutateAsync).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(summaryBox()).toHaveValue("");
    expect(inDialog().getByRole("radio", { name: /Comment/ })).toBeChecked();
    expect(
      inDialog().queryByText("Bitbucket API error (403): forbidden"),
    ).toBeNull();
  });
});

describe("app closes (AC-S3)", () => {
  // Control: the success path calls `guard.requestClose()` in place of
  // `closeAfterPost()`; first failure: the closed-call count.
  it("a successful submit over a typed summary closes without asking and resets", async () => {
    vi.mocked(forgePrReviewSubmit).mockResolvedValue({
      posted: 1,
      total: 1,
      verdictApplied: false,
    });
    const { user, onOpenChange } = mount();
    const ask = vi.spyOn(useConfirm.getState(), "ask");
    await user.type(summaryBox(), "Looks good");
    await user.click(submitButton());
    await waitFor(() => expect(closedCalls(onOpenChange)).toBe(1));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(ask).not.toHaveBeenCalled();
    ask.mockRestore();
    // The post carried the shown draft, so a clear of it clears what was sent.
    const [shown] = DRAFTS;
    expect(forgePrReviewSubmit).toHaveBeenCalledWith(
      REPO,
      expect.objectContaining({
        number: 7,
        comments: [
          {
            path: shown.path,
            line: shown.line,
            side: shown.side,
            body: shown.body,
          },
        ],
      }),
      "origin",
    );
    // Only what was sent clears, named by id and body.
    expect(clearDrafts.mutateAsync).toHaveBeenCalledTimes(1);
    expect(clearDrafts.mutateAsync).toHaveBeenCalledWith({
      number: 7,
      shown: [{ id: "d1", body: "Rename this." }],
    });
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(summaryBox()).toHaveValue("");
  });

  it("a successful submit that sent no comments starts no clear", async () => {
    shownDrafts.list = NO_DRAFTS;
    vi.mocked(toast.success).mockClear();
    vi.mocked(forgePrReviewSubmit).mockResolvedValue({
      posted: 0,
      total: 0,
      verdictApplied: false,
    });
    const { user, onOpenChange } = mount();
    await user.type(summaryBox(), "Summary only");
    await user.click(submitButton());
    await waitFor(() => expect(closedCalls(onOpenChange)).toBe(1));
    expect(toast.success).toHaveBeenCalled();
    expect(clearDrafts.mutateAsync).not.toHaveBeenCalled();
  });

  it("a parent-side close under the prompt withdraws it", async () => {
    const { user } = mount();
    await user.type(summaryBox(), "Notes");
    await user.click(cancelButton());
    await screen.findByRole("dialog", { name: PROMPT });
    act(() => control.setOpen(false));
    expect(useConfirm.getState().request).toBeNull();
    await waitFor(() => expect(promptDialog()).toBeNull());
  });
});

describe("own send (AC-S4)", () => {
  // Controls: drop `readOnly={locked}`; first failure: the readonly assertion.
  // Drop `!locked &&` from isDirty; first failure: `ask` was called.
  it("from press to settle the summary is read-only, Cancel holds, and Escape neither asks nor closes", async () => {
    const run = deferredSubmit();
    const { user, onOpenChange } = mount();
    await user.type(summaryBox(), "Sent");
    await user.click(submitButton());
    await waitFor(() => expect(forgePrReviewSubmit).toHaveBeenCalled());
    const ask = vi.spyOn(useConfirm.getState(), "ask");

    expect(summaryBox()).toHaveAttribute("readonly");
    await user.type(summaryBox(), " more");
    expect(summaryBox()).toHaveValue("Sent");
    expect(cancelButton()).toHaveAttribute("aria-disabled", "true");
    expect(cancelButton()).toHaveAccessibleDescription(ACT_PENDING_REASON);

    act(() => summaryBox().focus());
    await user.keyboard("{Escape}");
    await user.click(cancelButton());
    expect(ask).not.toHaveBeenCalled();
    expect(dialog()).not.toBeNull();
    expect(closedCalls(onOpenChange)).toBe(0);
    ask.mockRestore();

    await act(async () => run.finish());
    await waitFor(() => expect(dialog()).toBeNull());
    expect(closedCalls(onOpenChange)).toBe(1);
  });

  // A pin of the held state: dropping `setSending(true)` stays green in jsdom,
  // where the observer's pending flag is already read inside the click's act.
  it("holds straight after the press, before any wait", async () => {
    const run = deferredSubmit();
    const { user } = mount();
    await user.type(summaryBox(), "Sent");
    fireEvent.click(submitButton());
    expect(summaryBox()).toHaveAttribute("readonly");
    expect(cancelButton()).toHaveAttribute("aria-disabled", "true");
    await waitFor(() => expect(forgePrReviewSubmit).toHaveBeenCalled());
    await act(async () => run.finish());
    await waitFor(() => expect(dialog()).toBeNull());
  });

  // Pin: cannot go red in jsdom (observer pending lands in the same act).
  // Dropping `locked` from submitHeld stays green: the observer's pending and
  // the mutation-cache read both hold Submit before the second press.
  it("a second Submit press before the post settles posts once", async () => {
    const run = deferredSubmit();
    const { user } = mount();
    await user.type(summaryBox(), "Once");
    fireEvent.click(submitButton());
    fireEvent.click(submitButton());
    await waitFor(() => expect(forgePrReviewSubmit).toHaveBeenCalled());
    fireEvent.click(submitButton());
    expect(submitButton()).toHaveAttribute("aria-disabled", "true");
    expect(forgePrReviewSubmit).toHaveBeenCalledTimes(1);
    await act(async () => run.finish());
    await waitFor(() => expect(dialog()).toBeNull());
    expect(forgePrReviewSubmit).toHaveBeenCalledTimes(1);
  });
});

const entity = {
  /** The host's open flag as last rendered. */
  open: false,
  setNumber: (_n: number) => undefined as void,
  setOpen: (_o: boolean) => undefined as void,
  setVisible: (_v: boolean) => undefined as void,
  setShown: (_s: boolean) => undefined as void,
};

// RemotePrView's wiring: one open flag for every pull request, closed by a
// switch, and the dialog keyed per pull request (jsdom can't stage the switch
// through RemotePrView itself). `shown` stands in for RemotePrView's pane
// returns that render no dialog: the element goes, the open flag stays.
function EntityView() {
  const [number, setNumber] = useState(7);
  const [open, setOpen] = useState(true);
  const [shown, setShown] = useState(true);
  entity.setShown = setShown;
  const entityKey = `${REPO}#origin#${number}`;
  const [lastEntity, setLastEntity] = useState(entityKey);
  if (entityKey !== lastEntity) {
    setLastEntity(entityKey);
    setOpen(false);
  }
  entity.setNumber = setNumber;
  entity.setOpen = setOpen;
  entity.open = open;
  const onOpenChange = useEntityOpenChange(entityKey, setOpen);
  if (!shown) return null;
  return (
    <SubmitReviewDialog
      key={entityKey}
      repoPath={REPO}
      number={number}
      open={open}
      onOpenChange={onOpenChange}
      caps={{ canApprove: true, canRequestChanges: true }}
      remoteLabel="Bitbucket"
      prNoun="pull request"
      lens="origin"
    />
  );
}

// The view sits inside a real repo tab panel, as RemotePrView sits inside the
// repository tab's, so a hide runs the effect cleanups of the hook's owner too.
function EntityHost() {
  const [visible, setVisible] = useState(true);
  entity.setVisible = setVisible;
  return (
    <TabPanel active={visible}>
      <EntityView />
    </TabPanel>
  );
}

function mountEntityHost() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <EntityHost />
      <ConfirmDialogHost />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

describe("a post that settles after a PR switch (AC-A2)", () => {
  // Control: drop `live.current === entityKey` from useEntityOpenChange (set
  // unconditionally); red: `entity.open` for B.
  it("leaves the next pull request's open dialog and its summary alone", async () => {
    vi.mocked(toast.success).mockClear();
    const run = deferredSubmit();
    const user = mountEntityHost();
    await user.type(summaryBox(), "A's review");
    await user.click(submitButton());
    await waitFor(() => expect(forgePrReviewSubmit).toHaveBeenCalled());

    act(() => entity.setNumber(8));
    await waitFor(() => expect(dialog()).toBeNull());
    act(() => entity.setOpen(true));
    await waitFor(() => expect(dialog()).not.toBeNull());
    await user.type(summaryBox(), "B's summary");

    await act(async () => run.finish());
    // A's success close runs just before its toast.
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(entity.open).toBe(true);
    expect(dialog()).not.toBeNull();
    expect(summaryBox()).toHaveValue("B's summary");
    expect(promptDialog()).toBeNull();
  });

  // The reopened dialog is PR 7's again, so the entity key alone can't tell it
  // from the one that sent the post. Submit there holds on the pending post;
  // the summary box stays editable.
  it("leaves a dialog reopened on the same pull request after a switch away and back alone", async () => {
    vi.mocked(toast.success).mockClear();
    const run = deferredSubmit();
    const user = mountEntityHost();
    await user.type(summaryBox(), "First review");
    await user.click(submitButton());
    await waitFor(() => expect(forgePrReviewSubmit).toHaveBeenCalled());

    act(() => entity.setNumber(8));
    await waitFor(() => expect(dialog()).toBeNull());
    act(() => entity.setNumber(7));
    act(() => entity.setOpen(true));
    await waitFor(() => expect(dialog()).not.toBeNull());
    await user.type(summaryBox(), "Second summary");

    await act(async () => run.finish());
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(entity.open).toBe(true);
    expect(dialog()).not.toBeNull();
    expect(summaryBox()).toHaveValue("Second summary");
    expect(promptDialog()).toBeNull();
  });

  // The new instance mounts while hidden, so it is recorded only at the reveal.
  it("leaves a dialog reopened on the same pull request alone after a switch away and back made while the tab was hidden", async () => {
    vi.mocked(toast.success).mockClear();
    const run = deferredSubmit();
    const user = mountEntityHost();
    await user.type(summaryBox(), "First review");
    await user.click(submitButton());
    await waitFor(() => expect(forgePrReviewSubmit).toHaveBeenCalled());

    act(() => entity.setVisible(false));
    act(() => entity.setNumber(8));
    // Written during render: the hidden subtree rendered the switch, so the
    // sender is gone before the reveal rather than kept by a folded 7 -> 7.
    expect(entity.open).toBe(false);
    act(() => entity.setNumber(7));
    act(() => entity.setVisible(true));
    act(() => entity.setOpen(true));
    await waitFor(() => expect(dialog()).not.toBeNull());
    await user.type(summaryBox(), "Second summary");

    await act(async () => run.finish());
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(entity.open).toBe(true);
    expect(dialog()).not.toBeNull();
    expect(summaryBox()).toHaveValue("Second summary");
    expect(promptDialog()).toBeNull();
  });

  // Pin: the instance that sent is still the one reopened, so its own success
  // closes it. A token minted per open instead of per instance turns it red.
  it("closes the same instance closed parent-side and reopened while its post runs", async () => {
    vi.mocked(toast.success).mockClear();
    const run = deferredSubmit();
    const user = mountEntityHost();
    await user.type(summaryBox(), "Sent text");
    await user.click(submitButton());
    await waitFor(() => expect(forgePrReviewSubmit).toHaveBeenCalled());

    act(() => entity.setOpen(false));
    await waitFor(() => expect(dialog()).toBeNull());
    act(() => entity.setOpen(true));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(summaryBox()).toHaveAttribute("readonly");
    expect(summaryBox()).toHaveValue("Sent text");

    await act(async () => run.finish());
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(entity.open).toBe(false);
    await waitFor(() => expect(dialog()).toBeNull());
  });

  // Control: `!==` for `===` in useEntityOpenChange; red: the dialog-closed
  // waitFor.
  it("a same-PR success still closes and resets", async () => {
    vi.mocked(forgePrReviewSubmit).mockResolvedValue({
      posted: 1,
      total: 1,
      verdictApplied: false,
    });
    const user = mountEntityHost();
    await user.type(summaryBox(), "Same PR");
    await user.click(submitButton());
    await waitFor(() => expect(dialog()).toBeNull());
    act(() => entity.setOpen(true));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(summaryBox()).toHaveValue("");
  });

  // A tab hide runs the effect cleanups of the dialog and of the hook's owner
  // while the same dialog stays open. Controls: gate closeAfterPost's
  // `onOpenChange(false)` on `mounted.current` in place of the instance record,
  // and drop the entity check; or make useEntityOpenChange return early once its
  // owner's effect cleanup ran.
  // Red for both: `entity.open` after the show.
  it("a same-PR success that settles while the tab is hidden still closes and resets", async () => {
    vi.mocked(toast.success).mockClear();
    const run = deferredSubmit();
    const user = mountEntityHost();
    await user.type(summaryBox(), "Hidden settle");
    await user.click(submitButton());
    await waitFor(() => expect(forgePrReviewSubmit).toHaveBeenCalled());

    act(() => entity.setVisible(false));
    await act(async () => run.finish());
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    act(() => entity.setVisible(true));
    expect(entity.open).toBe(false);
    await waitFor(() => expect(dialog()).toBeNull());

    act(() => entity.setOpen(true));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(summaryBox()).toHaveValue("");
  });
});

// RemotePrView's pane returns (loading, offline, error, conflict takeover) render
// no dialog while the key and the open flag stay as they were.
describe("a same-pull-request remount", () => {
  it("leaves the dialog shown again before the post settles open with its summary", async () => {
    vi.mocked(toast.success).mockClear();
    const run = deferredSubmit();
    const user = mountEntityHost();
    await user.type(summaryBox(), "First review");
    await user.click(submitButton());
    await waitFor(() => expect(forgePrReviewSubmit).toHaveBeenCalled());

    act(() => entity.setShown(false));
    await waitFor(() => expect(dialog()).toBeNull());
    act(() => entity.setShown(true));
    await waitFor(() => expect(dialog()).not.toBeNull());
    expect(summaryBox()).toHaveValue("");
    await user.type(summaryBox(), "Second summary");

    await act(async () => run.finish());
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(entity.open).toBe(true);
    expect(dialog()).not.toBeNull();
    expect(summaryBox()).toHaveValue("Second summary");
    expect(promptDialog()).toBeNull();
  });

  it("closes the host's flag when the post settles while no dialog is shown", async () => {
    vi.mocked(toast.success).mockClear();
    const run = deferredSubmit();
    const user = mountEntityHost();
    await user.type(summaryBox(), "First review");
    await user.click(submitButton());
    await waitFor(() => expect(forgePrReviewSubmit).toHaveBeenCalled());

    act(() => entity.setShown(false));
    await waitFor(() => expect(dialog()).toBeNull());
    await act(async () => run.finish());
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(entity.open).toBe(false);
    act(() => entity.setShown(true));
    expect(dialog()).toBeNull();
  });

  // Control: record `shownInstance` during render in place of the layout
  // effect; red: `entity.open` after the hidden settle.
  it("an instance mounted while its tab is hidden is not the one shown", async () => {
    vi.mocked(toast.success).mockClear();
    const run = deferredSubmit();
    const user = mountEntityHost();
    await user.type(summaryBox(), "First review");
    await user.click(submitButton());
    await waitFor(() => expect(forgePrReviewSubmit).toHaveBeenCalled());

    act(() => entity.setVisible(false));
    act(() => entity.setShown(false));
    // A new instance mounts hidden while the host's flag stays set.
    act(() => entity.setShown(true));
    expect(entity.open).toBe(true);
    await act(async () => run.finish());
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(entity.open).toBe(false);
  });
});
