// No way into a session starts it looser than the page says.
import "./fixtures/agent/composer-mocks";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { forModel, notesFor } from "@/features/agent/composer/start-choices";
import { useStart } from "@/features/agent/composer/use-start";
import type { NewSession, Permission } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { start } from "@/features/agent/store/actions";
import { openNewSession, openOnIssue } from "@/features/agent/store/entry";
import { composerClient } from "./fixtures/agent/composer-client";
import {
  draftOf,
  flush,
  NEW,
  resetComposer,
} from "./fixtures/agent/composer-harness";
import { able } from "./fixtures/agent/composer-sessions";
import { callsOf, fake } from "./fixtures/agent/store-harness";
import { REPO } from "./fixtures/agent/summaries";

/** Strictest first. */
const LEVELS: Permission[] = ["askAll", "editFreely", "auto", "full"];
/** Everything an agent could offer. */
const OFFERS = Array.from({ length: 15 }, (_, bits) =>
  LEVELS.filter((_level, at) => Math.floor((bits + 1) / 2 ** at) % 2 === 1),
);
const ISSUE = { title: "Totals", body: "Off by one", ref: "#3" };
const ARM = { agent: "codex" as const, model: "", effort: "" };

const ENTRIES: [string, () => void][] = [
  ["New", () => openNewSession(REPO)],
  ["Plan a task", () => openNewSession(REPO, { start: { access: "plan" } })],
  [
    "Research a topic",
    () => openNewSession(REPO, { start: { access: "research" } }),
  ],
  ["Plan on an issue", () => openOnIssue(REPO, ISSUE, "plan")],
  ["Solve on an issue", () => openOnIssue(REPO, ISSUE, "solve")],
];

beforeEach(resetComposer);

