// The shared discard guard: a user close (Escape, the corner X, a backdrop
// press, the caller's Cancel) of a surface holding typed text asks first, and
// app-made closes never do. Each case's negative control is named beside it.
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  type DiscardGuard,
  type DiscardPrompt,
  discardPromptReturnsTo,
  useDiscardGuard,
  useTextBaseline,
} from "@/components/use-discard-guard";
import { useConfirm } from "@/lib/stores/confirm";
import { holdExitAnimations } from "./hold-exit-animations";

type DialogDetails = Parameters<DiscardGuard["onOpenChange"]>[1];

interface Controls {
  guard: DiscardGuard | null;
  setOpen: (open: boolean) => void;
}

/** A create dialog: opened from an outside button, seeded with `seed`. */
function Host({
  prompt = { kind: "draft" },
  seed = "",
  dirty,
  onOpenChange,
  onDiscard,
  onReason,
  onDetails,
  controls,
  sendingBody,
}: {
  prompt?: DiscardPrompt;
  seed?: string;
  /** Overrides the text compare: the latest render's value must win. */
  dirty?: boolean;
  onOpenChange: (open: boolean, details?: DialogDetails) => void;
  onDiscard?: () => void;
  onReason?: (reason: string) => void;
  /** Each Dialog event's details, after the guard handled them. */
  onDetails?: (details: DialogDetails) => void;
  controls?: Controls;
  sendingBody?: () => string | null;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const baseline = useTextBaseline<"body">();
  const guard = useDiscardGuard({
    open,
    isDirty: () => dirty ?? baseline.changed({ body: text }),
    prompt,
    onOpenChange: (next, details) => {
      onOpenChange(next, details);
      setOpen(next);
    },
    onDiscard,
    sendingBody,
  });
  useEffect(() => {
    if (!controls) return;
    controls.guard = guard;
    controls.setOpen = setOpen;
  });
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setText(seed);
          baseline.mark({ body: seed });
          setOpen(true);
        }}
      >
        Open
      </button>
      <Dialog
        open={open}
        onOpenChange={(next, details) => {
          onReason?.(details.reason);
          guard.onOpenChange(next, details);
          onDetails?.(details);
        }}
      >
        <DialogContent>
          <DialogTitle>New thing</DialogTitle>
          <textarea
            aria-label="Body"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <button type="button" onClick={guard.requestClose}>
            Cancel
          </button>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** A line composer: always "open", closed by its own Cancel. */
function Composer({ onClose }: { onClose: () => void }) {
  const [shown, setShown] = useState(true);
  const [text, setText] = useState("");
  const baseline = useTextBaseline<"body">();
  const guard = useDiscardGuard({
    open: true,
    isDirty: () => baseline.changed({ body: text }),
    prompt: { kind: "comment" },
    onOpenChange: (next) => {
      if (next) return;
      onClose();
      setShown(false);
    },
  });
  if (!shown) return <p>composer closed</p>;
  return (
    <div>
      <textarea
        aria-label="Comment"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <button type="button" onClick={guard.requestClose}>
        Cancel comment
      </button>
    </div>
  );
}

function wrap(children: ReactNode) {
  const client = new QueryClient();
  return (
    <QueryClientProvider client={client}>
      {children}
      <ConfirmDialogHost />
    </QueryClientProvider>
  );
}

function renderHost(props: Partial<Parameters<typeof Host>[0]> = {}) {
  const onOpenChange = vi.fn();
  const controls: Controls = { guard: null, setOpen: vi.fn() };
  const user = userEvent.setup();
  const view = render(
    wrap(<Host onOpenChange={onOpenChange} controls={controls} {...props} />),
  );
  return { user, onOpenChange, controls, view };
}

const hostDialog = () =>
  screen.queryByRole("dialog", { name: "New thing", hidden: true });
const promptDialog = () => screen.queryByRole("dialog", { name: /^Discard/ });
const body = () => screen.getByLabelText("Body") as HTMLTextAreaElement;
const closedWith = (spy: ReturnType<typeof vi.fn>) =>
  spy.mock.calls.filter(([open]) => open === false);

function overlay(): HTMLElement {
  const el = document.querySelector<HTMLElement>(
    '[data-slot="dialog-overlay"]',
  );
  if (el === null) throw new Error("no backdrop");
  return el;
}

async function openHost(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Open" }));
  await waitFor(() => expect(hostDialog()).not.toBeNull());
}

/** Each user close route of the host dialog. */
const ROUTES: {
  name: string;
  close: (user: ReturnType<typeof userEvent.setup>) => Promise<void>;
}[] = [
  {
    name: "Escape",
    close: async (user) => {
      act(() => body().focus());
      await user.keyboard("{Escape}");
    },
  },
  {
    name: "the corner X",
    close: (user) =>
      user.click(
        within(hostDialog() as HTMLElement).getByRole("button", {
          name: "Close",
          hidden: true,
        }),
      ),
  },
  { name: "a backdrop click", close: (user) => user.click(overlay()) },
  {
    name: "Cancel",
    close: (user) =>
      user.click(
        within(hostDialog() as HTMLElement).getByRole("button", {
          name: "Cancel",
          hidden: true,
        }),
      ),
  },
];

// A spy on `ask` rides every later state object (zustand copies the state
// on each set), so each test starts from the real one.
const realAsk = useConfirm.getState().ask;

beforeEach(() => {
  useConfirm.setState({ request: null, requestHold: null, ask: realAsk });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a clean surface", () => {
  it.each(ROUTES)("$name closes without asking", async ({ close }) => {
    const { user, onOpenChange } = renderHost({ seed: "Seeded title" });
    await openHost(user);
    const ask = vi.spyOn(useConfirm.getState(), "ask");
    await close(user);
    await waitFor(() => expect(hostDialog()).toBeNull());
    expect(closedWith(onOpenChange)).toHaveLength(1);
    expect(ask).not.toHaveBeenCalled();
  });
});

