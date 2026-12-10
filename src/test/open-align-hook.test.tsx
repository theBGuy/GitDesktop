import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
  QueryObserver,
  queryOptions,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  openAlignNumber,
  rereadAfterAlign,
  useOpenAlignRead,
  useOwedAlignReveal,
  useOwedAlignScroll,
} from "@/features/conversations/useOpenAlign";
import { issueDetailsOptions, prDetailsOptions } from "@/lib/git/queries";
import type { RemoteLens } from "@/lib/git/types";
import { useUiStore } from "@/lib/stores/ui";

// The one-shot open align's shared machinery: the gated details read that
// decides the landing tab, and the scroll a settled align owes its row.

const R = "C:/repo";
const st = () => useUiStore.getState();

type Data = { state: string };
const forgeRead =
  vi.fn<(repo: string, number: number, lens: RemoteLens) => Promise<Data>>();
const thingOptions = (repo: string, number: number, lens: RemoteLens) =>
  queryOptions({
    queryKey: ["repo", repo, "thing", lens, number] as const,
    queryFn: () => forgeRead(repo, number, lens),
    staleTime: 30_000,
  });
const thingKey = (number: number, lens: RemoteLens = "origin") =>
  thingOptions(R, number, lens).queryKey;

beforeEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ view: "repo", repoPath: R });
  forgeRead.mockImplementation(() => new Promise(() => undefined));
});

afterEach(() => {
  cleanup();
  forgeRead.mockReset();
  useUiStore.setState(useUiStore.getInitialState(), true);
});

/** Real macrotask turns: react-query notifies its observers on a timer. */
const ticks = async (n = 6) => {
  for (let i = 0; i < n; i++)
    await act(() => new Promise((r) => setTimeout(r, 0)));
};

/** `forgeRead`'s next call answers only when the returned functions run. */
function deferRead() {
  let answer!: (d: Data) => void;
  let fail!: (e: unknown) => void;
  forgeRead.mockImplementation(
    () =>
      new Promise<Data>((resolve, reject) => {
        answer = resolve;
        fail = reject;
      }),
  );
  return {
    answer: (state: string) => act(async () => answer({ state })),
    fail: () => act(async () => fail(new Error("offline"))),
  };
}

type ReadInput = Omit<Parameters<typeof useOpenAlignRead>[0], "details"> & {
  details: typeof thingOptions;
};

const ARMED: ReadInput = {
  pending: true,
  onTab: true,
  forgeReady: true,
  lensSettled: true,
  selected: { kind: "remote", id: "7" },
  repoPath: R,
  lens: "origin",
  details: thingOptions,
};

function renderRead(
  overrides: Partial<ReadInput> = {},
  seed?: (client: QueryClient) => void,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  seed?.(client);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const hook = renderHook((input: ReadInput) => useOpenAlignRead(input), {
    initialProps: { ...ARMED, ...overrides },
    wrapper,
  });
  return { ...hook, client };
}