function form() {
  const client = composerClient();
  return renderHook(() => useStart(REPO), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

/** Starts with these choices and answers what the backend got, one per agent. */
async function starts(choices: Parameters<typeof start>[1], count: number) {
  void start(REPO, choices);
  for (let at = 0; at < count; at++)
    await callsOf("createSession")[at].resolve(`new-${at}`);
  return callsOf("createSession").map(
    ({ args }) => (args[0] as NewSession).permission,
  );
}

it.each<[string, () => void]>([
  ["Plan a task", () => openNewSession(REPO, { start: { access: "plan" } })],
  [
    "Research a topic",
    () => openNewSession(REPO, { start: { access: "research" } }),
  ],
  ["Plan on an issue", () => openOnIssue(REPO, ISSUE, "plan")],
])("“Never asks” doesn't come back at Edit after %s", async (_, enter) => {
  const never = { permission: "full" as const };
  // What the user typed stays, and the picks with it.
  useAgentStore.getState().setDraft(NEW, {
    text: "Mine",
    start: { access: "edit", ...never, compareWith: [{ ...ARM, ...never }] },
  });
  enter();
  const { result } = form();
  await act(flush);
  act(() => result.current.pick({ access: "edit" }));
  await act(flush);
  expect(result.current.choices.permission).toBe("editFreely");
  expect(result.current.choices.compareWith?.[0].permission).toBe("editFreely");
  // A level that isn't left takes nothing away.
  act(() => result.current.pick(never));
  openNewSession(REPO, { start: { access: "edit" } });
  expect(draftOf(NEW)?.start?.permission).toBe("full");
});

describe.each(ENTRIES)("%s", (_name, enter) => {
  it("names no permission", () => {
    enter();
    expect(draftOf(NEW)?.start ?? {}).not.toHaveProperty("permission");
  });

  it.each([undefined, ...LEVELS])(
    "starts at what is shown with %s picked, whatever the agent offers",
    async (picked) => {
      for (const offered of OFFERS) {
        await resetComposer();
        fake.answers.agentCapabilities = able({ permissions: offered });
        useAgentStore.getState().setDraft(NEW, {
          text: "Do it",
          start: { ...(picked && { permission: picked }), compareWith: [ARM] },
        });
        enter();
        const { result, unmount } = form();
        await act(flush);
        const { choices } = result.current;
        const edits = choices.access === "edit";
        const wanted =
          picked === undefined || (picked === "full" && !edits)
            ? "editFreely"
            : picked;
        const fits = LEVELS.slice(0, LEVELS.indexOf(wanted) + 1).findLast(
          (one) => offered.includes(one),
        );
        const about = `${picked} of ${offered}`;
        // Nothing as strict on offer: Start waits, and no level is picked for the user.
        const isHeld = edits && fits === undefined;
        expect(result.current.holdWith([]) !== null, about).toBe(isHeld);
        if (!isHeld) {
          const shown = [choices, ...(choices.compareWith ?? [])].map(
            ({ permission }) => permission,
          );
          // A session that only reads keeps the pick for later.
          for (const one of shown)
            expect(one, about).toBe(edits ? fits : wanted);
          let sent: Permission[] = [];
          await act(async () => {
            sent = await starts(choices, shown.length);
          });
          expect(sent, about).toEqual(shown);
        }
        unmount();
      }
    },
  );
});

describe("a model that Auto isn't offered for", () => {
  const CANT = "Auto isn't offered for this model.";
  const offer = able({
    permissions: LEVELS,
    autoModels: ["default", "claude-opus-5-6"],
    notes: [
      { feature: "auto", text: "Your settings count." },
      { feature: "askAll", text: "Kept." },
    ],
  });

  // The same rows as the engine's own test of `model_takes_auto`.
  it.each([
    ["", true],
    ["default", true],
    ["claude-opus-5-6", true],
    [" claude-opus-5-6 ", true],
    ["haiku", false],
    ["old", false],
    ["unlisted", false],
  ])("is told by its name: “%s”", (model, takes) => {
    const said = forModel(offer, model);
    expect(said.permissions.includes("auto")).toBe(takes);
    if (takes) expect(said).toBe(offer);
    else expect(notesFor(said, "auto")).toEqual([CANT]);
    expect(notesFor(said, "askAll")).toEqual(["Kept."]);
  });

  it("is none where the agent names no models", () => {
    const every = able({ permissions: LEVELS });
    expect(forModel(every, "haiku")).toBe(every);
  });

  it("starts at the stricter level, and the pick comes back with the model", async () => {
    fake.answers.agentCapabilities = offer;
    useAgentStore.getState().setDraft(NEW, {
      start: {
        access: "edit",
        permission: "auto",
        model: "haiku",
        compareWith: [ARM, { ...ARM, model: "haiku" }],
      },
    });
    const { result } = form();
    await act(flush);
    const levels = () =>
      [
        result.current.choices,
        ...(result.current.choices.compareWith ?? []),
      ].map((one) => one.permission);
    expect(levels()).toEqual(["editFreely", "editFreely", "editFreely"]);
    expect(notesFor(result.current.capabilities, "auto")).toEqual([CANT]);
    expect(result.current.holdWith([])).toBeNull();
    act(() => result.current.pick({ model: "" }));
    await act(flush);
    expect(levels()).toEqual(["auto", "auto", "editFreely"]);
    expect(notesFor(result.current.arms[1].capabilities, "auto")).toEqual([
      CANT,
    ]);
  });
});

it("asks again while the agent is still asked for its models, and holds nothing meanwhile", async () => {
  const asks = () =>
    fake.log.filter((name) => name === "agentCapabilities").length;
  fake.answers.agentCapabilities = able({
    permissions: ["askAll", "editFreely", "full"],
    autoPending: true,
  });
  useAgentStore.getState().setDraft(NEW, {
    start: { access: "edit", permission: "auto" },
  });
  const { result } = form();
  await act(flush);
  expect(asks()).toBe(1);
  expect(result.current.choices.permission).toBe("editFreely");
  // The next answer takes its time.
  delete fake.answers.agentCapabilities;
  await waitFor(() => expect(asks()).toBe(2), { timeout: 5000 });
  expect(result.current.asking).toBeNull();
  expect(result.current.holdWith([])).toBeNull();
  await act(async () => {
    const last = callsOf("agentCapabilities")[0];
    await last.resolve(able({ permissions: LEVELS, autoModels: ["default"] }));
    await flush();
  });
  expect(result.current.choices.permission).toBe("auto");
  await new Promise((resolve) => setTimeout(resolve, 1300));
  expect(asks()).toBe(2);
});
