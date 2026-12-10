import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_LIST_SCROLL, useUiStore } from "@/lib/stores/ui";

// setListScroll: stamped with the repository it was issued for, silent on an equal value,
// and never an interaction (no epoch bump).

const A = "C:/repos/alpha";
const B = "C:/repos/beta";
const st = () => useUiStore.getState();

beforeEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ repoPath: A, listScroll: { pulls: 120 } });
});
afterEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
});

describe("setListScroll", () => {
  it("starts every list with no stored offset", () => {
    expect(useUiStore.getInitialState().listScroll).toBe(DEFAULT_LIST_SCROLL);
    expect(DEFAULT_LIST_SCROLL).toEqual({});
  });

  it("sets nothing for a repository that is not live", () => {
    const before = st().listScroll;
    st().setListScroll(B, "pulls", 300);
    expect(st().listScroll).toBe(before);
  });

  it("notifies no subscriber for an equal value", () => {
    const spy = vi.fn();
    const unsubscribe = useUiStore.subscribe(spy);
    try {
      st().setListScroll(A, "pulls", 120);
      expect(spy).toHaveBeenCalledTimes(0);
    } finally {
      unsubscribe();
    }
  });

  it("sets only listScroll, keeping the other keys and the epoch", () => {
    useUiStore.setState({ listScroll: { pulls: 120, history: 40 } });
    const before = st();
    st().setListScroll(A, "pulls", 300);
    const after = st();
    expect(after.listScroll).toEqual({ pulls: 300, history: 40 });
    expect(after.interactionEpoch).toBe(before.interactionEpoch);
    for (const key of Object.keys(after) as (keyof typeof after)[]) {
      if (key === "listScroll") continue;
      expect(after[key], key).toBe(before[key]);
    }
  });

  it("stores a first offset for a key that had none", () => {
    st().setListScroll(A, "agent", 0);
    expect(st().listScroll).toEqual({ pulls: 120, agent: 0 });
  });
});
