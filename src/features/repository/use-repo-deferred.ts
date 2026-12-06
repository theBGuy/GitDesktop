import { useDeferredValue } from "react";

/** A detail pane's deferred selection, or the live one while it can't lag.
 *  A repository switch renders once with the new repository before deferred
 *  values catch up, so that render reads the live selection, which the store
 *  sets together with its repository; a null deferred value also reads live. */
export function useRepoDeferred<T>(
  value: T | null,
  repoPath: string | null,
): T | null {
  const deferred = useDeferredValue(value) ?? value;
  const deferredRepo = useDeferredValue(repoPath);
  return deferredRepo === repoPath ? deferred : value;
}
