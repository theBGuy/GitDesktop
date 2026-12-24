// A request that is answered in the command palette.
import "./fixtures/agent/composer-mocks";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Request } from "@/features/agent/contract";
import { JUST_MOVED } from "@/features/agent/requests/card";
import {
  isPalettePick,
  onPaletteOpen,
} from "@/features/agent/requests/palette";
import { forgetPressesForTests } from "@/features/agent/requests/presses";
import { useAgentStore } from "@/features/agent/store";
import {
  CommandPalette,
  type PaletteOpener,
} from "@/features/shortcuts/CommandPalette";
import { dispatchShortcut } from "@/lib/hotkeys/dispatch-shortcut";
import { composerClient } from "./fixtures/agent/composer-client";
import {
  drawComposer,
  flush,
  notice,
  resetComposer,
  sent,
} from "./fixtures/agent/composer-harness";
import {
  approval,
  question,
  running,
  session,
} from "./fixtures/agent/composer-sessions";

beforeEach(resetComposer);

function Palette() {
  const [open, setOpen] = useState(false);
  const openerRef = useRef<PaletteOpener | null>(null);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Palette
      </button>
      <CommandPalette
        open={open}
        onOpenChange={setOpen}
        openerRef={openerRef}
      />
    </>
  );
}

const show = (...requests: Request[]) =>
  act(async () => {
    useAgentStore.setState(({ open }) => ({
      open: { ...open, s: { ...open.s, requests } },
    }));
    await flush();
  });

async function draw(...requests: Request[]) {
  const { user } = await drawComposer(
    [session("s", { phase: "waiting", turns: [running("t1")], requests })],
    { withCards: true },
  );
  render(
    <QueryClientProvider client={composerClient()}>
      <Palette />
    </QueryClientProvider>,
  );
  const openPalette = async () => {
    await user.click(screen.getByRole("button", { name: "Palette" }));
    return screen.findByRole("textbox", { name: "Search commands" });
  };
  return { user, openPalette };
}
const answers = () => sent("replyToRequest").map((args) => args.slice(1));
const LABELS = {
  once: /allow.*once/i,
  session: /allow.*session/i,
  decline: /decline/i,
};

describe("a pick in the command palette", () => {
  it.each([
    ["once", { type: "approve", optionId: "once" }],
    ["session", { type: "approve", optionId: "session" }],
    ["decline", { type: "decline" }],
  ] as const)(
    "answers by mouse and by key, right after its own press: %s",
    async (name, reply) => {
      const { user, openPalette } = await draw(approval({ id: "a" }));
      await openPalette();
      const picked = [...document.querySelectorAll('[role="dialog"] button')];
      const target = picked.find((one) =>
        LABELS[name].test(one.textContent ?? ""),
      );
      expect(target).toBeDefined();
      await user.click(target as Element);
      await act(flush);
      expect(answers()).toEqual([["a", reply]]);
      // Right after that answer, another request would take none.
      forgetPressesForTests();
      await show(approval({ id: "b" }));
      const field = await openPalette();
      await user.type(field, target?.querySelector("span")?.textContent ?? "");
      await user.keyboard("{Enter}");
      await act(flush);
      expect(answers()).toEqual([
        ["a", reply],
        ["b", reply],
      ]);
    },
  );

  it.each([
    ["another request", approval({ id: "a" })],
    ["a question", question()],
  ])("answers nothing when it opened over %s", async (_, before) => {
    const { user, openPalette } = await draw(before, approval({ id: "b" }));
    const field = await openPalette();
    await show(approval({ id: "b" }));
    await user.type(field, "Allow");
    await user.keyboard("{Enter}");
    await act(flush);
    expect(answers()).toEqual([]);
    expect(notice()).toContain(JUST_MOVED);
    // Opened again, it is meant for the one that stands there now.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await openPalette();
    await user.keyboard("Allow{Enter}");
    await act(flush);
    expect(answers()).toHaveLength(1);
  });

  it("answers the card that had the focus as it opened, and none without", async () => {
    const { user, openPalette } = await draw(
      approval({ id: "a" }),
      approval({ id: "b" }),
    );
    await openPalette();
    await user.keyboard("Allow{Enter}");
    await act(flush);
    expect(answers()).toEqual([]);
    expect(vi.mocked(toast.info).mock.lastCall).toEqual([
      "Two requests are open. Use the buttons on the card you mean.",
    ]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const cards = document.querySelectorAll<HTMLElement>(
      "[data-agent-request-card]",
    );
    act(() => cards[1].focus());
    act(() => screen.getByRole("button", { name: "Palette" }).click());
    const field = await screen.findByRole("textbox", {
      name: "Search commands",
    });
    await waitFor(() => expect(field).toHaveFocus());
    await user.keyboard("Allow{Enter}");
    await act(flush);
    expect(answers().map(([id]) => id)).toEqual(["b"]);
  });

  it("stays meant for the one it opened over when the focus leaves its field and comes back", async () => {
    const { user, openPalette } = await draw(approval({ id: "a" }));
    const field = await openPalette();
    await show(approval({ id: "b" }));
    act(() => {
      field.blur();
      field.focus();
    });
    await user.type(field, "Allow");
    await user.keyboard("{Enter}");
    await act(flush);
    expect(answers()).toEqual([]);
  });

  it("is told from a shortcut, and tells what had the focus before", async () => {
    const popup = document.body.appendChild(document.createElement("div"));
    popup.setAttribute("role", "dialog");
    popup.innerHTML = '<input aria-label="Search commands"><button>x</button>';
    const before = document.body.appendChild(document.createElement("button"));
    before.focus();
    const looked = vi.fn();
    onPaletteOpen(looked);
    popup.querySelector("input")?.focus();
    expect(looked.mock.calls).toEqual([[before]]);
    expect(isPalettePick()).toBe(false);
    popup.querySelector("button")?.click();
    expect(isPalettePick()).toBe(true);
    popup.remove();
    before.remove();
  });

  it("isn't what a shortcut's own key is, later on", async () => {
    const { user, openPalette } = await draw(approval({ id: "a" }));
    await openPalette();
    await user.keyboard("{Escape}");
    await show(approval({ id: "b" }));
    await act(async () => {
      dispatchShortcut("agent-allow-once");
      await flush();
    });
    expect(answers()).toHaveLength(1);
  });
});