describe("a dirty surface", () => {
  // Control: drop `details.cancel()`; each dialog route's event reads
  // not cancelled (Cancel calls `requestClose` and carries no event).
  it.each(ROUTES)(
    "$name asks; Keep editing keeps the text, Discard draft closes",
    async ({ name, close }) => {
      const seen: DialogDetails[] = [];
      const { user, onOpenChange } = renderHost({
        onDetails: (d) => seen.push(d),
      });
      await openHost(user);
      await user.type(body(), "Half a thought");
      // A vetoed close never starts the dialog's exit, not even for a frame.
      const popup = hostDialog() as HTMLElement;
      let exited = false;
      const watch = new MutationObserver(() => {
        if (popup.hasAttribute("data-closed")) exited = true;
      });
      watch.observe(popup, { attributes: true });

      await close(user);
      await waitFor(() => expect(promptDialog()).not.toBeNull());
      watch.disconnect();
      expect(exited).toBe(false);
      expect(hostDialog()).not.toBeNull();
      expect(closedWith(onOpenChange)).toHaveLength(0);
      expect(seen).toHaveLength(name === "Cancel" ? 0 : 1);
      expect(seen.map((d) => d.isCanceled)).toEqual(seen.map(() => true));

      await user.click(
        within(promptDialog() as HTMLElement).getByRole("button", {
          name: "Keep editing",
        }),
      );
      await waitFor(() => expect(promptDialog()).toBeNull());
      expect(hostDialog()).not.toBeNull();
      expect(body().value).toBe("Half a thought");
      expect(closedWith(onOpenChange)).toHaveLength(0);

      await close(user);
      await waitFor(() => expect(promptDialog()).not.toBeNull());
      await user.click(
        within(promptDialog() as HTMLElement).getByRole("button", {
          name: "Discard draft",
        }),
      );
      await waitFor(() => expect(hostDialog()).toBeNull());
      expect(closedWith(onOpenChange)).toEqual([[false, undefined]]);
    },
  );

  it("an unchanged non-empty seed is clean; whitespace-only typing too", async () => {
    const { user, onOpenChange } = renderHost({ seed: "Seeded title" });
    await openHost(user);
    await user.type(body(), "   ");
    act(() => body().focus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(hostDialog()).toBeNull());
    expect(closedWith(onOpenChange)).toHaveLength(1);
  });

  it("a changed seed asks", async () => {
    const { user } = renderHost({ seed: "Seeded title" });
    await openHost(user);
    await user.type(body(), "!");
    act(() => body().focus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(promptDialog()).not.toBeNull());
  });
});

