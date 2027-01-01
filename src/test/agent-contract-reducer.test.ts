// The page's fold of live session events. src-tauri/src/live/log.rs reads the same two
// fixture files, so a fold that changes on one side alone fails there or here.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Capabilities,
  EDIT_MESSAGE,
  isLogged,
  type PageEvent,
  type Question,
  type Reply,
  type SessionEvent,
  type SessionPatch,
  type SessionRecord,
  type Snapshot,
} from "@/features/agent/contract";
import { applyEvent } from "@/features/agent/reducer";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      resolve(process.cwd(), "src-tauri/src/live/fixtures", name),
      "utf8",
    ),
  );
const EVENTS: SessionEvent[] = fixture("session-events.json");

const NO_CAPABILITIES = {} as Capabilities;

function emptyState(): Snapshot {
  const [created] = EVENTS;
  if (created.kind !== "sessionCreated") throw new Error("no record");
  return {
    record: created.record,
    turns: [],
    requests: [],
    queue: [],
    phase: "idle",
    capabilities: NO_CAPABILITIES,
    heldElsewhere: false,
    nextTurn: [],
    seq: 0,
  };
}

/** The events as the page receives them: a logged one carries its `seq`. */
function numbered(events: SessionEvent[]): PageEvent[] {
  let seq = 0;
  return events.map((event) =>
    isLogged(event) ? { ...event, seq: ++seq } : event,
  );
}

const foldAll = (events: PageEvent[]) =>
  events.reduce((state, event) => applyEvent(state, event), emptyState());

/** The fixture up to the start of turn 2: turn 1 is complete and turn 2 is empty. */
function twoTurns(): Snapshot {
  const second = EVENTS.findIndex(
    (event) => event.kind === "turnStarted" && event.turn.id === "t2",
  );
  return foldAll(numbered(EVENTS.slice(0, second + 1)));
}

const delta = {
  kind: "itemDelta",
  turnId: "t1",
  itemId: "t1/m1",
  field: "text",
  text: "x",
} as const;

