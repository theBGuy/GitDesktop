import { act } from "@testing-library/react";
import { vi } from "vitest";

/** Holds every animation frame until the test runs them: jsdom's frame is a
 *  short timer that an awaited rejection can outlast. */
export function holdFrames() {
  const queued = new Map<number, FrameRequestCallback>();
  let next = 0;
  const request = vi
    .spyOn(window, "requestAnimationFrame")
    .mockImplementation((cb) => {
      queued.set(++next, cb);
      return next;
    });
  const cancel = vi
    .spyOn(window, "cancelAnimationFrame")
    .mockImplementation((id) => {
      queued.delete(id);
    });
  return {
    count: () => queued.size,
    /** Runs every held frame in order, and in the same pass any frame they
     *  queue, which a browser would run on the next frame. */
    run: () =>
      act(() => {
        for (const [id, cb] of queued) {
          queued.delete(id);
          cb(performance.now());
        }
      }),
    /** Runs the oldest held frame alone. */
    runOldest: () =>
      act(() => {
        const oldest = queued.entries().next();
        if (oldest.done) return;
        const [id, cb] = oldest.value;
        queued.delete(id);
        cb(performance.now());
      }),
    restore: () => {
      request.mockRestore();
      cancel.mockRestore();
    },
  };
}