describe("prompt copy", () => {
  it.each([
    {
      prompt: { kind: "draft" } as DiscardPrompt,
      title: "Discard this draft?",
      text: "What you've entered here will be lost.",
      confirm: "Discard draft",
    },
    {
      prompt: {
        kind: "changes",
        body: "Your edits to this release will be lost.",
      } as DiscardPrompt,
      title: "Discard your changes?",
      text: "Your edits to this release will be lost.",
      confirm: "Discard changes",
    },
    {
      prompt: { kind: "comment" } as DiscardPrompt,
      title: "Discard this comment?",
      text: "What you've written will be lost.",
      confirm: "Discard comment",
    },
    // Control: restore the `changes`-only arm of the ask body; this row
    // fails at getByText(text).
    {
      prompt: {
        kind: "summary",
        body: "What you've written will be lost. Your pending comments stay in the review.",
      } as DiscardPrompt,
      title: "Discard this summary?",
      text: "What you've written will be lost. Your pending comments stay in the review.",
      confirm: "Discard summary",
    },
    {
      prompt: { kind: "summary", body: "" } as DiscardPrompt,
      title: "Discard this summary?",
      text: "What you've written will be lost.",
      confirm: "Discard summary",
    },
    // Control: drop the trim-empty fallback; these two rows fail at
    // getByText(text).
    {
      prompt: { kind: "changes", body: "" } as DiscardPrompt,
      title: "Discard your changes?",
      text: "What you've changed here will be lost.",
      confirm: "Discard changes",
    },
    {
      prompt: { kind: "changes", body: "  \n " } as DiscardPrompt,
      title: "Discard your changes?",
      text: "What you've changed here will be lost.",
      confirm: "Discard changes",
    },
  ])("$prompt.kind", async ({ prompt, title, text, confirm }) => {
    const { user } = renderHost({ prompt });
    await openHost(user);
    await user.type(body(), "x");
    await user.click(
      within(hostDialog() as HTMLElement).getByRole("button", {
        name: "Cancel",
      }),
    );
    const dialog = await screen.findByRole("dialog", { name: title });
    expect(within(dialog).getByText(text)).toBeInTheDocument();
    expect(
      within(dialog).getByRole("button", { name: confirm }),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole("button", { name: "Keep editing" }),
    ).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  // Control: drop `sending ??` from the ask body; the in-flight cases fail.
  it.each([
    {
      prompt: { kind: "draft" } as DiscardPrompt,
      idle: "What you've entered here will be lost.",
    },
    {
      prompt: {
        kind: "changes",
        body: "The release keeps its notes.",
      } as DiscardPrompt,
      idle: "The release keeps its notes.",
    },
  ])(
    "$prompt.kind: an in-flight body replaces the idle one",
    async ({ prompt, idle }) => {
      let sending: string | null = null;
      const { user } = renderHost({ prompt, sendingBody: () => sending });
      await openHost(user);
      await user.type(body(), "x");
      const cancel = () =>
        user.click(
          within(hostDialog() as HTMLElement).getByRole("button", {
            name: "Cancel",
            hidden: true,
          }),
        );
      await cancel();
      expect(
        within(
          await screen.findByRole("dialog", { name: /^Discard/ }),
        ).getByText(idle),
      ).toBeInTheDocument();
      act(() => useConfirm.getState().answer(false));
      await waitFor(() => expect(promptDialog()).toBeNull());

      sending = "It carries on.";
      await cancel();
      const asked = await screen.findByRole("dialog", { name: /^Discard/ });
      expect(within(asked).getByText("It carries on.")).toBeInTheDocument();
      expect(within(asked).queryByText(idle)).toBeNull();
    },
  );
});

describe("repeat closes", () => {
  // Control: drop the request-identity check in `ask`; Cancel twice asks
  // twice. (A second Escape is also vetoed by the any-prompt rule.)
  it.each([
    {
      name: "Escape twice",
      fire: () => {
        fireEvent.keyDown(body(), { key: "Escape" });
        fireEvent.keyDown(body(), { key: "Escape" });
      },
    },
    {
      name: "Cancel twice",
      fire: () => {
        const cancel = within(hostDialog() as HTMLElement).getByRole("button", {
          name: "Cancel",
          hidden: true,
        });
        cancel.click();
        cancel.click();
      },
    },
  ])("$name asks once", async ({ fire }) => {
    const { user } = renderHost();
    await openHost(user);
    await user.type(body(), "x");
    const ask = vi.spyOn(useConfirm.getState(), "ask");
    act(fire);
    expect(ask).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(promptDialog()).not.toBeNull());
  });

  // Control: drop `details.event.repeat ||`; the repeat asks.
  it("a held Escape's repeat is vetoed without asking", async () => {
    const { user, onOpenChange } = renderHost();
    await openHost(user);
    await user.type(body(), "x");
    const ask = vi.spyOn(useConfirm.getState(), "ask");
    let notPrevented = true;
    act(() => {
      notPrevented = fireEvent.keyDown(body(), { key: "Escape", repeat: true });
    });
    expect(notPrevented).toBe(false);
    expect(ask).not.toHaveBeenCalled();
    expect(hostDialog()).not.toBeNull();
    expect(closedWith(onOpenChange)).toHaveLength(0);
  });

  /** The host with "x" typed, under a prompt another caller asked. */
  async function underOtherPrompt() {
    const onReason = vi.fn();
    const { user, onOpenChange } = renderHost({ onReason });
    await openHost(user);
    await user.type(body(), "x");
    const answered = vi.fn();
    act(() => {
      void useConfirm
        .getState()
        .ask({
          title: "Other prompt",
          body: "Someone else's.",
          confirmLabel: "Go",
          scope: "app",
        })
        .then(answered);
    });
    await screen.findByRole("dialog", { name: "Other prompt" });
    const other = useConfirm.getState().request;
    expect(other).not.toBeNull();
    const ask = vi.spyOn(useConfirm.getState(), "ask");
    return { onReason, onOpenChange, answered, other, ask };
  }

  // Focus on nothing sends the key to the page, where only the layer opened
  // last answers it.
  it("an Escape on the page answers another caller's prompt, never the host under it", async () => {
    const { onReason, onOpenChange, answered, ask } = await underOtherPrompt();
    act(() => {
      (document.activeElement as HTMLElement | null)?.blur();
    });
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(answered).toHaveBeenCalledWith(false));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Other prompt", hidden: true }),
      ).toBeNull(),
    );
    expect(onReason).not.toHaveBeenCalled();
    expect(closedWith(onOpenChange)).toHaveLength(0);
    expect(hostDialog()).not.toBeNull();
    expect(body().value).toBe("x");
    expect(ask).not.toHaveBeenCalled();
    expect(useConfirm.getState().request).toBeNull();
  });

  // A press can beat the prompt's focus move, so the key lands in the host's
  // own field and reaches the host. Control: drop the
  // `useConfirm.getState().request !== null` arm; the host asks over the prompt.
  it("an Escape in the host's field while another caller's prompt is up never asks", async () => {
    const { onReason, onOpenChange, answered, other, ask } =
      await underOtherPrompt();
    let notPrevented = true;
    act(() => {
      notPrevented = fireEvent.keyDown(body(), { key: "Escape" });
    });
    expect(onReason.mock.calls).toEqual([["escape-key"]]);
    expect(notPrevented, "the close was vetoed").toBe(false);
    expect(ask).not.toHaveBeenCalled();
    expect(useConfirm.getState().request).toBe(other);
    expect(answered).not.toHaveBeenCalled();
    expect(closedWith(onOpenChange)).toHaveLength(0);
    expect(hostDialog()).not.toBeNull();
    expect(body().value).toBe("x");
  });
});

describe("the Escape veto", () => {
  it("leaves the native event default-prevented", async () => {
    const { user } = renderHost();
    await openHost(user);
    await user.type(body(), "x");
    let notPrevented = true;
    act(() => {
      notPrevented = fireEvent.keyDown(body(), { key: "Escape" });
    });
    expect(notPrevented).toBe(false);
    await waitFor(() => expect(promptDialog()).not.toBeNull());
  });
});

