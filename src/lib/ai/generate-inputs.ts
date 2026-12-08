import {
  type FetchQueryOptions,
  onlineManager,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";

/** How long one generation waits for prompt inputs that are still loading. */
export const GENERATE_INPUT_WAIT_MS = 5_000;

/** One run's shared deadline for its prompt inputs. */
export interface InputWait {
  /** Resolves, never rejects, on the first of: the bound, the run's abort, stop(). */
  readonly ended: Promise<void>;
  /** True once `ended` has resolved. */
  readonly isEnded: () => boolean;
  readonly signal: AbortSignal;
}

/** Starts the run's one input deadline. `stop` ends the wait and releases its
 *  timer and abort listener. */
export function startInputWait(
  signal: AbortSignal,
  ms: number = GENERATE_INPUT_WAIT_MS,
): { wait: InputWait; stop: () => void } {
  let ended = false;
  let resolveEnded: (() => void) | undefined;
  const endedPromise = new Promise<void>((resolve) => {
    resolveEnded = resolve;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const end = () => {
    if (ended) return;
    ended = true;
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener("abort", end);
    resolveEnded?.();
  };
  if (signal.aborted) end();
  else {
    signal.addEventListener("abort", end);
    timer = setTimeout(end, ms);
  }
  return {
    wait: { ended: endedPromise, isEnded: () => ended, signal },
    stop: end,
  };
}

/** `work`'s value, or undefined when it rejects or the wait ends first. Never
 *  rejects. The handlers attach to `work` at the call, whatever the wait's
 *  state, so a `work` rejecting after the wait ended is still handled. */
export function raceInput<T>(
  work: Promise<T>,
  wait: InputWait,
): Promise<T | undefined> {
  const settled = work.then(
    (value): T | undefined => value,
    () => undefined,
  );
  if (wait.isEnded()) return Promise.resolve(undefined);
  return Promise.race([settled, wait.ended.then(() => undefined)]);
}

/** A query's answer for a prompt. Never rejects. Cached data at any age answers
 *  at once; a failed, paused or would-pause read answers undefined without a
 *  request; anything else joins or starts the read under the run's wait. A read
 *  would pause offline only under the "online" mode the client's defaults
 *  resolve for it, as query-core's own `canFetch` decides. The type names only
 *  what this reads; the factory's whole object (its tagged key and timings)
 *  still reaches `fetchQuery`. */
export function awaitQueryInput<T, TError, TKey extends QueryKey>(
  queryClient: QueryClient,
  options: Pick<
    FetchQueryOptions<T, TError, T, TKey>,
    "queryKey" | "queryFn" | "networkMode"
  >,
  wait: InputWait,
): Promise<T | undefined> {
  const state = queryClient.getQueryState<T>(options.queryKey);
  if (state && state.data !== undefined) return Promise.resolve(state.data);
  if (state?.status === "error" && state.fetchStatus === "idle")
    return Promise.resolve(undefined);
  const networkMode =
    queryClient.defaultQueryOptions(options).networkMode ?? "online";
  if (
    state?.fetchStatus === "paused" ||
    (!onlineManager.isOnline() && networkMode === "online")
  )
    return Promise.resolve(undefined);
  if (wait.isEnded()) return Promise.resolve(undefined);
  return raceInput(queryClient.fetchQuery(options), wait);
}
