import { describe, expect, it } from "vitest";
import type {
  MessagePart,
  PageEvent,
  Snapshot,
  SummaryEvent,
} from "@/features/agent/contract";
import {
  createMessageJoiner,
  createSessionTransport,
} from "@/features/agent/transport";

const snapshotAt = (seq: number) => ({ seq }) as Snapshot;

const delta = (text: string): PageEvent => ({
  kind: "itemDelta",
  turnId: "t1",
  itemId: "t1/m1",
  field: "text",
  text,
});

const logged = (seq: number): PageEvent => ({
  kind: "turnPatched",
  turnId: "t1",
  nativeId: `n${seq}`,
  seq,
});

function parts(id: string, event: object, count: number): MessagePart[] {
  const json = JSON.stringify(event);
  const size = Math.ceil(json.length / count);
  return Array.from({ length: count }, (_, index) => ({
    kind: "part",
    id,
    index,
    count,
    json: json.slice(index * size, (index + 1) * size),
  }));
}

function open(seq?: number) {
  const events: PageEvent[] = [];
  const transport = createSessionTransport({
    onEvent: (event) => events.push(event),
  });
  if (seq !== undefined) transport.ready(snapshotAt(seq));
  return { transport, events };
}

describe("createMessageJoiner", () => {
  it("joins a channel's messages that carry no seq", () => {
    const join = createMessageJoiner<SummaryEvent>();
    const all: SummaryEvent = { kind: "all", summaries: [] };
    const removed: SummaryEvent = { kind: "removed", id: "s1" };
    const [p0, p1] = parts("a", removed, 2);
    expect([p1, all, p0].map(join)).toEqual([null, all, removed]);
  });

  it("keeps two channels' parts apart", () => {
    const [one, other] = [createMessageJoiner(), createMessageJoiner()];
    const [p0, p1] = parts("1", delta("x"), 2);
    expect(one(p0)).toBeNull();
    expect(other(p1)).toBeNull();
    expect(one(p1)).toEqual(delta("x"));
  });
});

describe("createSessionTransport", () => {
  it("joins two messages whose parts arrive interleaved", () => {
    const { transport, events } = open(0);
    const first = delta(`first "quoted" \u{1F389} ${"x".repeat(50)}`);
    const second = delta("second");
    const [a0, a1, a2] = parts("a", first, 3);
    const [b0, b1] = parts("b", second, 2);
    for (const part of [a0, b0, a1, b1]) transport.receive(part);
    expect(events).toEqual([second]);
    transport.receive(a2);
    expect(events).toEqual([second, first]);
  });

  it("joins parts by their index", () => {
    const { transport, events } = open(0);
    const event = delta("one two three");
    const [p0, p1, p2] = parts("a", event, 3);
    for (const part of [p2, p0, p0, p1]) transport.receive(part);
    expect(events).toEqual([event]);
  });

  it("never delivers half a message, and carries on past it", () => {
    const { transport, events } = open(0);
    const [p0, , p2] = parts("a", delta("one two three"), 3);
    transport.receive(p0);
    transport.receive(p2);
    expect(events).toEqual([]);
    transport.receive(delta("next"));
    expect(events).toEqual([delta("next")]);
  });

  it("holds what arrives before the snapshot, then delivers it in order", () => {
    const { transport, events } = open();
    const [p0, p1] = parts("a", delta("large"), 2);
    for (const message of [delta("1"), p0, logged(8), p1, delta("2")]) {
      transport.receive(message);
    }
    expect(events).toEqual([]);
    transport.ready(snapshotAt(7));
    transport.receive(delta("3"));
    expect(events).toEqual([
      delta("1"),
      logged(8),
      delta("large"),
      delta("2"),
      delta("3"),
    ]);
  });

  it("drops a logged event the snapshot already contains", () => {
    const { transport, events } = open();
    for (const seq of [6, 7, 8]) transport.receive(logged(seq));
    transport.ready(snapshotAt(7));
    transport.receive(logged(8));
    transport.receive(logged(9));
    expect(events).toEqual([logged(8), logged(9)]);
  });

  it("ignores a second ready", () => {
    const { transport, events } = open();
    transport.receive(logged(2));
    transport.ready(snapshotAt(1));
    transport.ready(snapshotAt(50));
    expect(events).toEqual([logged(2)]);
    transport.receive(logged(3));
    expect(events).toEqual([logged(2), logged(3)]);
  });
});
