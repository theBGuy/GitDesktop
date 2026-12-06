import {
  Component,
  lazy,
  type ReactNode,
  type Ref,
  Suspense,
  startTransition,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { LazyPanelFallback } from "@/components/lazy-panel-fallback";
import {
  cancelTerminalFocus,
  requestTerminalFocus,
  subscribeTerminalDisplay,
  terminalProcessLive,
} from "@/features/terminal/sessions";

const DISPLAY_FAILED = "The terminal display didn't load.";
const STILL_RUNNING = "What's running here is still running.";

/**
 * The terminal display's failure block with its Retry, shared by the view's
 * own xterm load (Terminal.tsx) and its chunk load (`LazyTerminal`). It lives
 * outside the view's chunk, which may be the part that failed. The second
 * sentence shows only while the session's process may still be running.
 */
export function TerminalDisplayFailure({
  sessionId,
  retrying,
  onRetry,
  ref,
}: {
  sessionId: string;
  retrying: boolean;
  onRetry: () => void;
  ref?: Ref<HTMLDivElement>;
}) {
  const live = useSyncExternalStore(subscribeTerminalDisplay, () =>
    terminalProcessLive(sessionId),
  );
  // Safe centering and its own scroll: a short dock would otherwise push the
  // block over the dock's header and clip Retry.
  return (
    <div
      ref={ref}
      className="flex h-full flex-col items-center justify-center-safe gap-2 overflow-y-auto px-4 py-2 text-center text-xs text-muted-foreground"
    >
      <p role="status">
        {live ? `${DISPLAY_FAILED} ${STILL_RUNNING}` : DISPLAY_FAILED}
      </p>
      <DisabledReasonButton
        size="sm"
        variant="secondary"
        disabled={retrying}
        reason={retrying ? "Loading the terminal display" : null}
        onClick={onRetry}
      >
        {retrying ? "Retrying…" : "Retry"}
      </DisabledReasonButton>
    </div>
  );
}

type TerminalModule = {
  default: typeof import("@/features/terminal/Terminal").Terminal;
};

/** A failed load of the view's chunk (its JS or the stylesheet it imports),
 *  the one error `TerminalLoadBoundary` shows; any other passes on. */
class TerminalLoadError extends Error {
  readonly reason: unknown;
  constructor(reason: unknown) {
    super("The terminal view didn't load");
    this.reason = reason;
  }
}

function loadTerminalView(): Promise<TerminalModule> {
  return import("@/features/terminal/Terminal").then(
    (m) => ({ default: m.Terminal }),
    (reason: unknown) => {
      throw new TerminalLoadError(reason);
    },
  );
}

/** The view every host renders; React.lazy keeps a rejection for good, so
 *  the first successful Retry replaces a failed one here for every host. */
let sharedView = lazy(loadTerminalView);
const sharedViewListeners = new Set<() => void>();

function publishSharedView(next: typeof sharedView): void {
  sharedView = next;
  for (const listener of sharedViewListeners) listener();
}

/** Sessions whose launch focus request a failed view's block has retired. */
const retiredUnder = new WeakMap<object, Set<string>>();

interface BoundaryProps {
  sessionId: string;
  className?: string;
  /** The lazy view rendered; a new one clears a caught load failure. */
  view: unknown;
  retrying: boolean;
  onRetry: () => void;
  children: ReactNode;
}

interface BoundaryState {
  /** What the subtree threw, boxed so any thrown value counts. */
  caught: { error: unknown } | null;
  view: unknown;
}

class TerminalLoadBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { caught: null, view: this.props.view };

  /** Whether the failure block held focus when it was removed. */
  private retryHeldFocus = false;

  static getDerivedStateFromError(error: unknown): Partial<BoundaryState> {
    return { caught: { error } };
  }

  static getDerivedStateFromProps(
    props: BoundaryProps,
    state: BoundaryState,
  ): Partial<BoundaryState> | null {
    return props.view === state.view
      ? null
      : { caught: null, view: props.view };
  }

  componentDidCatch(error: unknown): void {
    if (!(error instanceof TerminalLoadError)) return;
    console.warn("The terminal view didn't load:", error.reason);
    // The failure first showing for this session retires a focus request
    // armed before it (a launch's), which a later mount of the recovered view
    // would otherwise consume; one armed while it shows is kept.
    const view = this.props.view as object;
    const retired = retiredUnder.get(view) ?? new Set<string>();
    retiredUnder.set(view, retired);
    if (!retired.has(this.props.sessionId)) {
      retired.add(this.props.sessionId);
      cancelTerminalFocus(this.props.sessionId);
    }
  }

  // A successful Retry removes the block under the user's focus; the
  // terminal it revealed takes that focus instead of `<body>`, as in
  // Terminal.tsx. Read in the ref cleanup, just before the node goes.
  private failureRef = (node: HTMLDivElement | null) => () => {
    this.retryHeldFocus =
      node !== null && node.contains(document.activeElement);
  };

  // Runs before the revealed view attaches (a passive effect), which places
  // the terminal and consumes the request.
  componentDidUpdate(_: BoundaryProps, prev: BoundaryState): void {
    if (!prev.caught || this.state.caught) return;
    const handOff =
      this.retryHeldFocus && document.activeElement === document.body;
    this.retryHeldFocus = false;
    if (handOff) requestTerminalFocus(this.props.sessionId);
  }

  render() {
    const { caught } = this.state;
    const { className } = this.props;
    if (!caught) return this.props.children;
    // Anything but a chunk load goes on to the app's boundary, as before.
    if (!(caught.error instanceof TerminalLoadError)) throw caught.error;
    return (
      <div className={className}>
        <TerminalDisplayFailure
          ref={this.failureRef}
          sessionId={this.props.sessionId}
          retrying={this.props.retrying}
          onRetry={this.props.onRetry}
        />
      </div>
    );
  }
}

/**
 * Loads the terminal view (Terminal.tsx) on first use and shows session
 * `sessionId` in it. A failed chunk load shows the display failure in place of
 * the view, never the app's error screen; its Retry imports the chunk again
 * and swaps a fresh lazy view into every host. The process keeps running
 * throughout.
 */
export function LazyTerminal({
  sessionId,
  className,
  loadingName,
}: {
  sessionId: string;
  className?: string;
  /** Names the wait for a screen reader: "Loading <loadingName>…". */
  loadingName: string;
}) {
  const [View, setView] = useState(() => sharedView);
  const [retrying, setRetrying] = useState(false);

  // Follows the shared view, so any host's successful Retry reaches this one;
  // a transition keeps the block on screen while the new lazy view resolves,
  // instead of the loading fallback.
  useEffect(() => {
    const sync = () => startTransition(() => setView(() => sharedView));
    sharedViewListeners.add(sync);
    sync();
    return () => {
      sharedViewListeners.delete(sync);
    };
  }, []);

  const retry = () => {
    setRetrying(true);
    loadTerminalView().then(
      (mod) => {
        startTransition(() => {
          if (sharedView === View)
            publishSharedView(lazy(() => Promise.resolve(mod)));
          setView(() => sharedView);
          setRetrying(false);
        });
      },
      () => setRetrying(false),
    );
  };

  return (
    <Suspense
      fallback={
        <LazyPanelFallback name={loadingName} className="min-h-0 flex-1 p-1" />
      }
    >
      <TerminalLoadBoundary
        sessionId={sessionId}
        className={className}
        view={View}
        retrying={retrying}
        onRetry={retry}
      >
        <View sessionId={sessionId} className={className} />
      </TerminalLoadBoundary>
    </Suspense>
  );
}
