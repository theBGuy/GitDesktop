// Analytics starts once, follows the last thing the settings said, and gets another chance
// when its id can't be read. The inbox beside it keeps its history through the same thing.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { putFile, resetDisk } from "./fixtures/settings-disk";

vi.setConfig({ testTimeout: 60_000 });

const h = vi.hoisted(() => ({
  ph: {
    init: vi.fn(),
    has_opted_out_capturing: vi.fn(() => false),
    opt_in_capturing: vi.fn(),
    opt_out_capturing: vi.fn(),
    startSessionRecording: vi.fn(),
    stopSessionRecording: vi.fn(),
    capture: vi.fn(),
    reset: vi.fn(),
  },
  success: vi.fn(),
  error: vi.fn(),
}));
vi.mock("posthog-js", () => ({ default: h.ph }));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: h.success, error: h.error }),
}));
vi.mock(
  "@/lib/app-store-lock",
  async () => (await import("./fixtures/settings-disk")).storeLock,
);
vi.mock("@/lib/tauri/invoke", async (original) =>
  (await import("./fixtures/settings-disk")).withStoreStep(await original()),
);
vi.mock("@/lib/automations/store", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/automations/store")>();
  return {
    ...actual,
    loadAutomations: async () => actual.normalizeAutomations(undefined),
  };
});

const FILE = "analytics.json";
const warn = vi.spyOn(console, "warn");
const unhandled = vi.fn();
const launch = async () => {
  vi.resetModules();
  return import("@/lib/analytics");
};
/** Holds the open of the id store until the returned call. */
function holdId() {
  const file = putFile(FILE, "{}");
  let end = () => undefined as void;
  file.wait = new Promise<void>((resolve) => {
    end = resolve;
  });
  return () => {
    file.wait = null;
    file.text = '{"distinct_id":"me"}';
    end();
  };
}

beforeEach(() => {
  resetDisk();
  vi.stubEnv("VITE_POSTHOG_KEY", "key");
  vi.stubEnv("VITE_POSTHOG_HOST", "https://eu.i.posthog.com");
  vi.clearAllMocks();
  h.ph.has_opted_out_capturing.mockReturnValue(false);
  warn.mockImplementation(() => undefined);
  process.on("unhandledRejection", unhandled);
});
afterEach(() => {
  process.off("unhandledRejection", unhandled);
  vi.unstubAllEnvs();
  expect(unhandled).not.toHaveBeenCalled();
});

