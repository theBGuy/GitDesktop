import { onTestFinished } from "vitest";

/** Follows the mutation observers from here on; answers the nodes they watch.
 *  A diff watches its root for as long as its state holds it. */
export function watchedNodes() {
  const live = new Map<MutationObserver, Node>();
  const { observe, disconnect } = MutationObserver.prototype;
  const { prototype } = MutationObserver;
  prototype.observe = function (node, options) {
    live.set(this, node);
    observe.call(this, node, options);
  };
  prototype.disconnect = function () {
    live.delete(this);
    disconnect.call(this);
  };
  onTestFinished(() => void Object.assign(prototype, { observe, disconnect }));
  return () => [...live.values()];
}
