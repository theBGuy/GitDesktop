import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { createAiClient, MissingApiKeyError } from "@/lib/ai/client";
import { createRunCleaner, foldersKnown } from "@/lib/ai/own-folders";
import { normPath } from "@/lib/git/path";
import { loadSettings } from "@/lib/settings/api";
import { refuseInDoubt } from "@/lib/settings/trust";
import { repoNameFromPath } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";
import { toastError, toastErrorWithNote } from "@/lib/toast";

export type Settings = Awaited<ReturnType<typeof loadSettings>>;

/** Why a create dialog's controls that would revise the draft being sent
 *  (Generate, the reviewer notes' Clear) hold while its own create is in flight:
 *  the draft has already been sent, and the settle closes the dialog holding it. */
export const CREATE_PENDING_GENERATE_REASON = "Wait for the create to finish";

export interface AiStreamRequest {
  system: string;
  prompt: string;
  /** The output is file content or data, so nothing in it is rewritten; omitted, it
   *  is prose and loses its links to local files and the user's own folders. */
  verbatim?: boolean;
}

/**
 * The streaming-AI scaffold shared by the PR-description and issue-draft
 * generators (and reusable by other one-shot generators): owns the
 * AbortController, the `generating` flag, settings load, client creation, the
 * for-await accumulation loop, and the MissingApiKeyError / error toasts.
 *
 * `buildRequest` does its own context fetch + prompt build (handed the run's
 * abort signal) and may return null to bail silently (after toasting itself).
 * `onChunk` fires with the cumulative text per delta for live previews. `run`
 * resolves with the final text, or null if it bailed / aborted / errored, so the
 * caller can parse the result. Both are cleaned unless the request is `verbatim`.
 * A caller whose parse can drop a fence cleans what it parsed again, since the
 * cleaner leaves text it reads as code alone.
 *
 * The one-shot generator path (`createAiClient`): HTTP providers stream over the
 * AI SDK, CLI providers stream from an agent-CLI subprocess through
 * `createAiClient`'s CLI branch — `repoPath` is forwarded to `client.stream` for
 * those (ignored by HTTP). Still intentionally separate from lib/ai/stream.ts's
 * `useAiTextStream` (the review path). CLI providers never throw
 * MissingApiKeyError — they're not in PROVIDERS_REQUIRING_KEY.
 */
export function useAiStream(repoPath: string) {
  const [generating, setGenerating] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const cancel = useCallback(() => abortRef.current?.abort(), []);

  const run = useCallback(
    async (
      buildRequest: (
        settings: Settings,
        signal: AbortSignal,
      ) => Promise<AiStreamRequest | null>,
      opts?: { onChunk?: (buffer: string) => void },
    ): Promise<string | null> => {
      const abort = new AbortController();
      abortRef.current = abort;
      setGenerating(true);
      try {
        const settings = await loadSettings();
        refuseInDoubt(settings);
        const request = await buildRequest(settings, abort.signal);
        if (!request) return null;
        const [client] = await Promise.all([
          createAiClient(settings.ai),
          request.verbatim ? undefined : foldersKnown(repoPath),
        ]);
        // Stopped during the wait: no request opens.
        if (abort.signal.aborted) return null;
        let buffer = "";
        // The whole buffer each time: a link can be split across chunks.
        const clean = request.verbatim ? null : createRunCleaner(repoPath);
        const cleaned = () => clean?.(buffer) ?? buffer;
        for await (const chunk of client.stream({
          system: request.system,
          prompt: request.prompt,
          abortSignal: abort.signal,
          repoPath,
        })) {
          // A stream may keep yielding after its abort (a provider that ignores
          // the signal), and the caller has moved on by then: nothing past the
          // abort reaches it, the final buffer included.
          if (abort.signal.aborted) break;
          buffer += chunk;
          opts?.onChunk?.(cleaned());
        }
        return abort.signal.aborted ? null : cleaned();
      } catch (e) {
        if (!abort.signal.aborted) {
          // The surface that started this run may be off-screen by now, so a
          // failure raised against another repo has to name the one it belongs to.
          const away =
            normPath(useUiStore.getState().repoPath ?? "") !==
            normPath(repoPath)
              ? `In ${repoNameFromPath(repoPath)}`
              : undefined;
          if (e instanceof MissingApiKeyError) {
            toast.error(e.message, {
              duration: 8000,
              description: away,
              action: {
                label: "Open settings",
                onClick: () => useUiStore.getState().openSettings("ai"),
              },
            });
          } else if (away) {
            toastErrorWithNote(e, away);
          } else {
            toastError(e);
          }
        }
        return null;
      } finally {
        setGenerating(false);
        abortRef.current = null;
      }
    },
    [repoPath],
  );

  return { generating, cancel, run };
}