describe("app-made closes", () => {
  const none = () =>
    ({
      reason: "none",
      event: new Event("none"),
      cancel: vi.fn(),
    }) as unknown as DialogDetails;

  // Control: treat every reason as a user dismissal; this close asks.
  it("a non-user reason closes a dirty dialog without asking", async () => {
    const { user, onOpenChange, controls } = renderHost();
    await openHost(user);
    await user.type(body(), "x");
    const ask = vi.spyOn(useConfirm.getState(), "ask");
    const details = none();
    act(() => controls.guard?.onOpenChange(false, details));
    expect(onOpenChange).toHaveBeenLastCalledWith(false, details);
    await waitFor(() => expect(hostDialog()).toBeNull());
    expect(ask).not.toHaveBeenCalled();
  });

  // Control: drop the `!latest.current.open` arm from `requestClose`; the
  // Cancel asks for a dialog that is already closing.
  it("a Cancel after an app-made close does nothing", async () => {
    const { user, onOpenChange, controls } = renderHost();
    await openHost(user);
    await user.type(body(), "x");
    act(() => controls.setOpen(false));
    const ask = vi.spyOn(useConfirm.getState(), "ask");
    act(() => controls.guard?.requestClose());
    expect(ask).not.toHaveBeenCalled();
    expect(useConfirm.getState().request).toBeNull();
    expect(closedWith(onOpenChange)).toHaveLength(0);
  });

  it("an open passes straight through", async () => {
    const { onOpenChange, controls } = renderHost();
    const details = none();
    act(() => controls.guard?.onOpenChange(true, details));
    expect(onOpenChange).toHaveBeenLastCalledWith(true, details);
    await waitFor(() => expect(hostDialog()).not.toBeNull());
  });

  // Control: drop `withdraw()` from the open-edge layout effect; the prompt
  // stays up over a closed dialog.
  it("a host close while the prompt is up withdraws the prompt", async () => {
    const { user, controls } = renderHost();
    await openHost(user);
    await user.type(body(), "x");
    act(() => body().focus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(promptDialog()).not.toBeNull());
    act(() => controls.setOpen(false));
    expect(useConfirm.getState().request).toBeNull();
    await waitFor(() => expect(promptDialog()).toBeNull());
    await waitFor(() => expect(hostDialog()).toBeNull());
  });

  // Control: drop `withdraw()` from the unmount cleanup; the prompt outlives
  // its surface.
  it("an unmount while the prompt is up withdraws the prompt", async () => {
    function Toggle() {
      const [shown, setShown] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setShown(false)}>
            Unmount
          </button>
          {shown ? <Composer onClose={vi.fn()} /> : null}
        </>
      );
    }
    const user = userEvent.setup();
    render(wrap(<Toggle />));
    await user.type(screen.getByLabelText("Comment"), "x");
    await user.click(screen.getByRole("button", { name: "Cancel comment" }));
    await screen.findByRole("dialog", { name: "Discard this comment?" });
    act(() => {
      fireEvent.click(
        screen.getByRole("button", { name: "Unmount", hidden: true }),
      );
    });
    expect(useConfirm.getState().request).toBeNull();
    await waitFor(() => expect(promptDialog()).toBeNull());
  });
});

