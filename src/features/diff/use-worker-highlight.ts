import { useEffect, useEffectEvent, useState } from "react";
import { withBlankContextSpaces } from "@/lib/git/diff-split";
import { type CutLine, NO_CUT_LINES, restsText } from "./cap-diff";
import type {
  HighlightWorkRequest,
  HighlightWorkResponse,
  WorkerAsts,
} from "./highlight-worker-shared";

export type { WorkerAsts } from "./highlight-worker-shared";

// One worker shared by every mounted diff on the main thread. Created lazily on
// the first enabled request; if construction throws (a headless/webview quirk
// where module workers aren't available) it's marked permanently unavailable
// and every future request fails open to the interim paint.
let worker: Worker | null = null;
let workerUnavailable = false;
let nextId = 1;

// Module scope: the React Compiler can't lower an update of a module global
// inside a hook, so the mint lives outside the compiled function.
function mintRequestId(): number {
  return nextId++;
}

// Per-request handlers, keyed by request id, so multiple mounted hook instances
// share the one worker without leaking listeners: the single onmessage below
// dispatches each response to (and removes) its handler. A response with no
// registered handler (the requester unmounted) is simply dropped.
const handlers = new Map<number, (res: HighlightWorkResponse) => void>();

function getWorker(): Worker | null {
  if (worker) return worker;
  if (workerUnavailable) return null;
  try {
    worker = new Worker(new URL("./highlight-worker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = (e: MessageEvent<HighlightWorkResponse>) => {
      const handler = handlers.get(e.data.id);
      if (handler) {
        handlers.delete(e.data.id);
        handler(e.data);
      }
    };
    // A worker that dies at module-init (bad import, OOM) or on a malformed
    // message would otherwise leave `worker` non-null and every future request
    // posting into a corpse — interim paint forever, no signal. Mark it
    // unavailable and drain the pending handlers fail-open (result: null keeps
    // each requester on its interim paint, matching the behavior matrix).
    const fail = (kind: string) => (err: unknown) => {
      workerUnavailable = true;
      worker = null;
      console.warn(
        `[diff] highlight worker ${kind}; large Shiki diffs keep their interim paint`,
        err,
      );
      const pending = [...handlers.values()];
      handlers.clear();
      for (const handler of pending) handler({ id: -1, result: null });
    };
    worker.onerror = fail("crashed");
    worker.onmessageerror = fail("message failed to deserialize");
    return worker;
  } catch (err) {
    workerUnavailable = true;
    console.warn(
      "[diff] highlight worker unavailable; large diffs stay plain",
      err,
    );
    return null;
  }
}

interface WorkerHighlightArgs {
  enabled: boolean;
  filePath: string;
  text: string;
  cutLines: readonly CutLine[];
  lang: string | null;
  content: { old: string | null; new: string | null } | null;
  tmGrammar: object | null;
}

// Files past this size never engage the worker. The AST payload amplifies the
// text ~37× (measured), so 1.5MB of text ≈ 55MB of ASTs — the prudent ceiling
// for structured-clone transfer + main-thread rebuild until diff virtualization
// lands. The motivating ~1MB-tsx case stays covered; past it, the diff keeps its
// interim paint.
const WORKER_MAX_CHARS = 1_500_000;

/** What an answer was made for. The texts themselves, never a hash of them: the
 *  view draws the answer's own text, and two texts can share a hash. */
interface WorkerInputs {
  filePath: string;
  lang: string;
  text: string;
  /** The cut lines' rests as the worker gets them: long runs shortened, empty
   *  when they are left out. */
  rests: string;
  oldText: string;
  newText: string;
}

/**
 * Off-thread Shiki highlighting for over-budget Shiki-routed diffs. Returns the
 * per-side tokenized ASTs that become the view's `registerHighlighter` once they
 * land, or null until then (and forever if the worker is unavailable or the
 * tokenize fails) — the caller keeps its interim paint. Latest-wins: a response
 * for a superseded request (rapid file navigation) is discarded, so no
 * stale/wrong-file highlighting flashes in.
 */
export function useWorkerHighlight(
  args: WorkerHighlightArgs,
): WorkerAsts | null {
  const { filePath, lang, text } = args;
  // The size ceiling is enforced here, once, folded into engagement.
  const engaged = args.enabled && !!lang && text.length <= WORKER_MAX_CHARS;
  // Rests that would pass it stay behind, and the text goes alone.
  const allRests = restsText(args.cutLines);
  const restsFit = text.length + allRests.length <= WORKER_MAX_CHARS;
  const cutLines = restsFit ? args.cutLines : NO_CUT_LINES;
  const rests = restsFit ? allRests : "";
  // The whole files shape the request too (they're what gets tokenized). The
  // renderer takes a null side as an empty one.
  const oldText = args.content?.old ?? "";
  const newText = args.content?.new ?? "";

  const [result, setResult] = useState<
    (WorkerInputs & { asts: WorkerAsts }) | null
  >(null);
  const asts =
    engaged &&
    result !== null &&
    result.filePath === filePath &&
    result.lang === lang &&
    result.text === text &&
    result.rests === rests &&
    result.oldText === oldText &&
    result.newText === newText
      ? result.asts
      : null;

  // Post the request for `inputs` off the render path. An effect event reads the
  // LATEST `args`/`asts` without making them reactive — the effect below
  // re-fires only when an input or engagement changes, never on unrelated arg
  // identity churn. The app theme is deliberately absent — token colors are CSS
  // variables, so a toggle must NOT re-request (that cost a full rebuild
  // through an unhighlighted flash). Returns the request id for the
  // effect's cleanup to disarm, or null when nothing was posted (result
  // already in hand, or the worker is unavailable → interim paint).
  const postRequest = useEffectEvent((inputs: WorkerInputs): number | null => {
    // Already have this exact result — don't re-post.
    if (asts) return null;

    const w = getWorker();
    if (!w) return null; // unavailable → keeps interim paint

    const id = mintRequestId();
    const req: HighlightWorkRequest = {
      id,
      filePath: inputs.filePath,
      lang: inputs.lang,
      // The renderer's own input (createDiffFile), so the worker parses what the
      // view draws and its side texts match; `inputs` keeps the text as it came.
      hunkText: withBlankContextSpaces(inputs.text),
      cutLines,
      content: args.content,
      tmGrammar: args.tmGrammar,
    };
    handlers.set(id, (res) => {
      // Latest-wins: a superseded request's handler was already deleted by its
      // cleanup (onmessage and the crash-drain both go through the map), so
      // reaching here means this response is for the request we last sent. A
      // null result (tokenize failure) leaves the interim paint.
      if (res.result) setResult({ ...inputs, asts: res.result });
    });
    w.postMessage(req);
    return id;
  });

  useEffect(() => {
    if (!engaged) return;
    const id = postRequest({
      filePath,
      lang,
      text,
      rests,
      oldText,
      newText,
    });
    if (id === null) return;
    return () => {
      // Disarm the pending handler so a late reply for a superseded/unmounted
      // request is dropped by the onmessage map lookup (and the map doesn't leak).
      handlers.delete(id);
    };
  }, [engaged, filePath, lang, text, rests, oldText, newText]);

  return asts;
}