/**
 * Cancels an in-flight generation when the entity on screen changes — the PR views
 * keep their edit dialog mounted across a switch, so a stream started on one PR would
 * otherwise keep writing into the next one's dialog.
 *
 * An EFFECT, not a render-time reset: cancelling aborts a live stream, and React may
 * discard and replay a render. The ref is seeded with the current identity, so
 * mounting cancels nothing, and it advances before the call so a re-render mid-cancel
 * can't fire twice. `cancel` rides an effect event, so a caller passing an unstable
 * function can't re-trigger the effect.
 */
export function useCancelOnIdentityChange(
  identity: string,
  cancel: () => void,
): void {
  const cancelNow = useEffectEvent(() => cancel());
  const activeFor = useRef(identity);
  useEffect(() => {
    if (activeFor.current === identity) return;
    activeFor.current = identity;
    cancelNow();
  }, [identity]);
}

/** Where a run that settles while its dialog is closed should surface. */
export interface FinishAndSurfaceOpts {
  /** toast.success title, e.g. "Pull request description ready". */
  readyTitle: string;
  /** Toast description, e.g. "It's waiting in the dialog." */
  readyDescription?: string;
  /** Reopens the surface (the toast's "View" action). Omit when no reliable
   *  reopen path exists from a toast. */
  reopen?: () => void;
}

/**
 * Closing a generator dialog never cancels its run, except a confirmed discard
 * through `discard()` — this decides where the result lands instead. A run
 * settling while the dialog is CLOSED latches skip-seed (the reopen keeps the
 * whole draft rather than resetting it) and, on success, toasts with a "View"
 * reopen; one settling while the dialog is OPEN is already visible in place, so
 * it latches nothing.
 *
 * The latch is a ref, so it survives an `<Activity>` tab hide (which tears down
 * effects but keeps refs) and dies with a true unmount, where nothing is left to
 * skip. The toast alone gates on effects being live, since after an unmount
 * there is no draft to promise — the accepted cost being that a run settling
 * while its host tab is hidden resurfaces silently on reopen instead of
 * toasting.
 *
 * A generation belongs to the repository it started in. `<RepositoryView>` is one
 * instance across repo switches, so the dialogs' state outlives the repo: a
 * switch therefore cancels the run and closes an open dialog (the
 * identity-cancel the edit views already use), while the toast's View re-checks
 * the live repo — reopening only in the repo the run belongs to, and naming it
 * otherwise. The latch is STAMPED with its run's repo and survives
 * navigation, so a pure detour — away and back without opening the dialog
 * elsewhere — still shows the waiting draft, which is what makes the toast's
 * "waiting in <repo>" promise true. It is released by whichever open consumes it
 * first: its own repo's, which shows the draft, or a FOREIGN repo's, because the
 * draft lives in the dialog's ONE shared form and the seed that runs for another
 * repo is the event that destroys it. The deliberate discards are the caller's
 * own: `consumeSkipSeed`, for a waiting draft with no live run, and `discard`,
 * which also aborts a live run and swallows its settle (a confirmed discard is
 * the one user close that cancels).
 * `shouldSkipSeed` is the seed guard rather than each caller's own
 * `generating ||`, because a run's own diff read is not abortable: a discarded
 * run can keep `generating` true until that read returns, and a reopen inside
 * that window must reseed.
 */