describe("applyEvent", () => {
  it("rebuilds the fixture session as the Rust fold does", () => {
    // The page alone tracks the phase, the connection and what waits for the next turn.
    const {
      phase,
      phaseDetail,
      capabilities,
      heldElsewhere,
      nextTurn,
      ...folded
    } = foldAll(numbered(EVENTS));
    expect({ phase, phaseDetail, heldElsewhere, nextTurn }).toEqual({
      phase: "running",
      heldElsewhere: false,
      nextTurn: ["model", "mcpServers"],
    });
    expect(capabilities.questions).toBe("polling");
    // Through JSON, so a field set to undefined and an absent one read the same.
    expect(JSON.parse(JSON.stringify(folded))).toEqual(
      fixture("session-expected.json"),
    );
  });

  it("takes the connection's capabilities and lock from its event", () => {
    const state = twoTurns();
    const capabilities = { ...state.capabilities, steer: false };
    const next = applyEvent(state, {
      kind: "connectionChanged",
      capabilities,
      heldElsewhere: true,
    });
    expect(next.capabilities).toBe(capabilities);
    expect(next.heldElsewhere).toBe(true);
    expect(next.turns).toBe(state.turns);
  });

  it("takes what waits for the next turn from its event, whole", () => {
    const state = { ...twoTurns(), nextTurn: ["model", "effort"] };
    const event: PageEvent = { kind: "nextTurnChanged", nextTurn: ["access"] };
    expect(isLogged(event)).toBe(false);
    expect(applyEvent(state, event)).toEqual({
      ...state,
      nextTurn: ["access"],
    });
  });

  it("keeps a phase's detail until the next phase", () => {
    const starting = applyEvent(emptyState(), {
      kind: "phaseChanged",
      phase: "starting",
      detail: "Opening Codex",
    });
    expect(starting).toMatchObject({
      phase: "starting",
      phaseDetail: "Opening Codex",
    });
    const running = applyEvent(starting, {
      kind: "phaseChanged",
      phase: "running",
    });
    expect(running.phaseDetail).toBeUndefined();
  });

  it("keeps on the turn that its message went back to the user", () => {
    const end = { kind: "turnEnded", turnId: "t2", outcome: "failed" } as const;
    const ended = (event: PageEvent) => applyEvent(twoTurns(), event).turns[1];
    expect(ended({ ...end, takenBack: true }).takenBack).toBe(true);
    expect(ended(end).takenBack).toBeUndefined();
  });

  describe("the turn whose flagged message the user takes back", () => {
    const offering = (...labels: string[]): Question["questions"][0] => ({
      id: "0",
      text: "What now?",
      multi: false,
      allowText: false,
      options: labels.map((label) => ({ label, recommended: false })),
    });
    const ask = (id: string, change: Partial<Question> = {}): PageEvent => ({
      kind: "requestOpened",
      request: {
        type: "question",
        id,
        turnId: "t2",
        at: 1,
        blocking: true,
        questions: [offering("Switch to Opus 5.5", EDIT_MESSAGE)],
        flagged: { own: true, steers: [] },
        ...change,
      },
    });
    const picked = (label: string): Reply => ({
      type: "answer",
      answers: [{ questionId: "0", labels: [label] }],
    });
    const EDIT = picked(EDIT_MESSAGE);
    const replied = (
      ...answers: [labels: string[], text?: string][]
    ): Reply => ({
      type: "answer",
      answers: answers.map(([labels, text]) => ({
        questionId: "0",
        labels,
        text,
      })),
    });
    const closed = (requestId: string, reply?: Reply): PageEvent => ({
      kind: "requestClosed",
      requestId,
      by: reply ? "user" : "agent",
      reply,
    });
    const after = (...events: PageEvent[]) =>
      events.reduce(applyEvent, twoTurns()).takingBack;
    const end = (turnId: string): PageEvent => ({
      kind: "turnEnded",
      turnId,
      outcome: "failed",
    });

    it.each<[string, string | undefined, PageEvent[]]>([
      ["is there after Edit", "t2", [ask("q"), closed("q", EDIT)]],
      [
        "isn't after a switch",
        undefined,
        [ask("q"), closed("q", picked("Switch to Opus 5.5"))],
      ],
      [
        "isn't after both answers at once",
        undefined,
        [
          ask("q"),
          closed("q", replied([["Switch to Opus 5.5", EDIT_MESSAGE]])),
        ],
      ],
      [
        "isn't after Edit beside another answer",
        undefined,
        [
          ask("q"),
          closed("q", replied([[EDIT_MESSAGE]], [["Switch to Opus 5.5"]])),
        ],
      ],
      [
        "isn't after Edit with words of its own",
        undefined,
        [ask("q"), closed("q", replied([[EDIT_MESSAGE], "Hello"]))],
      ],
      [
        "isn't after Edit for another question",
        undefined,
        [
          ask("q", {
            questions: [{ ...offering(EDIT_MESSAGE), id: "1" }],
          }),
          closed("q", EDIT),
        ],
      ],
      [
        "isn't after Edit where it wasn't offered",
        undefined,
        [
          ask("q", { questions: [offering("Switch to Opus 5.5")] }),
          closed("q", EDIT),
        ],
      ],
      [
        "isn't after a skip",
        undefined,
        [ask("q"), closed("q", { type: "skip" })],
      ],
      [
        "is gone when the question came again and got another answer",
        undefined,
        [
          ask("q"),
          closed("q", EDIT),
          ask("q2"),
          closed("q2", { type: "skip" }),
        ],
      ],
      [
        "stays when the question came again and nobody answered",
        "t2",
        [ask("q"), closed("q", EDIT), ask("q2"), closed("q2")],
      ],
      [
        "stays when another question is answered",
        "t2",
        [
          ask("q"),
          ask("other", { flagged: undefined }),
          closed("q", EDIT),
          closed("other", { type: "skip" }),
        ],
      ],
      [
        "isn't after the same answer to another question",
        undefined,
        [ask("q", { flagged: undefined }), closed("q", EDIT)],
      ],
      [
        "is gone once it has ended",
        undefined,
        [ask("q"), closed("q", EDIT), end("t2")],
      ],
      [
        "stays when another turn ends",
        "t2",
        [ask("q"), closed("q", EDIT), end("t1")],
      ],
      [
        "isn't one that is over",
        undefined,
        [ask("q"), end("t2"), closed("q", EDIT)],
      ],
    ])("%s", (_, turnId, events) => {
      expect(after(...events)).toBe(turnId);
    });
  });

  it("streams a delta into the named field", () => {
    const itemAfterDelta = (itemId: string) => {
      const at = EVENTS.findIndex(
        (event) => event.kind === "itemDelta" && event.itemId === itemId,
      );
      const { turns } = foldAll(numbered(EVENTS.slice(0, at + 1)));
      return turns[0].items.find((item) => item.id === itemId);
    };
    expect(itemAfterDelta("t1/m1")).toMatchObject({ text: "Hello, wörld" });
    expect(itemAfterDelta("t1/c2")).toMatchObject({
      output: { text: "line one\n", droppedBytes: 0 },
    });
  });

  it("replaces a running tool's output when the whole item arrives again", () => {
    const tool = (text: string) =>
      ({
        type: "tool",
        id: "t2/c1",
        tool: "run",
        title: "Run a command",
        status: "running",
        output: { text, droppedBytes: 0 },
        stoppable: true,
      }) as const;
    let state = twoTurns();
    for (const text of ["one\n", "one\ntwo\n"]) {
      state = applyEvent(state, {
        kind: "itemUpserted",
        turnId: "t2",
        item: tool(text),
      });
      expect(state.turns[1].items).toEqual([tool(text)]);
    }
    state = applyEvent(state, {
      ...delta,
      turnId: "t2",
      itemId: "t2/c1",
      field: "output",
      text: "three\n",
    });
    expect(state.turns[1].items).toEqual([tool("one\ntwo\nthree\n")]);
  });

  it("changes nothing for a delta it can't place", () => {
    const state = twoTurns();
    for (const misplaced of [
      { ...delta, itemId: "t1/missing" },
      { ...delta, turnId: "t-missing" },
      { ...delta, field: "output" as const },
      { ...delta, itemId: "t1/c2" },
      { ...delta, itemId: "t1/k1" },
    ]) {
      expect(applyEvent(state, misplaced)).toBe(state);
    }
  });

  it("keeps every object an event on another turn didn't touch", () => {
    const before = twoTurns();
    const [first] = before.turns;
    const item = {
      type: "text",
      id: "t2/m1",
      text: "a",
      final: false,
    } as const;
    const second: PageEvent[] = [
      { kind: "itemUpserted", turnId: "t2", item, seq: 90 },
      { ...delta, turnId: "t2", itemId: "t2/m1" },
      { kind: "turnPatched", turnId: "t2", nativeId: "n", seq: 91 },
      { kind: "turnEnded", turnId: "t2", outcome: "done", seq: 92 },
      {
        kind: "checkpointed",
        turnId: "t2",
        checkpoint: { type: "none", reason: "noChanges" },
        seq: 93,
      },
      { kind: "rewound", toTurnId: "t1", restoredFiles: false, seq: 94 },
    ];
    const firstItems = [...first.items];
    let state = before;
    for (const event of second) {
      const next = applyEvent(state, event);
      expect(next.turns[1]).not.toBe(state.turns[1]);
      expect(next.turns[0]).toBe(first);
      expect(next.record).toBe(before.record);
      expect(next.requests).toBe(before.requests);
      state = next;
    }
    for (const [index, kept] of firstItems.entries()) {
      expect(state.turns[0].items[index]).toBe(kept);
    }
    expect(state.turns[1]).toMatchObject({ hidden: true, outcome: "done" });
    expect(before.turns[1].items).toEqual([]);
  });

  it("keeps a turn's other items when one of them changes", () => {
    const before = twoTurns();
    const item = { type: "reasoning", id: "t1/r1", text: "new" } as const;
    const after = applyEvent(before, {
      kind: "itemUpserted",
      turnId: "t1",
      item,
      seq: 90,
    });
    const changed = after.turns[0].items.filter(
      (one, index) => one !== before.turns[0].items[index],
    );
    expect(changed).toEqual([item]);
    expect(after.turns[1]).toBe(before.turns[1]);
  });

  it("tells an absent, a null and a set field of a patch apart", () => {
    const full: SessionRecord = {
      ...emptyState().record,
      researchStyle: "deep",
      groupId: "g",
      settledAt: 1,
      snoozedUntil: 0,
      goal: { text: "g", state: "active", since: 1, from: 0, maxTurns: 10 },
      importedFrom: { store: "plan", at: 1 },
    };
    const { record } = applyEvent(
      { ...emptyState(), record: full },
      {
        kind: "sessionPatched",
        patch: { goal: null, settledAt: undefined, snoozedUntil: 5 },
        seq: 1,
      },
    );
    const { goal: _cleared, ...rest } = full;
    expect(record).toStrictEqual({ ...rest, snoozedUntil: 5 });
    expect(record.workspace).toBe(full.workspace);
  });

  it("leaves a required field alone when a patch holds null for it", () => {
    const before = emptyState();
    for (const field of Object.keys(before.record)) {
      const patch = { [field]: null, groupId: "g9" } as SessionPatch;
      const { record } = applyEvent(before, { kind: "sessionPatched", patch });
      expect(record, field).toStrictEqual({ ...before.record, groupId: "g9" });
    }
  });

  it("patches each field of a turn by itself", () => {
    const state = twoTurns();
    const patch = (fields: object) =>
      applyEvent(state, { kind: "turnPatched", turnId: "t1", ...fields });
    expect(patch({})).toBe(state);
    const { nativeId, before } = state.turns[0];
    expect([nativeId, before]).toEqual(["turn-native-1", "aaa111"]);
    expect(patch({ before: "b2" }).turns[0]).toMatchObject({
      nativeId,
      before: "b2",
    });
    expect(patch({ nativeId: "n2" }).turns[0]).toMatchObject({
      nativeId: "n2",
      before,
    });
    const marked = patch({ outlivedOthers: true });
    expect(marked.turns[0]).toMatchObject({
      nativeId,
      before,
      outlivedOthers: true,
    });
    const later = { kind: "turnPatched", turnId: "t1", before: "b3" } as const;
    expect(applyEvent(marked, later).turns[0]).toMatchObject({
      before: "b3",
      outlivedOthers: true,
    });
  });

  it("hides every turn for a rewind that names no turn, as the Rust fold does", () => {
    const rewound = { kind: "rewound", restoredFiles: false } as PageEvent;
    const { turns } = applyEvent(twoTurns(), rewound);
    expect(turns.map((turn) => turn.hidden)).toEqual([true, true]);
  });

  it("hides every turn for a null rewind, and none for a turn it doesn't have", () => {
    const state = twoTurns();
    const rewind = (toTurnId: string | null) =>
      applyEvent(state, { kind: "rewound", toTurnId, restoredFiles: false });
    expect(rewind(null).turns.map((turn) => turn.hidden)).toEqual([true, true]);
    expect(rewind("t-missing")).toBe(state);
  });

  it("skips a checkpoint and a request a newer build wrote", () => {
    const state = twoTurns();
    const unknown = { type: "unknown" } as never;
    const saved = { kind: "checkpointed", turnId: "t1" } as const;
    expect(state.turns[0].checkpoint).toBeDefined();
    expect(applyEvent(state, { ...saved, checkpoint: unknown })).toBe(state);
    expect(applyEvent(state, { kind: "requestOpened", request: unknown })).toBe(
      state,
    );
  });

  it("ignores an event kind it doesn't know", () => {
    const state = twoTurns();
    const newer = { kind: "somethingNewer" } as unknown as PageEvent;
    expect(applyEvent(state, newer)).toBe(state);
  });
});
