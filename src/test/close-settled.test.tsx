// When `useCloseSettled` answers that a menu or dialog is gone: at once for one that closed
// long ago, whether its owner is still mounted or not.
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useCloseSettled } from "@/features/repository/publish-confirm";

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame"],
  });
});
afterEach(() => {
  vi.useRealTimers();
});

const mount = () =>
  renderHook(({ open }) => useCloseSettled(open), {
    initialProps: { open: true },
  });
/** Asks, and tells whether the answer came without any time passing. */
async function answersAtOnce(waitClosed: () => Promise<void>) {
  const answered = vi.fn();
  void waitClosed().then(answered);
  await act(async () => undefined);
  return { now: answered.mock.calls.length === 1, answered };
}

it.each([false, true])(
  "at once after its close was reported, unmounted since: %s",
  async (isUnmounted) => {
    const { result, rerender, unmount } = mount();
    const { waitClosed } = result.current;
    rerender({ open: false });
    result.current.onOpenChangeComplete(false);
    vi.runOnlyPendingTimers();
    if (isUnmounted) unmount();
    expect(await answersAtOnce(waitClosed)).toMatchObject({ now: true });
  },
);

it("at its limit when it was unmounted before its close was reported", async () => {
  const { result, rerender, unmount } = mount();
  const { waitClosed } = result.current;
  rerender({ open: false });
  unmount();
  const { now, answered } = await answersAtOnce(waitClosed);
  expect(now).toBe(false);
  await vi.advanceTimersByTimeAsync(499);
  expect(answered).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(answered).toHaveBeenCalledTimes(1);
});
