// Which of two requests from outside the app is the newer one, by their moments alone.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clickTakesAnswered,
  isOvertaken,
  noteOutsideRequest,
  trackClickTakes,
} from "@/lib/outside-order";

// The module keeps the newest moment for good, so each case starts later than the last.
let day = 0;
let now: number;
beforeEach(() => {
  now = Date.UTC(2030, 0, ++day);
  vi.useFakeTimers({ toFake: ["Date"], now });
});
afterEach(() => vi.useRealTimers());

describe("a request from outside the app", () => {
  it("is overtaken by one made later, and by none made earlier or at its moment", () => {
    noteOutsideRequest(now - 100);
    expect(isOvertaken(now - 101)).toBe(true);
    expect(isOvertaken(now - 100)).toBe(false);
    expect(isOvertaken(now - 99)).toBe(false);
  });

  it("is not replaced by an older one that was noted after it", () => {
    noteOutsideRequest(now - 100);
    noteOutsideRequest(now - 200);
    expect(isOvertaken(now - 150)).toBe(true);
  });

  it("counts as made now when its moment lies ahead of the clock", () => {
    noteOutsideRequest(now + 60_000);
    expect(isOvertaken(now + 60_000)).toBe(false);
    expect(isOvertaken(now - 1)).toBe(true);
    expect(isOvertaken(now)).toBe(false);
    // So one made a moment later is the newer of the two.
    vi.setSystemTime(now + 5);
    noteOutsideRequest(now + 5);
    expect(isOvertaken(now)).toBe(true);
  });

  it("blocks nothing once the clock went back behind it", () => {
    noteOutsideRequest(now);
    vi.setSystemTime(now - 3_600_000);
    expect(isOvertaken(now - 3_600_001)).toBe(false);
    noteOutsideRequest(now - 3_600_000);
    expect(isOvertaken(now - 3_600_001)).toBe(true);
    // Replaced for good: it doesn't count again once the clock is past it.
    vi.setSystemTime(now);
    expect(isOvertaken(now - 1)).toBe(false);
  });
});

describe("the wait for the clicks being taken", () => {
  it("lasts through a take that is tracked during it", async () => {
    const resolvers: (() => void)[] = [];
    const chain = () => new Promise<void>((r) => resolvers.push(r));
    const ticks = async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };
    trackClickTakes(chain());
    const answered = vi.fn();
    void clickTakesAnswered().then(answered);
    await ticks();
    trackClickTakes(chain());
    resolvers[0]();
    await ticks();
    expect(answered).not.toHaveBeenCalled();
    resolvers[1]();
    await ticks();
    expect(answered).toHaveBeenCalledTimes(1);
  });

  it("is over at once with none in flight", async () => {
    trackClickTakes(Promise.resolve());
    await expect(clickTakesAnswered()).resolves.toBeUndefined();
  });
});