describe("a composer (requestClose with open: true)", () => {
  it("closes clean, asks dirty, and Discard closes", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    const { unmount } = render(wrap(<Composer onClose={onClose} />));
    await user.click(screen.getByRole("button", { name: "Cancel comment" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();

    render(wrap(<Composer onClose={onClose} />));
    await user.type(screen.getByLabelText("Comment"), "A note");
    await user.click(screen.getByRole("button", { name: "Cancel comment" }));
    const prompt = await screen.findByRole("dialog", {
      name: "Discard this comment?",
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    await user.click(
      within(prompt).getByRole("button", { name: "Discard comment" }),
    );
    await screen.findByText("composer closed");
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe("the latest render's callbacks", () => {
  // Control: read the options captured at mount instead of the latest; the
  // close honours the first render's clean answer.
  it("a dirty answer from a later render asks", async () => {
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    const view = render(
      wrap(<Host onOpenChange={onOpenChange} dirty={false} />),
    );
    await openHost(user);
    view.rerender(wrap(<Host onOpenChange={onOpenChange} dirty />));
    act(() => body().focus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(promptDialog()).not.toBeNull());
    expect(closedWith(onOpenChange)).toHaveLength(0);
  });
});

describe("focus and timing after Discard", () => {
  // Control: close the host at once on the answer instead of after the
  // prompt's close completes; focus is still on the prompt at the close.
  it("returns focus to the opener outside the dialog", async () => {
    // Where focus sits when the guard closes the dialog: the prompt has
    // already returned it into the dialog.
    let focusAtClose: Element | null = null;
    const onOpenChange = vi.fn((open: boolean) => {
      if (!open) focusAtClose = document.activeElement;
    });
    const user = userEvent.setup();
    render(
      wrap(
        <>
          <Popover>
            <PopoverTrigger render={<button type="button">Stage</button>} />
            <PopoverContent>Staged popup</PopoverContent>
          </Popover>
          <Host onOpenChange={onOpenChange} />
        </>,
      ),
    );
    // An earlier popup, so Base UI's previously-focused fallback has a
    // candidate other than the opener.
    await user.click(screen.getByRole("button", { name: "Stage" }));
    await screen.findByText("Staged popup");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByText("Staged popup")).toBeNull());

    const opener = screen.getByRole("button", { name: "Open" });
    await openHost(user);
    await user.type(body(), "x");
    await user.keyboard("{Escape}");
    const prompt = await screen.findByRole("dialog", {
      name: "Discard this draft?",
    });
    act(() =>
      within(prompt).getByRole("button", { name: "Discard draft" }).focus(),
    );
    const popup = hostDialog() as HTMLElement;
    await user.keyboard("{Enter}");
    await waitFor(() => expect(hostDialog()).toBeNull());
    expect(popup.contains(focusAtClose)).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  // Control: keep the timer alive on unmount; the stale close still fires.
  it("an unmount before the pending close lands cancels it", async () => {
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    const hostView = render(<Host onOpenChange={onOpenChange} />);
    render(wrap(null));
    await openHost(user);
    await user.type(body(), "x");
    await user.keyboard("{Escape}");
    await screen.findByRole("dialog", { name: "Discard this draft?" });
    const before = useConfirm.getState().closesCompleted;
    // Resolved from the store listener, so the unmount runs a microtask after
    // the completion: before the guard's one-task delay can fire.
    const completed = new Promise<void>((resolve) => {
      const stop = useConfirm.subscribe((s) => {
        if (s.closesCompleted === before) return;
        stop();
        resolve();
      });
    });
    act(() => useConfirm.getState().answer(true));
    await completed;
    hostView.unmount();
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(closedWith(onOpenChange)).toHaveLength(0);
  });

  // Control: drop the supersede arm (`s.request !== null`) from settle; the
  // dialog stays open after Discard.
  it("a prompt superseded during its exit still closes the dialog", async () => {
    const { user, onOpenChange } = renderHost();
    await openHost(user);
    await user.type(body(), "x");
    await user.keyboard("{Escape}");
    await screen.findByRole("dialog", { name: "Discard this draft?" });
    act(() => {
      useConfirm.getState().answer(true);
      void useConfirm.getState().ask({
        title: "Other prompt",
        body: "Someone else's.",
        confirmLabel: "Go",
        scope: "app",
      });
    });
    await waitFor(() => expect(hostDialog()).toBeNull());
    expect(closedWith(onOpenChange)).toEqual([[false, undefined]]);
    expect(
      screen.getByRole("dialog", { name: "Other prompt" }),
    ).toBeInTheDocument();
  });

  it("a user close while the discard is pending is vetoed without asking", async () => {
    const { user, controls } = renderHost();
    await openHost(user);
    await user.type(body(), "x");
    await user.keyboard("{Escape}");
    await screen.findByRole("dialog", { name: "Discard this draft?" });
    act(() => useConfirm.getState().answer(true));
    const ask = vi.spyOn(useConfirm.getState(), "ask");
    act(() => controls.guard?.requestClose());
    expect(ask).not.toHaveBeenCalled();
    await waitFor(() => expect(hostDialog()).toBeNull());
  });
});

describe("focus after Keep editing", () => {
  /** Runs `move` synchronously when the prompt's close completes, the way a
   *  modal host's focus manager takes focus back to its first control. */
  function onPromptClosed(move: () => void): () => boolean {
    let moved = false;
    const before = useConfirm.getState().closesCompleted;
    const stop = useConfirm.subscribe((s) => {
      if (s.closesCompleted === before) return;
      stop();
      move();
      moved = true;
    });
    return () => moved;
  }
  const cornerX = () =>
    within(hostDialog() as HTMLElement).getByRole("button", {
      name: "Close",
      hidden: true,
    });
  const keepEditing = (user: ReturnType<typeof userEvent.setup>) =>
    user.click(
      within(promptDialog() as HTMLElement).getByRole("button", {
        name: "Keep editing",
      }),
    );

  // Control: drop the `refocus.current = …` assignment in the answer's Keep
  // editing arm; focus stays on the corner X.
  it.each([
    {
      name: "Escape",
      start: async (user: ReturnType<typeof userEvent.setup>) => {
        act(() => body().focus());
        await user.keyboard("{Escape}");
      },
      target: () => body() as HTMLElement,
    },
    {
      name: "Cancel",
      start: async (user: ReturnType<typeof userEvent.setup>) => {
        await user.click(
          within(hostDialog() as HTMLElement).getByRole("button", {
            name: "Cancel",
            hidden: true,
          }),
        );
      },
      target: () =>
        within(hostDialog() as HTMLElement).getByRole("button", {
          name: "Cancel",
          hidden: true,
        }),
    },
  ])(
    "$name: focus returns over the host's own refocus",
    async ({ start, target }) => {
      const { user } = renderHost();
      await openHost(user);
      await user.type(body(), "Half a thought");
      await start(user);
      await waitFor(() => expect(promptDialog()).not.toBeNull());
      const stolen = onPromptClosed(() => cornerX().focus());
      await keepEditing(user);
      await waitFor(() => expect(promptDialog()).toBeNull());
      await waitFor(() => expect(stolen()).toBe(true));
      await waitFor(() => expect(document.activeElement).toBe(target()));
      expect(body().value).toBe("Half a thought");
    },
  );

  // Control: read `returnTo` off the focused element alone; it is a button of
  // the closing prompt, and focus stays on the corner X.
  it("asked again while the earlier prompt holds focus: focus returns to the field", async () => {
    const { user, controls } = renderHost();
    await openHost(user);
    await user.type(body(), "Half a thought");
    act(() => controls.guard?.requestClose());
    await waitFor(() =>
      expect(promptDialog()?.contains(document.activeElement)).toBe(true),
    );
    act(() => {
      controls.guard?.abandon();
      controls.guard?.requestClose();
    });
    expect(promptDialog()?.contains(document.activeElement)).toBe(true);
    const stolen = onPromptClosed(() => cornerX().focus());
    await keepEditing(user);
    await waitFor(() => expect(promptDialog()).toBeNull());
    await waitFor(() => expect(stolen()).toBe(true));
    await waitFor(() => expect(document.activeElement).toBe(body()));
  });

  // Control: make the rAF callback focus unconditionally (drop the lost-or-
  // in-dialog condition); focus is pulled back off the Open button.
  it("leaves focus the user moved outside the dialog", async () => {
    const { user } = renderHost();
    await openHost(user);
    await user.type(body(), "x");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(promptDialog()).not.toBeNull());
    const opener = screen.getByRole("button", { name: "Open", hidden: true });
    const moved = onPromptClosed(() => opener.focus());
    await keepEditing(user);
    await waitFor(() => expect(moved()).toBe(true));
    await act(() => new Promise((r) => requestAnimationFrame(() => r(null))));
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(document.activeElement).toBe(opener);
  });
});

describe("onDiscard", () => {
  // Control: call `onDiscard` after `onOpenChange(false)` in closeLater; first
  // failure: the log reads close before discard.
  it.each(ROUTES)(
    "$name: Discard draft runs it once, before the close and in the same task",
    async ({ close }) => {
      const log: string[] = [];
      const onDiscard = vi.fn(() => {
        log.push("discard");
        queueMicrotask(() => log.push("microtask"));
      });
      const onOpenChange = vi.fn((open: boolean) => {
        if (!open) log.push("close");
      });
      const { user } = renderHost({ onDiscard, onOpenChange });
      await openHost(user);
      await user.type(body(), "x");
      await close(user);
      await screen.findByRole("dialog", { name: "Discard this draft?" });
      await user.click(screen.getByRole("button", { name: "Discard draft" }));
      await waitFor(() => expect(hostDialog()).toBeNull());
      expect(onDiscard).toHaveBeenCalledTimes(1);
      expect(log).toEqual(["discard", "close", "microtask"]);
      expect(closedWith(onOpenChange)).toEqual([[false, undefined]]);
    },
  );

  // Control: call `onDiscard` from requestClose's clean arm; first failure:
  // the clean Cancel case sees one call.
  it.each(ROUTES)("$name on a clean form never runs it", async ({ close }) => {
    const onDiscard = vi.fn();
    const { user } = renderHost({ onDiscard, seed: "Seeded" });
    await openHost(user);
    await close(user);
    await waitFor(() => expect(hostDialog()).toBeNull());
    expect(onDiscard).not.toHaveBeenCalled();
  });

  // Control: drop closeLater's session check; first failure: one call.
  it("never runs for Keep editing, an app-made close or a host close while pending", async () => {
    const onDiscard = vi.fn();
    const { user, controls, onOpenChange } = renderHost({ onDiscard });
    await openHost(user);
    await user.type(body(), "x");
    await user.keyboard("{Escape}");
    await screen.findByRole("dialog", { name: "Discard this draft?" });
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(promptDialog()).toBeNull());
    expect(hostDialog()).not.toBeNull();
    // A confirmed discard whose session moves on before its close lands.
    await user.keyboard("{Escape}");
    await screen.findByRole("dialog", { name: "Discard this draft?" });
    act(() => useConfirm.getState().answer(true));
    // The answer's continuation has run (the close is pending) when the host
    // closes the dialog itself.
    await act(() => Promise.resolve());
    act(() => controls.setOpen(false));
    await waitFor(() => expect(hostDialog()).toBeNull());
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(onDiscard).not.toHaveBeenCalled();
    expect(closedWith(onOpenChange)).toHaveLength(0);
  });

  // Control: keep the timer alive on unmount; first failure: one call.
  it("never runs when the host unmounts before the pending close", async () => {
    const onDiscard = vi.fn();
    const user = userEvent.setup();
    const hostView = render(
      <Host onOpenChange={vi.fn()} onDiscard={onDiscard} />,
    );
    render(wrap(null));
    await openHost(user);
    await user.type(body(), "x");
    await user.keyboard("{Escape}");
    await screen.findByRole("dialog", { name: "Discard this draft?" });
    const before = useConfirm.getState().closesCompleted;
    const completed = new Promise<void>((resolve) => {
      const stop = useConfirm.subscribe((s) => {
        if (s.closesCompleted === before) return;
        stop();
        resolve();
      });
    });
    act(() => useConfirm.getState().answer(true));
    await completed;
    hostView.unmount();
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(onDiscard).not.toHaveBeenCalled();
  });
});

describe("useTextBaseline", () => {
  it("compares trimmed text against the marked seed", () => {
    const { result } = renderHook(() => useTextBaseline<"title" | "body">());
    const b = result.current;
    expect(b.changed({ title: "", body: "" })).toBe(false);
    expect(b.changed({ title: "  ", body: "\n" })).toBe(false);
    expect(b.changed({ title: "x", body: "" })).toBe(true);
    b.mark({ title: "Seed", body: "Long body" });
    expect(b.changed({ title: " Seed ", body: "Long body\n" })).toBe(false);
    expect(b.changed({ title: "Seed", body: "Long body!" })).toBe(true);
    expect(b.changed({ title: "", body: "Long body" })).toBe(true);
  });
});

describe("ConfirmDialog", () => {
  it("labels its dismiss button Cancel when no label is given", () => {
    render(
      <ConfirmDialog
        open
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
        title="Delete it?"
        body="Gone for good."
        confirmLabel="Delete"
      />,
    );
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });

  it("a shared prompt asked without a cancel label still says Cancel", async () => {
    render(wrap(null));
    act(() => {
      void useConfirm.getState().ask({
        title: "Plain prompt",
        body: "Body.",
        confirmLabel: "Go",
        scope: "app",
      });
    });
    const dialog = await screen.findByRole("dialog", { name: "Plain prompt" });
    expect(
      within(dialog).getByRole("button", { name: "Cancel" }),
    ).toBeInTheDocument();
  });

  // Control: render the host's copy from `request` alone; the closing prompt's
  // button reads Cancel and its title blanks.
  it("an answered prompt keeps its copy while it closes", async () => {
    render(wrap(null));
    act(() => {
      void useConfirm.getState().ask({
        title: "Discard this draft?",
        body: "Gone.",
        confirmLabel: "Discard draft",
        cancelLabel: "Keep editing",
        scope: "app",
      });
    });
    await screen.findByRole("dialog", { name: "Discard this draft?" });
    act(() => useConfirm.getState().answer(false));
    const closing = screen.getByRole("dialog", { hidden: true });
    expect(closing).toHaveAttribute("data-closed");
    expect(
      within(closing).getByRole("button", {
        name: "Keep editing",
        hidden: true,
      }),
    ).toBeInTheDocument();
    expect(
      within(closing).getByText("Discard this draft?"),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { hidden: true })).toBeNull(),
    );
  });

  // Control: render the hold from `requestHold` alone; the closing prompt's
  // hold line is gone.
  it("an answered held prompt keeps its hold line and held confirm while it closes", async () => {
    render(wrap(null));
    act(() => {
      void useConfirm.getState().ask({
        title: "Publish it?",
        body: "Body.",
        confirmLabel: "Publish",
        heldReason: "Checking the fork…",
        scope: "app",
      });
    });
    const dialog = await screen.findByRole("dialog", { name: "Publish it?" });
    const line = () =>
      [...dialog.querySelectorAll("[aria-live='polite']")].filter(
        (n) => n.textContent === "Checking the fork…",
      );
    expect(line()).toHaveLength(1);
    const confirm = within(dialog).getByRole("button", { name: /^Publish/ });
    expect(confirm).toHaveAttribute("aria-disabled", "true");
    act(() => useConfirm.getState().answer(false));
    expect(dialog).toHaveAttribute("data-closed");
    expect(useConfirm.getState().requestHold).toBeNull();
    expect(line()).toHaveLength(1);
    expect(
      within(dialog).getByRole("button", { name: /^Publish/, hidden: true }),
    ).toHaveAttribute("aria-disabled", "true");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { hidden: true })).toBeNull(),
    );
  });

  // Control: read holdOffline from `request?.` in the host; the closing
  // prompt's confirm is no longer aria-disabled.
  it("an answered offline-held prompt keeps its confirm held while it closes", async () => {
    onlineManager.setOnline(false);
    try {
      render(wrap(null));
      act(() => {
        void useConfirm.getState().ask({
          title: "Push it?",
          body: "Body.",
          confirmLabel: "Push",
          holdOffline: true,
          scope: "app",
        });
      });
      const dialog = await screen.findByRole("dialog", { name: "Push it?" });
      const confirm = () =>
        within(dialog).getByRole("button", { name: /^Push/, hidden: true });
      expect(confirm()).toHaveAttribute("aria-disabled", "true");
      act(() => useConfirm.getState().answer(false));
      expect(dialog).toHaveAttribute("data-closed");
      expect(confirm()).toHaveAttribute("aria-disabled", "true");
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { hidden: true })).toBeNull(),
      );
    } finally {
      onlineManager.setOnline(true);
    }
  });

  // Control: read the host's live offline hold during the exit too; the
  // reconnect enables the closing prompt's confirm.
  it("a reconnect during an offline-held prompt's exit leaves its confirm held", async () => {
    onlineManager.setOnline(false);
    try {
      render(wrap(null));
      act(() => {
        void useConfirm.getState().ask({
          title: "Push it?",
          body: "Body.",
          confirmLabel: "Push",
          holdOffline: true,
          scope: "app",
        });
      });
      const dialog = await screen.findByRole("dialog", { name: "Push it?" });
      const confirm = () =>
        within(dialog).getByRole("button", { name: /^Push/, hidden: true });
      expect(confirm()).toHaveAttribute("aria-disabled", "true");
      act(() => useConfirm.getState().answer(false));
      expect(dialog).toHaveAttribute("data-closed");
      act(() => onlineManager.setOnline(true));
      expect(confirm()).toHaveAttribute("aria-disabled", "true");
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { hidden: true })).toBeNull(),
      );
    } finally {
      onlineManager.setOnline(true);
    }
  });

  // Control: drop the repeat arm from ConfirmDialog's onOpenChange; the held
  // key dismisses the prompt it just opened.
  it("a held Escape's repeat leaves the prompt up; a fresh press dismisses", async () => {
    render(wrap(null));
    let answered: boolean | null = null;
    act(() => {
      void useConfirm
        .getState()
        .ask({
          title: "Plain prompt",
          body: "Body.",
          confirmLabel: "Go",
          scope: "app",
        })
        .then((ok) => {
          answered = ok;
        });
    });
    const dialog = await screen.findByRole("dialog", { name: "Plain prompt" });
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    act(() => cancel.focus());
    let notPrevented = true;
    act(() => {
      notPrevented = fireEvent.keyDown(cancel, { key: "Escape", repeat: true });
    });
    expect(notPrevented).toBe(false);
    expect(useConfirm.getState().request).not.toBeNull();
    act(() => {
      fireEvent.keyDown(cancel, { key: "Escape" });
    });
    await waitFor(() => expect(answered).toBe(false));
  });

  // Control: drop `onKeyDown={ignoreHeldEnter}` from the footer buttons; the
  // held key's repeat answers the prompt.
  it("a held Enter's repeat answers neither button; a fresh press does", async () => {
    render(wrap(null));
    let answered: boolean | null = null;
    act(() => {
      void useConfirm
        .getState()
        .ask({
          title: "Plain prompt",
          body: "Body.",
          confirmLabel: "Discard draft",
          cancelLabel: "Keep editing",
          scope: "app",
        })
        .then((ok) => {
          answered = ok;
        });
    });
    const dialog = await screen.findByRole("dialog", { name: "Plain prompt" });
    const keep = within(dialog).getByRole("button", { name: "Keep editing" });
    const discard = within(dialog).getByRole("button", {
      name: "Discard draft",
    });
    // A browser's Enter activation is the keydown's default action, which jsdom
    // never runs: the click below stands in for it on an unprevented keydown.
    for (const button of [keep, discard]) {
      act(() => button.focus());
      act(() => {
        if (fireEvent.keyDown(button, { key: "Enter", repeat: true }))
          fireEvent.click(button);
      });
      expect(useConfirm.getState().request).not.toBeNull();
      expect(answered).toBeNull();
    }
    act(() => keep.focus());
    await userEvent.setup().keyboard("{Enter}");
    await waitFor(() => expect(answered).toBe(false));
  });
});