export function useFinishAndSurface(
  repoPath: string,
  open: boolean,
  opts: FinishAndSurfaceOpts & {
    /** This dialog's generation cancel, invoked on a repo change and by `discard`. */
    cancel: () => void;
    /** Whether a run is in flight, so the abort of a repo change or `discard`
     *  can be told from a later genuine settle. */
    generating: boolean;
    /** Closes the dialog. Called when the repo changes with it still open: the
     *  draft on screen belongs to the repo the user just left. */
    close?: () => void;
  },
): {
  /** Report a run settling; ok = a non-null result landed. */
  noteRunSettled: (ok: boolean) => void;
  /** Seed-guard predicate: true ⇒ the caller's seedOnOpen must return without
   *  reseeding. A live run justifies the skip only while it still belongs here —
   *  one discarded by an identity switch or `discard` does not; failing that, a
   *  settled-unseen latch does. Either way the FIRST open releases it: this
   *  repo's shows the draft, a foreign repo's destroys latch and toast along with
   *  the form its seed is about to reset. */
  shouldSkipSeed: (generating: boolean) => boolean;
  /** Discard the latch whatever it is stamped with, reporting whether one was
   *  there. `shouldSkipSeed` is the identity-CHECKED consumer; this is the drain
   *  for a caller that means to throw the waiting draft away — a draft request
   *  that outranks it, or the first seed after a confirmed discard. */
  consumeSkipSeed: () => boolean;
  /** The caller threw the draft away (a confirmed discard, an identity axis that
   *  moved on with a run live): abort the live run, swallow its settle (no latch,
   *  no ready toast), and drop a waiting latch with its toast. */
  discard: () => void;
} {
  const repo = normPath(repoPath);
  // Effects, never render-time ref writes: React may discard and replay a
  // render, and these flags are read from stream continuations outside render.
  // Both syncs are LAYOUT effects: a settle landing between the commit and a
  // passive flush would otherwise read the previous open state — missing the
  // latch, or toasting over a dialog that is back on screen.
  const openRef = useRef(open);
  useLayoutEffect(() => {
    openRef.current = open;
  }, [open]);
  const repoRef = useRef(repo);
  // The display name comes off the RAW path — the normalized key is lower-cased
  // for comparison only.
  const repoNameRef = useRef(repoNameFromPath(repoPath));
  useLayoutEffect(() => {
    repoRef.current = repo;
    repoNameRef.current = repoNameFromPath(repoPath);
  }, [repo, repoPath]);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // The repo key a settled-unseen draft is waiting for; null = no draft waiting.
  const latchRepoRef = useRef<string | null>(null);
  const readyToastIdRef = useRef<string | number | null>(null);
  // Set while an aborted run's settle is still owed (a repo switch or `discard`).
  // The abort's settle lands later, a microtask at best and seconds when the run
  // is still in its context fetch; one flag for every arming point keeps a second
  // abort before that settle idempotent.
  const discardedRunRef = useRef(false);

  // The ready toast is the latch's public face: once the draft has been
  // delivered, destroyed, or drained, a surviving View would reopen onto a
  // reseeded form and erase exactly what it promises.
  const retireReadyToast = () => {
    if (readyToastIdRef.current === null) return;
    toast.dismiss(readyToastIdRef.current);
    readyToastIdRef.current = null;
  };

  useCancelOnIdentityChange(repo, () => {
    // The latch is deliberately NOT cleared here: navigation alone destroys no
    // draft, so a detour back still shows it. The foreign seed that DOES destroy
    // it is what releases the latch. The flag keeps the aborted run from
    // re-latching its partial draft for the next repo's open.
    discardedRunRef.current = opts.generating;
    opts.cancel();
    // A dialog left open now targets the new repo while holding the old repo's
    // draft; closing hands the next open back to the seed.
    if (openRef.current) opts.close?.();
  });

  return {
    noteRunSettled: (ok: boolean) => {
      // Ahead of the open check: a swallowed settle is swallowed open or closed.
      if (discardedRunRef.current) {
        discardedRunRef.current = false;
        return;
      }
      if (openRef.current) return;
      // Stamped with the run's own repo: only that repo's seed may consume it,
      // so the draft is still there whenever the user comes back to it.
      const settleRepo = repoRef.current;
      latchRepoRef.current = settleRepo;
      if (!ok || !mountedRef.current) return;
      // The action outlives the repo the run belongs to, so it re-checks the
      // live repo rather than the one captured here. Sonner dismisses the toast
      // on any action click, so the mismatch arm has to say where the draft is
      // rather than swallow the user's only pointer to it.
      const settleRepoName = repoNameRef.current;
      const reopen = opts.reopen;
      readyToastIdRef.current = toast.success(opts.readyTitle, {
        description: opts.readyDescription,
        duration: 10_000,
        action: reopen
          ? {
              label: "View",
              onClick: () => {
                const live = normPath(useUiStore.getState().repoPath ?? "");
                if (live === settleRepo) reopen();
                else
                  toast.info(
                    `Waiting in ${settleRepoName} — switch back to see it.`,
                  );
              },
            }
          : undefined,
      });
    },
    shouldSkipSeed: (generating: boolean) => {
      // The latch stays unconsumed behind this short-circuit: a run that is
      // still ours will settle and latch, and that latch is for a later open.
      if (generating && !discardedRunRef.current) return true;
      // The REF, not the render closure: callers are effect events today, but a
      // long-lived closure would compare against a stale key.
      if (latchRepoRef.current !== repoRef.current) {
        // A foreign seed is about to run, and it resets the ONE shared form the
        // waiting draft lives in — so the latch dies here, with the draft.
        latchRepoRef.current = null;
        retireReadyToast();
        return false;
      }
      latchRepoRef.current = null;
      retireReadyToast();
      return true;
    },
    consumeSkipSeed: () => {
      const had = latchRepoRef.current !== null;
      latchRepoRef.current = null;
      retireReadyToast();
      return had;
    },
    discard: () => {
      discardedRunRef.current = opts.generating;
      opts.cancel();
      latchRepoRef.current = null;
      retireReadyToast();
    },
  };
}
