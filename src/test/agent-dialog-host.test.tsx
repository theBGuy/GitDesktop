// The host with a dialog of the test's own in place of the lazy body.
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Activity, createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import type { AgentDialogProps } from "@/features/agent/dialogs/AgentDialogs";
import { AgentDialogsHost } from "@/features/agent/dialogs/AgentDialogsHost";
import {
  type AgentDialog,
  closeAgentDialog,
  useAgentDialogs,
} from "@/features/agent/store/dialogs";
import { openAgentDialog } from "@/features/agent/store/prompt-closed";
import { useUiStore } from "@/lib/stores/ui";
import { REPO } from "./fixtures/agent/summaries";

/** Long, so that a close which a test sees counted is one that was reported. */
const bound = vi.hoisted(() => ({ ms: 60_000 }));
vi.mock("@/lib/focus-lost", async (original) => ({
  ...(await original<typeof import("@/lib/focus-lost")>()),
  get DIALOG_CLAIM_MS() {
    return bound.ms;
  },
}));

const seen: string[] = [];
vi.mock("@/features/agent/dialogs/AgentDialogs", () => ({
  AgentDialogs: ({ dialog, open, onClosed }: AgentDialogProps) => {
    seen.push(`${dialog.kind} ${open ? "open" : "closing"}`);
    // Like the rename dialog, it reports nothing.
    if (dialog.kind === "rename") return null;
    return (
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) closeAgentDialog(dialog);
        }}
        onOpenChangeComplete={(next) => {
          if (!next) onClosed();
        }}
      >
        <DialogContent>
          <DialogTitle className="pr-8">{dialog.kind}</DialogTitle>
          <DialogDescription>{dialog.id}</DialogDescription>
          <input aria-label="Text" />
        </DialogContent>
      </Dialog>
    );
  },
}));

const open = (kind: "keep" | "push" = "keep") =>
  act(() => openAgentDialog({ kind, id: "a", repoPath: REPO }, "Keep"));
const closes = () => useAgentDialogs.getState().closes;
const shown = () => useAgentDialogs.getState().dialog;

beforeEach(() => {
  bound.ms = 60_000;
  seen.length = 0;
  useUiStore.setState({ repoPath: REPO });
  useAgentDialogs.setState({ dialog: null, isSubmitting: false, closes: 0 });
});

describe("the dialogs' host", () => {
  it("reports the close of a dialog", async () => {
    render(<AgentDialogsHost />);
    await open();
    const dialog = await screen.findByRole("dialog", { name: "keep" });
    expect(closes()).toBe(0);
    await userEvent.keyboard("{Escape}");
    expect(shown()).toBeNull();
    await waitFor(() => expect(closes()).toBe(1));
    expect(seen).toContain("keep closing");
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(closes()).toBe(1);
  });

  it("starts every opening afresh", async () => {
    render(<AgentDialogsHost />);
    await open();
    await userEvent.type(await screen.findByLabelText("Text"), "typed");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(closes()).toBe(1));
    await open("push");
    await screen.findByRole("dialog", { name: "push" });
    expect(screen.getByLabelText("Text")).toHaveValue("");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(closes()).toBe(2));
  });

  it("counts a close that nothing reports after a while", async () => {
    bound.ms = 30;
    render(<AgentDialogsHost />);
    const rename: AgentDialog = {
      kind: "rename",
      id: "a",
      repoPath: REPO,
      branch: "fix/cart",
    };
    const opening = await act(() => openAgentDialog(rename, null));
    await waitFor(() => expect(seen).toContain("rename open"));
    act(() => closeAgentDialog(opening as AgentDialog));
    expect(seen.at(-1)).toBe("rename closing");
    expect(closes()).toBe(0);
    await waitFor(() => expect(closes()).toBe(1));
  });

  it("gives its dialog up when it goes, and keeps it while it is only hidden", async () => {
    // The user guide hides the whole repository view this way.
    const view = (mode: "visible" | "hidden") =>
      createElement(Activity, { mode, children: <AgentDialogsHost /> });
    const { rerender, unmount } = render(view("visible"));
    await open();
    await screen.findByRole("dialog", { name: "keep" });
    rerender(view("hidden"));
    expect(shown()).not.toBeNull();
    rerender(view("visible"));
    expect(shown()).not.toBeNull();
    unmount();
    expect(shown()).toBeNull();
  });
});
