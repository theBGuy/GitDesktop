// The landing of a terminal's launch request: when it is taken, when it lands,
// and what refuses it.
import { act, render, screen } from "@testing-library/react";
import { type ReactNode, StrictMode } from "react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { useLaunchRequests } from "@/features/launch/useLaunchRequests";
import { announceApp } from "@/lib/app-announce";
import type { LaunchRequest } from "@/lib/git/api";
import type { RepoInfo } from "@/lib/git/types";

type OpenByPath = (
  path: string,
  source: string,
  stillCurrent: () => boolean,
  opts: { onApplied: (opened: RepoInfo) => void },
) => Promise<boolean>;

const h = vi.hoisted(() => ({
  take: vi.fn<() => Promise<LaunchRequest | null>>(),
  listen: vi.fn<(name: string, cb: () => void) => Promise<() => void>>(),
  unlisten: vi.fn(),
  openByPath: vi.fn<OpenByPath>(),
  /** Whether a claim still holds, apart from the condition added to it. */
  claimHolds: true,
  claim: vi.fn(
    (mayLand: () => boolean = () => true) =>
      () =>
        h.claimHolds && mayLand(),
  ),
  /** Opens claimed and navigations made so far, which the watermarks compare. */
  opens: 0,
  moves: 0,
  onClone: vi.fn(),
  emit: undefined as (() => void) | undefined,
}));

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  takeLaunchRequest: () => h.take(),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, cb: () => void) => h.listen(name, cb),
}));
vi.mock("@/features/repository/useOpenRepoByPath", () => ({
  useOpenRepoByPath: () => h.openByPath,
  claimRepoOpen: h.claim,
  repoOpenOrderWatermark: () => {
    const seen = h.opens;
    return () => h.opens === seen;
  },
  repoOpenWatermark: () => {
    const seen = [h.opens, h.moves];
    return () => h.opens === seen[0] && h.moves === seen[1];
  },
}));
vi.mock("@/lib/app-announce", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/app-announce")>()),
  announceApp: vi.fn(),
}));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), { error: vi.fn(), info: vi.fn() }),
}));

const REFUSAL = "Close the open dialog, then run the command again.";
const open = (path: string): LaunchRequest => ({ kind: "open", path });
const clone = (source: string, parentDir = "C:\\code"): LaunchRequest => ({
  kind: "clone",
  source,
  parentDir,
});

function deferred<T>() {
  const gate: { resolve?: (value: T) => void } = {};
  const promise = new Promise<T>((resolve) => {
    gate.resolve = resolve;
  });
  return { promise, resolve: (value: T) => gate.resolve?.(value) };
}

/** Runs out the take chain and the registration behind it. */
const flush = () =>
  act(async () => {
    for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
  });

function Host({ ready = true, dialog = false }) {
  useLaunchRequests({ ready, onClone: h.onClone });
  return (
    <Dialog open={dialog}>
      <DialogContent>
        <DialogTitle>Another dialog</DialogTitle>
        <DialogDescription>Holds the user's text.</DialogDescription>
      </DialogContent>
    </Dialog>
  );
}

const openedPaths = () => h.openByPath.mock.calls.map(([path]) => path);
const toasts = () => [
  ...vi.mocked(toast).mock.calls,
  ...vi.mocked(toast.error).mock.calls,
  ...vi.mocked(toast.info).mock.calls,
];

beforeEach(() => {
  h.take.mockReset().mockResolvedValue(null);
  h.unlisten.mockReset();
  h.emit = undefined;
  h.listen.mockReset().mockImplementation(async (_name, cb) => {
    h.emit = cb;
    return h.unlisten;
  });
  h.openByPath.mockReset().mockResolvedValue(true);
  h.claim.mockClear();
  h.claimHolds = true;
  h.opens = 0;
  h.moves = 0;
  h.onClone.mockReset();
  vi.mocked(announceApp).mockClear();
  vi.mocked(toast).mockClear();
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.info).mockClear();
});