describe("a start", () => {
  it("whose id can't be read ends quietly, and a later one works", async () => {
    const file = putFile(FILE, '{"distinct_id":"me"}');
    file.isLocked = true;
    const { initAnalytics, syncAnalytics, track } = await launch();
    await initAnalytics(true, false);
    expect(h.ph.init).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    track({ name: "screen_viewed", properties: { screen: "welcome" } });
    expect(h.ph.capture).not.toHaveBeenCalled();
    file.isLocked = false;
    await syncAnalytics(true, false);
    expect(h.ph.init).toHaveBeenCalledTimes(1);
    expect(h.ph.init.mock.calls[0][1].bootstrap).toEqual({ distinctID: "me" });
    expect(file.writes).toEqual([]);
    track({ name: "screen_viewed", properties: { screen: "welcome" } });
    expect(h.ph.capture).toHaveBeenCalledTimes(1);
  });

  it("whose library throws leaves nothing to send with, and a later one works", async () => {
    putFile(FILE, '{"distinct_id":"me"}');
    h.ph.init.mockImplementationOnce(() => {
      throw new Error("no");
    });
    const { initAnalytics, track } = await launch();
    await initAnalytics(true, true);
    expect(warn).toHaveBeenCalledTimes(1);
    track({ name: "screen_viewed", properties: { screen: "welcome" } });
    expect(h.ph.capture).not.toHaveBeenCalled();
    expect(h.ph.startSessionRecording).not.toHaveBeenCalled();
    await initAnalytics(true, true);
    expect(h.ph.init).toHaveBeenCalledTimes(2);
    expect(h.ph.startSessionRecording).toHaveBeenCalledTimes(1);
  });

  it("is shared by the calls that come while it runs", async () => {
    const letGo = holdId();
    const { initAnalytics } = await launch();
    const done: string[] = [];
    const calls = ["a", "b"].map((name) =>
      initAnalytics(true, false).then(() => {
        expect(h.ph.init).toHaveBeenCalledTimes(1);
        done.push(name);
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(done).toEqual([]);
    letGo();
    await Promise.all(calls);
    expect(h.ph.init).toHaveBeenCalledTimes(1);
  });

  it("gives up when the setting went off meanwhile", async () => {
    const letGo = holdId();
    const { initAnalytics, syncAnalytics, track } = await launch();
    const start = initAnalytics(true, true);
    await syncAnalytics(false, false);
    letGo();
    await start;
    expect(h.ph.init).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    track({ name: "screen_viewed", properties: { screen: "welcome" } });
    expect(h.ph.capture).not.toHaveBeenCalled();
    await syncAnalytics(true, false);
    expect(h.ph.init).toHaveBeenCalledTimes(1);
    expect(h.ph.startSessionRecording).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "records by the last setting, not the one it began with: %s",
    async (replay) => {
      const letGo = holdId();
      const { initAnalytics, syncAnalytics } = await launch();
      const start = initAnalytics(true, !replay);
      const sync = syncAnalytics(true, replay);
      letGo();
      await Promise.all([start, sync]);
      expect(h.ph.init).toHaveBeenCalledTimes(1);
      expect(h.ph.startSessionRecording).toHaveBeenCalledTimes(replay ? 1 : 0);
    },
  );

  it("opts back in, without an event, before it records", async () => {
    putFile(FILE, '{"distinct_id":"me"}');
    h.ph.has_opted_out_capturing.mockReturnValue(true);
    const { initAnalytics } = await launch();
    await initAnalytics(true, true);
    expect(h.ph.opt_in_capturing).toHaveBeenCalledExactlyOnceWith({
      captureEventName: false,
    });
    const [init, optIn, record] = [
      h.ph.init,
      h.ph.opt_in_capturing,
      h.ph.startSessionRecording,
    ].map((fn) => fn.mock.invocationCallOrder[0]);
    expect(init).toBeLessThan(optIn);
    expect(optIn).toBeLessThan(record);
  });

  it("has nothing to opt into without an opt-out", async () => {
    putFile(FILE, null);
    const { initAnalytics } = await launch();
    await initAnalytics(true, false);
    expect(h.ph.init).toHaveBeenCalledTimes(1);
    expect(h.ph.opt_in_capturing).not.toHaveBeenCalled();
  });
});

describe("a reset during a start that has read the old id", () => {
  async function resetMidStart() {
    const file = putFile(FILE, '{"distinct_id":"me"}');
    const analytics = await launch();
    let reset: Promise<void> | undefined;
    file.onGet = () => {
      file.onGet = null;
      reset = analytics.resetAnalyticsId();
      return new Promise((r) => setTimeout(r, 20));
    };
    const start = analytics.initAnalytics(true, false);
    await vi.waitFor(() => expect(reset).toBeDefined(), { interval: 1 });
    return { ...analytics, file, start, reset };
  }

  it("resets the library once it has started", async () => {
    const { file, start, reset } = await resetMidStart();
    await Promise.all([start, reset]);
    expect(h.ph.init.mock.calls[0]?.[1].bootstrap).toEqual({
      distinctID: "me",
    });
    expect(h.ph.reset).toHaveBeenCalledTimes(1);
    expect(file.memory.distinct_id).not.toBe("me");
  });

  it("keeps the new id when that start gives up", async () => {
    const { file, start, reset, syncAnalytics } = await resetMidStart();
    await syncAnalytics(false, false);
    await Promise.all([start, reset]);
    expect(h.ph.init).not.toHaveBeenCalled();
    expect(h.ph.reset).not.toHaveBeenCalled();
    expect(file.memory.distinct_id).not.toBe("me");
  });
});

describe("Reset analytics identity", () => {
  async function press() {
    vi.resetModules();
    const { SettingsScreen } = await import(
      "@/features/settings/SettingsScreen"
    );
    const { useUiStore } = await import("@/lib/stores/ui");
    Element.prototype.scrollIntoView ??= () => undefined;
    act(() => useUiStore.setState({ view: "settings" }));
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <SettingsScreen />
      </QueryClientProvider>,
    );
    await userEvent.click(
      await screen.findByRole("button", { name: "Reset analytics identity" }),
    );
  }

  it("says so when it can't, and changes nothing", async () => {
    const file = putFile(FILE, '{"distinct_id":"me"}');
    file.isLocked = true;
    await press();
    await waitFor(() => expect(h.error).toHaveBeenCalledTimes(1));
    expect(h.success).not.toHaveBeenCalled();
    expect(file.writes).toEqual([]);
    expect(file.text).toBe('{"distinct_id":"me"}');
  });

  it("says so when it did", async () => {
    const file = putFile(FILE, '{"distinct_id":"me"}');
    await press();
    await waitFor(() =>
      expect(h.success.mock.calls[0]?.[0]).toBe("Analytics identity reset"),
    );
    expect(h.error).not.toHaveBeenCalled();
    expect(file.memory.distinct_id).not.toBe("me");
  });
});

describe("the inbox", () => {
  it.each([
    ["is held", "isLocked"],
    ["is out of reach", "isAway"],
  ] as const)(
    "writes nothing over a file that %s, then adds to it",
    async (_, block) => {
      const old = {
        id: "old",
        kind: "ci-run",
        tone: "info",
        title: "old",
        ts: 1,
        read: true,
        repoPath: "C:/repos/beta",
        repoName: "beta",
      };
      vi.resetModules();
      const history = JSON.stringify({ items: [old] });
      const file = putFile("notifications.json", history);
      file.isAutoSaved = true;
      file[block] = true;
      const { pushNotification } = await import("@/lib/stores/notifications");
      const push = (title: string) =>
        pushNotification({
          kind: "ci-run",
          tone: "info",
          title,
          repoPath: "C:/repos/beta",
          repoName: "beta",
        });
      push("first");
      // Two tries, each closed after its pause.
      await waitFor(() => expect(file.reads).toBeGreaterThanOrEqual(3));
      await waitFor(() => expect(file.isOpen).toBe(false));
      expect(file.writes).toEqual([]);
      expect(file.text).toBe(history);
      file[block] = false;
      push("second");
      await waitFor(() => {
        const { items } = JSON.parse(file.text ?? "");
        const titles = items.map(({ title }: { title: string }) => title);
        expect(titles.sort()).toEqual(["first", "old", "second"]);
      });
    },
  );
});
