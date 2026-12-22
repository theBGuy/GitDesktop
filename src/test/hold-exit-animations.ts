import { act } from "@testing-library/react";
import { onTestFinished } from "vitest";

/** Holds every exit animation until `release` or the test's end: jsdom has none,
 *  so Base UI drops a closing popup a frame later, which an await can outlast.
 *  Opening waits on the same hook, so hold after the popup is up. */
export function holdExitAnimations() {
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const original = Element.prototype.getAnimations;
  const animation = {
    finished,
    pending: false,
    playState: "running",
    effect: { getTiming: () => ({ duration: 100, iterations: 1 }) },
  };
  Element.prototype.getAnimations = () => [animation as unknown as Animation];
  /** Call it inside `act`: the closing popup unmounts on it. */
  const release = () => {
    Element.prototype.getAnimations = original;
    finish();
  };
  onTestFinished(() => act(async () => release()));
  return { release };
}