describe("abandon", () => {
  const press = (name: string) =>
    fireEvent.click(
      within(promptDialog() as HTMLElement).getByRole("button", { name }),
    );
  async function asking() {
    const view = renderHost();
    await openHost(view.user);
    await view.user.type(body(), "Half a thought");
    act(() => view.controls.guard?.requestClose());
    await waitFor(() => expect(promptDialog()).not.toBeNull());
    return view;
  }
  /** Outlasts the task a confirmed discard closes in. */
  const later = () =>
    act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  async function expectAsksAgain({
    controls,
    onOpenChange,
  }: Awaited<ReturnType<typeof asking>>) {
    await later();
    expect(closedWith(onOpenChange)).toHaveLength(0);
    expect(body().value).toBe("Half a thought");
    act(() => controls.guard?.requestClose());
    await waitFor(() => expect(promptDialog()).not.toBeNull());
    press("Discard draft");
    await waitFor(() => expect(hostDialog()).toBeNull());
    expect(closedWith(onOpenChange)).toEqual([[false, undefined]]);
  }

  it("withdraws the live prompt, closes nothing, and asks again", async () => {
    const view = await asking();
    act(() => view.controls.guard?.abandon());
    expect(useConfirm.getState().request).toBeNull();
    await waitFor(() => expect(promptDialog()).toBeNull());
    await expectAsksAgain(view);
  });

  // Control: drop the session bump; the answer still closes.
  it("voids an answer given in the same task", async () => {
    const view = await asking();
    act(() => {
      useConfirm.getState().answer(true);
      view.controls.guard?.abandon();
    });
    await waitFor(() => expect(promptDialog()).toBeNull());
    await expectAsksAgain(view);
  });

  // Control: keep `pending`; requestClose stays blocked by the dropped answer.
  it("drops a confirmed discard whose prompt is still closing", async () => {
    const view = await asking();
    const exit = holdExitAnimations();
    press("Discard draft");
    await act(async () => undefined);
    act(() => view.controls.guard?.abandon());
    act(() => view.controls.guard?.requestClose());
    expect(useConfirm.getState().request).not.toBeNull();
    await act(async () => exit.release());
    await waitFor(() => expect(promptDialog()).not.toBeNull());
    press("Keep editing");
    await waitFor(() => expect(promptDialog()).toBeNull());
    await expectAsksAgain(view);
  });

  it("drops a confirmed discard whose prompt has closed, before its task runs", async () => {
    const view = await asking();
    const exit = holdExitAnimations();
    press("Discard draft");
    await act(async () => undefined);
    // The close is a task away once the store hears the prompt has gone.
    act(() => {
      useConfirm.getState().noteCloseCompleted();
      view.controls.guard?.abandon();
    });
    await act(async () => exit.release());
    await waitFor(() => expect(promptDialog()).toBeNull());
    await expectAsksAgain(view);
  });

  // Control: drop the reset in `abandon`; the request is swallowed.
  it("asks afresh in the same task, and the withdrawn prompt's late answer leaves that one up", async () => {
    const { controls, onOpenChange } = await asking();
    const first = useConfirm.getState().request;
    act(() => {
      controls.guard?.abandon();
      controls.guard?.requestClose();
    });
    const second = useConfirm.getState().request;
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    await later();
    expect(useConfirm.getState().request).toBe(second);
    expect(closedWith(onOpenChange)).toHaveLength(0);
    // The answer is still the guard's to take: another request asks nothing new.
    act(() => controls.guard?.requestClose());
    expect(useConfirm.getState().request).toBe(second);
    press("Discard draft");
    await waitFor(() => expect(hostDialog()).toBeNull());
    await later();
    expect(closedWith(onOpenChange)).toEqual([[false, undefined]]);
  });

  // Control: keep the entry until a close completes; none ever does.
  it("withdrawn before its popup drew, a prompt holds no focus", async () => {
    const { user, controls } = renderHost();
    await openHost(user);
    await user.type(body(), "Half a thought");
    let whileAsked: HTMLElement | null = null;
    act(() => {
      controls.guard?.requestClose();
      body().blur();
      whileAsked = discardPromptReturnsTo();
      controls.guard?.abandon();
      expect(document.activeElement).toBe(document.body);
      expect(discardPromptReturnsTo()).toBeNull();
    });
    expect(whileAsked).toBe(body());
    await later();
    expect(promptDialog()).toBeNull();
    act(() => (document.activeElement as HTMLElement).blur());
    expect(discardPromptReturnsTo()).toBeNull();
  });

  it("leaves another caller's prompt alone", async () => {
    const { user, controls, onOpenChange } = renderHost();
    await openHost(user);
    await user.type(body(), "Half a thought");
    let answered: boolean | null = null;
    act(() => {
      void useConfirm
        .getState()
        .ask({ title: "Other", body: "Body.", confirmLabel: "Go" })
        .then((ok) => {
          answered = ok;
        });
    });
    const other = useConfirm.getState().request;
    act(() => controls.guard?.abandon());
    await later();
    expect(useConfirm.getState().request).toBe(other);
    expect(answered).toBeNull();
    expect(closedWith(onOpenChange)).toHaveLength(0);
    act(() => useConfirm.getState().answer(false));
  });
});
