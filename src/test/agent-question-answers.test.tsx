// What a card with several questions marks, sends and keeps.
import "./fixtures/agent/composer-mocks";
import {
  act,
  fireEvent,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PageEvent, Request } from "@/features/agent/contract";
import { forgetPressesForTests } from "@/features/agent/requests/presses";
import {
  answer,
  box,
  drawComposer,
  flush,
  happens,
  refuse,
  resetComposer,
  sent,
  show,
} from "./fixtures/agent/composer-harness";
import { running, session } from "./fixtures/agent/composer-sessions";
import { question, subQuestion } from "./fixtures/agent/session-turns";
import { channelOf } from "./fixtures/agent/store-harness";

beforeEach(resetComposer);
afterEach(() => void vi.useRealTimers());

const asked = (...requests: Request[]) =>
  session("a", { phase: "waiting", turns: [running("t1")], requests });

const TWO = question("q", [subQuestion("format"), subQuestion("columns")]);
const draw = (...requests: Request[]) =>
  drawComposer([asked(...requests)], { withCards: true });
const group = (name: RegExp) =>
  within(screen.getByRole("radiogroup", { name })).getAllByRole("radio");
const isOn = (one: HTMLElement) => one.getAttribute("aria-checked") === "true";
const format = () => group(/Which format/).map(isOn);
const field = (name = /own answer to “Which format/) =>
  screen.getByRole<HTMLInputElement>("textbox", { name });
/** From the keyboard, a while after the last press elsewhere. */
const press = (one: HTMLElement) =>
  act(async () => {
    forgetPressesForTests();
    fireEvent.click(one, { detail: 0 });
    await flush();
  });
const pick = (at: number) => press(group(/Which format/)[at]);
const submit = () =>
  press(screen.getByRole("button", { name: /^Send answer/ }));
const said = () =>
  sent("replyToRequest").map(([, , reply]) => {
    const { answers } = reply as {
      answers: { labels: string[]; text?: string }[];
    };
    return answers.map(({ labels, text }) => [labels, text]);
  });

describe("own words beside options", () => {
  it("aren't sent once an option is picked after them, and say so", async () => {
    const { user } = await draw(TWO);
    await user.type(field(), "XML");
    expect(format()).toEqual([false, false, false]);
    expect(field()).not.toHaveAccessibleDescription();
    await pick(0);
    expect(format()).toEqual([true, false, false]);
    expect(field()).toHaveValue("XML");
    expect(field()).toHaveAccessibleDescription(
      "Not sent while an option is picked. Type here to use this instead.",
    );
    await submit();
    expect(said()[0][0]).toEqual([["First"], undefined]);
  });

  it("are the answer again with the next character", async () => {
    const { user } = await draw(TWO);
    await user.type(field(), "XM");
    await pick(0);
    await user.type(field(), "L");
    expect(format()).toEqual([false, false, false]);
    expect(field()).not.toHaveAccessibleDescription();
    await submit();
    expect(said()[0][0]).toEqual([[], "XML"]);
  });

  it("go along with what is picked where several answers count", async () => {
    const { user } = await draw(
      question("q", [
        subQuestion("format", { multi: true }),
        subQuestion("columns"),
      ]),
    );
    await user.type(field(), "XML");
    await press(screen.getAllByRole("checkbox")[0]);
    expect(field()).not.toHaveAccessibleDescription();
    await submit();
    const [labels, text] = said()[0][0];
    expect(labels).toContain("First");
    expect(text).toBe("XML");
  });
});

describe("what was answered so far", () => {
  const closed = (by: "user" | "agent") =>
    ({ kind: "requestClosed", requestId: "q", by }) as const;
  const reopened: PageEvent = { kind: "requestOpened", request: TWO };
  const answered = async () => {
    const drawn = await draw(TWO);
    await drawn.user.type(field(), "XML, one file per month");
    await press(group(/Which columns/)[0]);
    return drawn;
  };
  const stands = () => {
    expect(field()).toHaveValue("XML, one file per month");
    expect(format()).toEqual([false, false, false]);
    expect(group(/Which columns/).map(isOn)).toEqual([true, false, false]);
  };
  const isFresh = () => {
    expect(field()).toHaveValue("");
    expect(format()).toEqual([false, true, false]);
  };

  it("stands there after a visit to another session", async () => {
    await answered();
    await show(session("b"));
    expect(box()).toBeVisible();
    await show(asked(TWO));
    stands();
  });

  it("comes back with a request whose answer failed", async () => {
    await answered();
    await submit();
    await happens("a", closed("user"));
    expect(screen.queryByRole("radiogroup")).toBeNull();
    await refuse("replyToRequest");
    await happens("a", reopened);
    stands();
  });

  it("comes back when the request does before the failure is told", async () => {
    await answered();
    await submit();
    await happens("a", closed("user"), reopened);
    await refuse("replyToRequest");
    stands();
  });

  it.each([
    ["the agent closed", async () => happens("a", closed("agent"))],
    [
      "was answered",
      async () => {
        await submit();
        await happens("a", closed("user"));
        await answer("replyToRequest", "sent");
      },
    ],
    [
      "was answered, told in the other order",
      async () => {
        await submit();
        await answer("replyToRequest", "sent");
        stands();
        await happens("a", closed("user"));
      },
    ],
    [
      "failed once and closed with its turn",
      async () => {
        await submit();
        await happens("a", closed("user"));
        await refuse("replyToRequest");
        await happens("a", {
          kind: "turnEnded",
          turnId: "t1",
          outcome: "failed",
          endedAt: 9,
        } as PageEvent);
      },
    ],
  ])("goes with a request that %s", async (_, end) => {
    await answered();
    await end();
    await happens("a", reopened);
    isFresh();
  });

  it("goes with a request that closed while nobody looked", async () => {
    await answered();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { useAgentStore } = await import("@/features/agent/store");
    act(() => useAgentStore.getState().setActive(null));
    act(() => void vi.advanceTimersByTime(15_000));
    vi.useRealTimers();
    expect(useAgentStore.getState().open.a).toBeUndefined();
    await act(async () => {
      useAgentStore.getState().setActive("a");
      await flush();
      await channelOf("a").open(asked());
      await flush();
    });
    await happens("a", reopened);
    isFresh();
  });

  // Last: from here on an import is another copy of the page.
  it("stands there after the page was loaded again", async () => {
    await answered();
    vi.resetModules();
    const again = await import("@/features/agent/requests/answers");
    const { result } = renderHook(() => again.useKeptPicks("a", "q"));
    expect(result.current).toMatchObject([
      { labels: [], text: "XML, one file per month" },
      { labels: ["First"] },
    ]);
    // It opens without that request.
    act(() => again.prunePicks("a", []));
    expect(sessionStorage.getItem("gd-agent-picks")).not.toContain("XML");
  });

  it.each(["{", "null", '{"a":{"q":[{"labels":3}]}}', '{"a":null}'])(
    "reads nothing from what it can't: %s",
    async (stored) => {
      sessionStorage.setItem("gd-agent-picks", stored);
      vi.resetModules();
      const again = await import("@/features/agent/requests/answers");
      const { result } = renderHook(() => again.useKeptPicks("a", "q"));
      expect(result.current).toBeUndefined();
    },
  );
});