describe("taking a request", () => {
  it("lands the one a first launch left, as a terminal open", async () => {
    h.take.mockResolvedValueOnce(open("C:\\my repos\\café\\"));
    render(<Host />);
    await flush();
    expect(h.openByPath.mock.calls).toEqual([
      [
        "C:\\my repos\\café\\",
        "terminal",
        expect.any(Function),
        { onApplied: expect.any(Function) },
      ],
    ]);
    expect(toasts()).toEqual([]);
  });

  it("holds a request until the app is ready, then lands it once", async () => {
    h.take.mockResolvedValueOnce(open("/repo"));
    const view = render(<Host ready={false} />);
    await flush();
    expect(openedPaths(), "not called while not ready").toEqual([]);
    view.rerender(<Host ready />);
    await flush();
    expect(openedPaths()).toEqual(["/repo"]);
    view.rerender(<Host ready={false} />);
    view.rerender(<Host ready />);
    await flush();
    expect(openedPaths()).toEqual(["/repo"]);
  });

  it("lets a newer request replace the one still waiting", async () => {
    h.take.mockResolvedValueOnce(open("/first"));
    const view = render(<Host ready={false} />);
    await flush();
    h.take.mockResolvedValueOnce(clone("owner/name", "/code"));
    h.emit?.();
    await flush();
    view.rerender(<Host ready />);
    await flush();
    expect(
      h.openByPath.mock.calls.length + h.onClone.mock.calls.length,
      "one landing",
    ).toBe(1);
    expect(h.onClone.mock.calls).toEqual([
      [{ source: "owner/name", parentDir: "/code" }],
    ]);
  });

  it.each([
    ["the hook", ({ children }: { children: ReactNode }) => children],
    ["StrictMode's double mount", StrictMode],
  ])(
    "at readiness, lands the newest of the requests still being taken, under %s",
    async (_name, wrapper) => {
      h.take.mockResolvedValueOnce(clone("older"));
      const view = render(<Host ready={false} />, { wrapper });
      await flush();
      const second = deferred<LaunchRequest | null>();
      const third = deferred<LaunchRequest | null>();
      h.take
        .mockReturnValueOnce(second.promise)
        .mockReturnValueOnce(third.promise);
      h.emit?.();
      h.emit?.();
      view.rerender(<Host ready />);
      await flush();
      expect(h.onClone, "the first, stored").not.toHaveBeenCalled();
      second.resolve(clone("newer"));
      await flush();
      expect(h.onClone, "the second, just answered").not.toHaveBeenCalled();
      third.resolve(clone("newest"));
      await flush();
      expect(h.onClone.mock.calls).toEqual([
        [{ source: "newest", parentDir: "C:\\code" }],
      ]);
    },
  );

  it("lands the stored request when the take in flight at readiness fails", async () => {
    h.take.mockResolvedValueOnce(clone("owner/name"));
    const view = render(<Host ready={false} />);
    await flush();
    let fail: (e: Error) => void = () => undefined;
    h.take.mockReturnValueOnce(
      new Promise((_, reject) => {
        fail = reject;
      }),
    );
    h.emit?.();
    view.rerender(<Host ready />);
    await flush();
    expect(h.onClone).not.toHaveBeenCalled();
    fail(new Error("no transport"));
    await flush();
    expect(h.onClone).toHaveBeenCalledTimes(1);
  });

  it("lands once when the take answers after StrictMode's first cleanup", async () => {
    const taken = deferred<LaunchRequest | null>();
    h.take.mockReturnValueOnce(taken.promise);
    render(
      <StrictMode>
        <Host />
      </StrictMode>,
    );
    await flush();
    expect(openedPaths()).toEqual([]);
    taken.resolve(open("/repo"));
    await flush();
    expect(openedPaths(), "called once").toEqual(["/repo"]);
    // The first setup's listener arrived after its cleanup.
    expect(h.listen).toHaveBeenCalledTimes(2);
    expect(h.unlisten).toHaveBeenCalledTimes(1);
  });

  it("takes again on every event", async () => {
    render(<Host />);
    await flush();
    expect(h.listen.mock.calls.map(([name]) => name)).toEqual([
      "launch-request",
    ]);
    h.take.mockResolvedValueOnce(open("/a"));
    h.emit?.();
    await flush();
    h.take.mockResolvedValueOnce(open("/b"));
    h.emit?.();
    await flush();
    expect(openedPaths()).toEqual(["/a", "/b"]);
  });

  it("takes once more when the listener has registered", async () => {
    const registered = deferred<() => void>();
    h.listen.mockReturnValueOnce(registered.promise);
    render(<Host />);
    await flush();
    // Handed over after the mount take read an empty slot; its event reached
    // no listener.
    h.take.mockResolvedValueOnce(open("/between"));
    registered.resolve(h.unlisten);
    await flush();
    expect(openedPaths()).toEqual(["/between"]);
  });

  it("lands only the newer request the take after registration brought", async () => {
    const registered = deferred<() => void>();
    h.listen.mockReturnValueOnce(registered.promise);
    h.take.mockResolvedValueOnce(clone("older"));
    // As in the app: the dialog a clone opens would refuse the next request.
    const node = document.createElement("div");
    node.setAttribute("data-slot", "dialog-content");
    node.setAttribute("data-open", "");
    h.onClone.mockImplementation(() => document.body.append(node));
    try {
      render(<Host />);
      await flush();
      expect(h.onClone, "held for the listener").not.toHaveBeenCalled();
      h.take.mockResolvedValueOnce(clone("newer"));
      registered.resolve(h.unlisten);
      await flush();
      expect(h.onClone.mock.calls).toEqual([
        [{ source: "newer", parentDir: "C:\\code" }],
      ]);
      expect(toasts()).toEqual([]);
    } finally {
      node.remove();
    }
  });

  it("lands only the newer request handed over during the listener's take", async () => {
    const empty = deferred<LaunchRequest | null>();
    const newer = deferred<LaunchRequest | null>();
    h.take
      .mockResolvedValueOnce(clone("older"))
      .mockReturnValueOnce(empty.promise)
      .mockReturnValueOnce(newer.promise);
    const dialog = document.createElement("div");
    dialog.setAttribute("data-slot", "dialog-content");
    dialog.setAttribute("data-open", "");
    h.onClone.mockImplementation(() => document.body.append(dialog));
    try {
      render(<Host />);
      await flush();
      expect(h.take, "the listener's take is out").toHaveBeenCalledTimes(2);
      h.emit?.();
      empty.resolve(null);
      await flush();
      newer.resolve(open("/newer"));
      await flush();
      expect(toasts()).toEqual([]);
      expect(h.onClone).not.toHaveBeenCalled();
      expect(openedPaths()).toEqual(["/newer"]);
    } finally {
      dialog.remove();
    }
  });

  it.each([
    ["rejects", () => Promise.reject(new Error("no event plugin"))],
    [
      "throws",
      () => {
        throw new Error("no internals");
      },
    ],
  ])("isn't held by a listen that %s", async (_how, fail) => {
    h.listen.mockImplementationOnce(fail);
    h.take.mockResolvedValueOnce(clone("owner/name"));
    render(<Host />);
    await flush();
    expect(h.onClone).toHaveBeenCalledTimes(1);
  });

  it("lands two hand-offs in the order they were asked for", async () => {
    render(<Host />);
    await flush();
    const first = deferred<LaunchRequest | null>();
    h.take
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(open("/second"));
    h.emit?.();
    h.emit?.();
    await flush();
    first.resolve(open("/first"));
    await flush();
    expect(openedPaths()).toEqual(["/first", "/second"]);
  });

  it("stops listening when its host unmounts", async () => {
    const view = render(<Host />);
    await flush();
    view.unmount();
    expect(h.unlisten).toHaveBeenCalledTimes(1);
  });

  it("shows nothing for an empty slot, a failed take or a failed listen", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      h.take
        .mockRejectedValueOnce(new Error("no transport"))
        .mockRejectedValueOnce({ kind: "io", message: "slot is gone" });
      const failedTakes = render(<Host />);
      await flush();
      expect(h.take).toHaveBeenCalledTimes(2);
      // A failed take doesn't end the chain.
      h.take.mockResolvedValueOnce(open("/after"));
      h.emit?.();
      await flush();
      expect(openedPaths()).toEqual(["/after"]);
      failedTakes.unmount();

      h.listen.mockRejectedValueOnce(new Error("no event plugin"));
      const rejected = render(<Host />);
      await flush();
      rejected.unmount();
      h.listen.mockImplementationOnce(() => {
        throw new Error("no internals");
      });
      render(<Host />);
      await flush();
      expect(openedPaths()).toEqual(["/after"]);
      expect(h.onClone).not.toHaveBeenCalled();
      expect(toasts()).toEqual([]);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});

describe("a request that had to wait", () => {
  const invalid: LaunchRequest = { kind: "invalid", message: "Can't use it." };
  const navigate = () => {
    h.moves += 1;
  };
  const openAnother = () => {
    h.opens += 1;
  };
  const landed = () => [
    ...openedPaths(),
    ...h.onClone.mock.calls.map(([prefill]) => prefill.source),
  ];

  it.each([
    { request: open("/r"), since: "a navigation", act: navigate, lands: [] },
    { request: open("/r"), since: "an open", act: openAnother, lands: [] },
    {
      request: clone("o/n"),
      since: "a navigation",
      act: navigate,
      lands: ["o/n"],
    },
    { request: clone("o/n"), since: "an open", act: openAnother, lands: [] },
  ])(
    "$request.kind after $since lands $lands, and says nothing",
    async ({ request, act: meanwhile, lands }) => {
      h.take.mockResolvedValueOnce(request);
      const view = render(<Host ready={false} />);
      await flush();
      meanwhile();
      view.rerender(<Host ready />);
      await flush();
      expect(landed()).toEqual(lands);
      expect(toasts()).toEqual([]);
    },
  );

  it("is dropped without a word under an open dialog too", async () => {
    h.take.mockResolvedValueOnce(open("/r"));
    const view = render(<Host ready={false} dialog />);
    await flush();
    navigate();
    view.rerender(<Host ready dialog />);
    await flush();
    expect(landed()).toEqual([]);
    expect(toasts()).toEqual([]);
  });

  it("shows an unusable launch's message whatever came since", async () => {
    h.take.mockResolvedValueOnce(invalid);
    const view = render(<Host ready={false} />);
    await flush();
    navigate();
    openAnother();
    view.rerender(<Host ready />);
    await flush();
    expect(vi.mocked(toast.error).mock.calls).toEqual([["Can't use it."]]);
  });

  it("is judged from its own arrival, not from the one it replaced", async () => {
    h.take.mockResolvedValueOnce(open("/older"));
    const view = render(<Host ready={false} />);
    await flush();
    openAnother();
    h.take.mockResolvedValueOnce(open("/newer"));
    h.emit?.();
    await flush();
    view.rerender(<Host ready />);
    await flush();
    expect(landed()).toEqual(["/newer"]);
  });

  it.each([
    ["on its own", false],
    ["behind another take", true],
  ])(
    "is dropped when another repository was opened before it was taken, %s",
    async (_how, queued) => {
      const slow = deferred<LaunchRequest | null>();
      h.take.mockReturnValueOnce(slow.promise);
      if (queued) h.take.mockResolvedValueOnce(open("/r"));
      // A failed one, so no take of the listener's follows.
      if (!queued)
        h.listen.mockImplementationOnce(() => Promise.reject(new Error("no")));
      render(<Host />);
      await flush();
      expect(h.take, "one in flight").toHaveBeenCalledTimes(1);
      openAnother();
      slow.resolve(queued ? null : open("/r"));
      await flush();
      expect(h.take).toHaveBeenCalledTimes(queued ? 2 : 1);
      expect(landed()).toEqual([]);
      expect(toasts()).toEqual([]);
    },
  );

  it("is judged from the newest hand-off when an earlier one's take brings it", async () => {
    const slow = deferred<LaunchRequest | null>();
    h.take.mockReturnValueOnce(slow.promise);
    render(<Host />);
    await flush();
    openAnother();
    // Its hand-off replaced the one the queued take was called for.
    h.emit?.();
    h.take.mockResolvedValueOnce(open("/newest"));
    slow.resolve(null);
    await flush();
    expect(landed()).toEqual(["/newest"]);
  });

  it("isn't judged like that once the app is ready: an earlier hand-off's landing drops nothing", async () => {
    render(<Host />);
    await flush();
    h.take.mockResolvedValueOnce(open("/first"));
    h.emit?.();
    await flush();
    const second = deferred<LaunchRequest | null>();
    h.take.mockReturnValueOnce(second.promise);
    h.emit?.();
    await flush();
    // The first one's switch lands while the second is still being taken.
    navigate();
    second.resolve(open("/second"));
    await flush();
    expect(landed()).toEqual(["/first", "/second"]);
  });
});

describe("landing a request", () => {
  it.each([
    ["open", open("/repo")],
    ["clone", clone("owner/name")],
  ])("refuses %s while a dialog is open", async (_kind, request) => {
    render(<Host dialog />);
    await flush();
    expect(screen.getByRole("dialog")).toBeVisible();
    h.take.mockResolvedValueOnce(request);
    h.emit?.();
    await flush();
    expect(h.openByPath, "not called").not.toHaveBeenCalled();
    expect(h.onClone, "not called").not.toHaveBeenCalled();
    expect(h.claim).not.toHaveBeenCalled();
    expect(toasts()).toEqual([[REFUSAL]]);
    expect(screen.getByRole("dialog")).toBeVisible();
  });

  it.each([
    { claimHolds: true, dialog: true, lands: false, shown: [[REFUSAL]] },
    { claimHolds: true, dialog: false, lands: true, shown: [] },
    // Retired by a newer open or a navigation: silent, dialog or not.
    { claimHolds: false, dialog: true, lands: false, shown: [] },
  ])(
    "at the switch: claim holds $claimHolds, dialog open $dialog",
    async ({ claimHolds, dialog, lands, shown }) => {
      const switching = deferred<void>();
      const landed = vi.fn();
      h.openByPath.mockImplementationOnce(async (_path, _source, current) => {
        await switching.promise;
        const ok = current();
        landed(ok);
        return ok;
      });
      h.take.mockResolvedValueOnce(open("/repo"));
      const view = render(<Host />);
      await flush();
      expect(h.claim, "claimed at the request").toHaveBeenCalledTimes(1);
      view.rerender(<Host dialog={dialog} />);
      h.claimHolds = claimHolds;
      switching.resolve();
      await flush();
      expect(landed.mock.calls).toEqual([[lands]]);
      expect(toasts()).toEqual(shown);
    },
  );

  it("counts an open drawer as a dialog, and an open menu as none", async () => {
    const node = document.createElement("div");
    document.body.append(node);
    try {
      render(<Host />);
      await flush();
      node.setAttribute("data-slot", "drawer-content");
      node.setAttribute("data-state", "open");
      h.take.mockResolvedValueOnce(open("/repo"));
      h.emit?.();
      await flush();
      expect(openedPaths()).toEqual([]);
      expect(toasts()).toEqual([[REFUSAL]]);

      node.setAttribute("data-slot", "dropdown-menu-content");
      node.setAttribute("data-open", "");
      h.take.mockResolvedValueOnce(open("/repo"));
      h.emit?.();
      await flush();
      expect(openedPaths()).toEqual(["/repo"]);
      expect(toasts()).toEqual([[REFUSAL]]);
    } finally {
      node.remove();
    }
  });

  it("claims the open order before the Clone dialog, and passes the strings as received", async () => {
    h.take.mockResolvedValueOnce(
      clone(" git@github.com:owner/name.git ", "/home/me/my code/"),
    );
    render(<Host />);
    await flush();
    expect(h.onClone.mock.calls).toEqual([
      [
        {
          source: " git@github.com:owner/name.git ",
          parentDir: "/home/me/my code/",
        },
      ],
    ]);
    expect(h.claim).toHaveBeenCalledTimes(1);
    expect(h.claim.mock.invocationCallOrder[0]).toBeLessThan(
      h.onClone.mock.invocationCallOrder[0],
    );
    expect(h.openByPath).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "shows an unusable launch's message (dialog open: %s)",
    async (dialog) => {
      render(<Host dialog={dialog} />);
      await flush();
      h.take.mockResolvedValueOnce({
        kind: "invalid",
        message: "Can't use it.",
      });
      h.emit?.();
      await flush();
      expect(vi.mocked(toast.error).mock.calls).toEqual([["Can't use it."]]);
      expect(toasts()).toHaveLength(1);
      expect(h.openByPath).not.toHaveBeenCalled();
      expect(h.onClone).not.toHaveBeenCalled();
    },
  );

  it("announces the repository only once its switch landed", async () => {
    h.take.mockResolvedValueOnce(open("/repo/sub"));
    render(<Host />);
    await flush();
    expect(h.openByPath).toHaveBeenCalledTimes(1);
    expect(announceApp).not.toHaveBeenCalled();
    h.openByPath.mock.calls[0]?.[3].onApplied({ root: "/repo", name: "repo" });
    expect(vi.mocked(announceApp).mock.calls).toEqual([["Opened repo."]]);
  });
});