describe("useOpenAlignRead", () => {
  it.each<[string, Partial<ReadInput>]>([
    ["the flag is down", { pending: false }],
    ["the tab is not shown", { onTab: false }],
    ["the forge is not ready", { forgeReady: false }],
    ["the lens is unsettled", { lensSettled: false }],
    ["the item is local", { selected: { kind: "local", id: "7" } }],
    ["the id is abc", { selected: { kind: "remote", id: "abc" } }],
    ["the id is 0", { selected: { kind: "remote", id: "0" } }],
    ["the id is -3", { selected: { kind: "remote", id: "-3" } }],
    ["the id is 7.5", { selected: { kind: "remote", id: "7.5" } }],
  ])("reads nothing when %s", async (_name, overrides) => {
    const { result } = renderRead(overrides);
    await ticks();
    expect(result.current.number).toBeNull();
    expect(forgeRead).not.toHaveBeenCalled();
    expect(result.current.answered).toBe(false);
  });

  it("never answers for a number it is not reading", async () => {
    // A closed gate observes the sentinel number 0; a cached entry there is
    // a success at rest.
    const { result } = renderRead({ pending: false }, (client) =>
      client.setQueryData(thingKey(0), { state: "CLOSED" }),
    );
    await ticks();
    expect(result.current.number).toBeNull();
    expect(forgeRead).not.toHaveBeenCalled();
    expect(result.current.answered).toBe(false);
  });

  it("a cancelled first read leaves the previous number's placeholder unanswered", async () => {
    forgeRead.mockImplementation(async () => ({ state: "CLOSED" }));
    const { result, rerender, client } = renderRead();
    await ticks();
    expect(result.current.answered).toBe(true);
    forgeRead.mockImplementation(() => new Promise(() => undefined));
    rerender({ ...ARMED, selected: { kind: "remote", id: "8" } });
    await ticks();
    await act(() =>
      client.cancelQueries({ queryKey: thingKey(8), exact: true }),
    );
    await ticks();
    expect(result.current.number).toBe(8);
    expect(result.current.state).toBe("CLOSED");
    expect(result.current.answered).toBe(false);
  });

  it("reads the armed key once every gate term holds", async () => {
    const { result, client } = renderRead();
    await ticks();
    expect(result.current.number).toBe(7);
    expect(forgeRead).toHaveBeenCalledTimes(1);
    expect(forgeRead).toHaveBeenCalledWith(R, 7, "origin");
    expect(client.getQueryCache().find({ queryKey: thingKey(7) })).toBeTruthy();
  });

  it("never answers from a cached state while its read is in flight", async () => {
    const read = deferRead();
    // Fresh by the factory's own window, and contradicting the read.
    const { result } = renderRead({}, (c) =>
      c.setQueryData(thingKey(7), { state: "CLOSED" }),
    );
    await ticks();
    expect(forgeRead).toHaveBeenCalledTimes(1);
    expect(result.current.answered).toBe(false);
    await read.answer("OPEN");
    await waitFor(() => expect(result.current.answered).toBe(true));
    expect(result.current.state).toBe("OPEN");
  });

  it("never answers from a read parked offline", async () => {
    onlineManager.setOnline(false);
    try {
      const { result } = renderRead({}, (c) =>
        c.setQueryData(thingKey(7), { state: "CLOSED" }),
      );
      await ticks();
      expect(result.current.answered).toBe(false);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("never answers from another key's retained data", async () => {
    forgeRead.mockResolvedValue({ state: "OPEN" });
    const { result, rerender } = renderRead();
    await waitFor(() => expect(result.current.answered).toBe(true));
    rerender({ ...ARMED, pending: false });
    await ticks();
    expect(result.current.number).toBeNull();
    expect(result.current.answered).toBe(false);
  });

  it("stays unanswered through a failed read, and a later read answers", async () => {
    const read = deferRead();
    const { result } = renderRead();
    await waitFor(() => expect(forgeRead).toHaveBeenCalledTimes(1));
    await read.fail();
    await ticks();
    expect(result.current.answered).toBe(false);
    forgeRead.mockResolvedValue({ state: "CLOSED" });
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(result.current.answered).toBe(true));
    expect(result.current.state).toBe("CLOSED");
  });

  it("serves no placeholder across lenses", async () => {
    forgeRead.mockResolvedValue({ state: "OPEN" });
    const { result, rerender } = renderRead();
    await waitFor(() => expect(result.current.answered).toBe(true));
    deferRead();
    rerender({ ...ARMED, lens: "upstream" });
    await ticks();
    expect(result.current.state).toBeUndefined();
    expect(result.current.answered).toBe(false);
  });

  it("the details factories key the lens at index 3", () => {
    for (const key of [
      prDetailsOptions(R, 7, "origin").queryKey,
      issueDetailsOptions(R, 7, "origin").queryKey,
    ]) {
      expect(key[1]).toBe(R);
      expect(key[3]).toBe("origin");
      expect(key[4]).toBe(7);
    }
  });

  it("refetch reads the armed key again", async () => {
    forgeRead.mockResolvedValue({ state: "OPEN" });
    const { result } = renderRead();
    await waitFor(() => expect(result.current.answered).toBe(true));
    await act(async () => {
      await result.current.refetch({ cancelRefetch: false });
    });
    expect(forgeRead).toHaveBeenCalledTimes(2);
    expect(forgeRead).toHaveBeenLastCalledWith(R, 7, "origin");
  });
});

describe("openAlignNumber", () => {
  it("reads only decimal digits with no leading zero", () => {
    expect(openAlignNumber("1")).toBe(1);
    expect(openAlignNumber([7] as unknown as string)).toBeNull();
    expect(openAlignNumber("7")).toBe(7);
    expect(openAlignNumber("70")).toBe(70);
    expect(openAlignNumber("0x7")).toBeNull();
    expect(openAlignNumber("1e1")).toBeNull();
    expect(openAlignNumber(" 7")).toBeNull();
    for (const id of ["abc", "0", "-3", "7.5", "", "07"])
      expect(openAlignNumber(id)).toBeNull();
    expect(openAlignNumber("9007199254740991")).toBe(Number.MAX_SAFE_INTEGER);
    expect(openAlignNumber("9007199254740993")).toBeNull();
    expect(openAlignNumber("9".repeat(400))).toBeNull();
  });
});

describe("rereadAfterAlign", () => {
  /** Plain macrotask turns: no React tree is mounted here. */
  const flush = async (n = 6) => {
    for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
  };
  /** Each `forgeRead` call answers when the test resolves its index. */
  function deferEach() {
    const answers: ((d: Data) => void)[] = [];
    forgeRead.mockImplementation(
      () => new Promise<Data>((resolve) => answers.push(resolve)),
    );
    return (i: number, state: string) => answers[i]?.({ state });
  }
  const newClient = () =>
    new QueryClient({ defaultOptions: { queries: { retry: false } } });

  it("answers a first read in flight from a request started after the call", async () => {
    const answer = deferEach();
    const client = newClient();
    const observer = new QueryObserver(client, thingOptions(R, 7, "origin"));
    const unsubscribe = observer.subscribe(() => undefined);
    try {
      await flush();
      expect(forgeRead).toHaveBeenCalledTimes(1);
      rereadAfterAlign(client, { queryKey: thingKey(7) });
      await flush();
      expect(forgeRead).toHaveBeenCalledTimes(2);
      answer(0, "OLD");
      await flush();
      expect(client.getQueryData(thingKey(7))).toBeUndefined();
      answer(1, "NEW");
      await flush();
      expect(client.getQueryData(thingKey(7))).toEqual({ state: "NEW" });
    } finally {
      unsubscribe();
    }
  });

  it('with "none" leaves an active read alone, marks its answer stale again, and cancels an inactive one', async () => {
    const answer = deferEach();
    const client = newClient();
    const observer = new QueryObserver(client, thingOptions(R, 7, "origin"));
    const unsubscribe = observer.subscribe(() => undefined);
    try {
      await flush();
      void client.prefetchQuery(thingOptions(R, 8, "origin"));
      await flush();
      expect(forgeRead).toHaveBeenCalledTimes(2);
      rereadAfterAlign(client, { queryKey: ["repo", R, "thing"] }, "none");
      await flush();
      expect(forgeRead).toHaveBeenCalledTimes(2);
      answer(0, "ACTIVE");
      answer(1, "INACTIVE");
      await flush();
      expect(client.getQueryData(thingKey(7))).toEqual({ state: "ACTIVE" });
      const active = client.getQueryCache().find({ queryKey: thingKey(7) });
      expect(active?.state.isInvalidated).toBe(true);
      expect(forgeRead).toHaveBeenCalledTimes(2);
      const inactive = client.getQueryCache().find({ queryKey: thingKey(8) });
      expect(inactive?.state.data).toBeUndefined();
      expect(inactive?.state.isInvalidated).toBe(true);
    } finally {
      unsubscribe();
    }
  });
});

/** Records each `[scope, arrival]` pair in a layout effect, as the list does:
 *  a child's layout effects run before its parent's reveal. */
function ArrivalRecorder({
  scope,
  arrival,
  log,
}: {
  scope: string;
  arrival: boolean;
  log: [string, boolean][];
}) {
  useLayoutEffect(() => {
    log.push([scope, arrival]);
  }, [scope, arrival, log]);
  return null;
}

type HarnessProps = {
  name: string;
  rows: string[];
  selected: string | null;
  drawn: boolean;
  settled: boolean;
  lens?: RemoteLens;
  pending?: boolean;
  /** When the list's settled page was written; it settles only past the stamp. */
  pageAt?: number;
  log: [string, boolean][];
};

function ScrollHarness({
  name,
  rows,
  selected,
  drawn,
  settled,
  lens = "origin",
  pending = false,
  pageAt = 0,
  log,
}: HarnessProps) {
  const root = useRef<HTMLDivElement>(null);
  const owed = useOwedAlignScroll({ repoPath: R, lens, pending });
  useOwedAlignReveal(owed, {
    root,
    selectedRowKey: selected,
    drawn,
    settled: settled && owed.answeredSince(pageAt),
  });
  return (
    <div ref={root} data-testid={name}>
      <ArrivalRecorder scope={owed.scope} arrival={owed.arrival} log={log} />
      <button type="button" onClick={() => owed.owe("remote:7")}>
        {`Owe ${name}`}
      </button>
      <button
        type="button"
        onClick={() => {
          owed.owe("remote:7");
          owed.awaitReread();
        }}
      >
        {`Reread ${name}`}
      </button>
      <button type="button" onClick={() => owed.drop()}>
        {`Drop ${name}`}
      </button>
      {rows.map((row, i) => (
        <div key={i} data-row={row} />
      ))}
    </div>
  );
}

describe("useOwedAlignScroll and useOwedAlignReveal", () => {
  let scrolled: string[];
  let scrolledNodes: Element[];
  let restore: () => void;

  beforeEach(() => {
    scrolled = [];
    scrolledNodes = [];
    const proto = Element.prototype;
    const original = Object.getOwnPropertyDescriptor(proto, "scrollIntoView");
    restore = () => {
      if (original) Object.defineProperty(proto, "scrollIntoView", original);
      else Reflect.deleteProperty(proto, "scrollIntoView");
    };
    Object.defineProperty(proto, "scrollIntoView", {
      configurable: true,
      writable: true,
      value(this: Element, opts?: ScrollIntoViewOptions) {
        expect(opts).toEqual({ block: "nearest" });
        scrolled.push(this.getAttribute("data-row") ?? "");
        scrolledNodes.push(this);
      },
    });
  });
  afterEach(() => restore());

  const SEVEN = "remote:7";
  const base = (
    log: [string, boolean][],
    over: Partial<HarnessProps> = {},
  ): HarnessProps => ({
    name: "A",
    rows: [SEVEN],
    selected: SEVEN,
    drawn: false,
    settled: false,
    log,
    ...over,
  });
  const owe = (name = "A") =>
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: `Owe ${name}` }));
    });
  const last = (log: [string, boolean][]) => log[log.length - 1];

  it("scrolls a drawn owed row once, and the debt is gone", () => {
    const log: [string, boolean][] = [];
    const { rerender } = render(
      <ScrollHarness {...base(log, { drawn: true })} />,
    );
    owe();
    expect(scrolled).toEqual([SEVEN]);
    expect(last(log)?.[1]).toBe(false);
    rerender(<ScrollHarness {...base(log, { drawn: true, settled: true })} />);
    expect(scrolled).toEqual([SEVEN]);
  });

  it("scrolls the last of two elements sharing the row's key", () => {
    const log: [string, boolean][] = [];
    render(
      <ScrollHarness {...base(log, { rows: [SEVEN, SEVEN], drawn: true })} />,
    );
    const second = screen
      .getByTestId("A")
      .querySelectorAll(`[data-row="${SEVEN}"]`)[1];
    owe();
    expect(scrolledNodes).toHaveLength(1);
    expect(scrolledNodes[0]).toBe(second);
  });

  it("stays owed until drawn or settled, and retires unscrolled once settled", () => {
    const log: [string, boolean][] = [];
    const { rerender } = render(<ScrollHarness {...base(log)} />);
    owe();
    expect(last(log)?.[1]).toBe(true);
    rerender(<ScrollHarness {...base(log, { settled: true })} />);
    expect(last(log)?.[1]).toBe(false);
    rerender(<ScrollHarness {...base(log, { settled: true, drawn: true })} />);
    expect(scrolled).toEqual([]);
  });

  it("another selection drops the debt", () => {
    const log: [string, boolean][] = [];
    const { rerender } = render(<ScrollHarness {...base(log)} />);
    owe();
    expect(last(log)?.[1]).toBe(true);
    rerender(<ScrollHarness {...base(log, { selected: "remote:8" })} />);
    expect(last(log)?.[1]).toBe(false);
  });

  it.each(["visit", "lens"] as const)(
    "a %s move drops the debt before the list reads it",
    (move) => {
      const log: [string, boolean][] = [];
      const { rerender } = render(<ScrollHarness {...base(log)} />);
      owe();
      const before = last(log);
      expect(before?.[1]).toBe(true);
      const lens: RemoteLens = move === "lens" ? "upstream" : "origin";
      act(() => {
        if (move === "visit")
          useUiStore.setState({ repoVisit: st().repoVisit + 1 });
        rerender(<ScrollHarness {...base(log, { lens })} />);
      });
      const firstPairUnderNewScope = log.find(([s]) => s !== before?.[0]);
      expect(firstPairUnderNewScope?.[1]).toBe(false);
      rerender(<ScrollHarness {...base(log, { lens, drawn: true })} />);
      expect(scrolled).toEqual([]);
    },
  );

  it("an armed align owns the first position with nothing owed", () => {
    const log: [string, boolean][] = [];
    render(<ScrollHarness {...base(log, { pending: true })} />);
    expect(last(log)?.[1]).toBe(true);
  });

  it("owe stamps the scope live at the call", () => {
    const log: [string, boolean][] = [];
    const { rerender } = render(<ScrollHarness {...base(log)} />);
    act(() => {
      useUiStore.setState({ repoVisit: st().repoVisit + 1 });
    });
    owe();
    rerender(<ScrollHarness {...base(log, { drawn: true })} />);
    expect(scrolled).toEqual([SEVEN]);
  });

  it("keeps each call site's debt its own", () => {
    const logA: [string, boolean][] = [];
    const logB: [string, boolean][] = [];
    render(
      <>
        <ScrollHarness {...base(logA, { drawn: true })} />
        <ScrollHarness {...base(logB, { name: "B", drawn: true })} />
      </>,
    );
    owe("A");
    expect(scrolledNodes).toHaveLength(1);
    expect(screen.getByTestId("A").contains(scrolledNodes[0] ?? null)).toBe(
      true,
    );
    expect(logB.some(([, arrival]) => arrival)).toBe(false);
  });

  const press = (label: "Reread" | "Drop", name = "A") =>
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: `${label} ${name}` }));
    });

  it("with no re-read requested, any settled page retires an undrawn row", () => {
    const log: [string, boolean][] = [];
    const { rerender } = render(<ScrollHarness {...base(log)} />);
    owe();
    expect(last(log)?.[1]).toBe(true);
    rerender(<ScrollHarness {...base(log, { settled: true, pageAt: 5 })} />);
    expect(last(log)?.[1]).toBe(false);
  });

  it("a requested re-read refuses pages dated at or before it", () => {
    const T = 1_000_000;
    const now = vi.spyOn(Date, "now").mockReturnValue(T);
    try {
      const log: [string, boolean][] = [];
      const { rerender } = render(<ScrollHarness {...base(log)} />);
      press("Reread");
      expect(last(log)?.[1]).toBe(true);
      rerender(
        <ScrollHarness {...base(log, { settled: true, pageAt: T - 1 })} />,
      );
      expect(last(log)?.[1]).toBe(true);
      rerender(<ScrollHarness {...base(log, { settled: true, pageAt: T })} />);
      expect(last(log)?.[1]).toBe(true);
      rerender(
        <ScrollHarness {...base(log, { settled: true, pageAt: T + 1 })} />,
      );
      expect(last(log)?.[1]).toBe(false);
      expect(scrolled).toEqual([]);
    } finally {
      now.mockRestore();
    }
  });

  it("a later plain owe clears the re-read stamp", () => {
    const T = 1_000_000;
    const now = vi.spyOn(Date, "now").mockReturnValue(T);
    try {
      const log: [string, boolean][] = [];
      const { rerender } = render(<ScrollHarness {...base(log)} />);
      press("Reread");
      owe();
      expect(last(log)?.[1]).toBe(true);
      rerender(
        <ScrollHarness {...base(log, { settled: true, pageAt: T - 5 })} />,
      );
      expect(last(log)?.[1]).toBe(false);
    } finally {
      now.mockRestore();
    }
  });

  it("drop gives the debt up, and a later draw scrolls nothing", () => {
    const log: [string, boolean][] = [];
    const { rerender } = render(<ScrollHarness {...base(log)} />);
    press("Reread");
    expect(last(log)?.[1]).toBe(true);
    press("Drop");
    expect(last(log)?.[1]).toBe(false);
    rerender(<ScrollHarness {...base(log, { drawn: true })} />);
    expect(scrolled).toEqual([]);
  });
});
