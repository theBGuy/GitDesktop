import {
  Component,
  createRef,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Button } from "@/components/ui/button";
import { trackCaughtError } from "@/lib/analytics";
import { focusIsLost } from "@/lib/focus-lost";
import { useReportPaneSettled } from "./diff-pane-hold";
import { DIFF_FAILED_MESSAGE } from "./diff-resting-message";

interface Props {
  /** When this changes, a caught error is cleared (e.g. a new file). */
  resetKey: string;
  /** Takes the focus dropped when the error pane appears or goes, since each
   *  unmounts the control that held it. Outside this boundary, so it outlives
   *  the crash. */
  landing?: RefObject<HTMLElement | null>;
  /** Runs when a crash is caught, for a host whose own controls act on what
   *  the crashed view drew. */
  onError?: () => void;
  children: ReactNode;
}

interface State {
  error: Error | null;
  /** The `resetKey` that `error` was caught under; null until it is read. */
  errorKey: string | null;
}

const NO_ERROR: State = { error: null, errorKey: null };

/** The newest landing asked for by any boundary: focus an earlier one lost has
 *  moved on since, so only this one lands. */
let lastLanding = 0;

/** The last marker ahead of `el` whose parent holds it too, or null. A control
 *  after a boundary in its parent reads as inside it: harmless while no parent
 *  holds two boundaries, since only focus that was lost is ever landed. */
function markerOf(el: Element | null): Element | null {
  let found: Element | null = null;
  for (const marker of document.querySelectorAll("[data-diff-boundary]"))
    if (
      el !== null &&
      marker.parentElement?.contains(el) &&
      marker.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING
    )
      found = marker;
  return found;
}

/** The fallback. It is final until the next press or `resetKey`, so a slot
 *  waiting on this pane counts it as settled. */
function DiffFailed({
  onRetry,
}: {
  onRetry: (e: MouseEvent<HTMLButtonElement>) => void;
}) {
  useReportPaneSettled(true);
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-muted-foreground">
      <p className="text-xs">{DIFF_FAILED_MESSAGE}</p>
      <Button size="xs" variant="outline" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

/**
 * Contains crashes from the third-party diff renderer to the diff pane, so a
 * single bad diff can't take down the whole app. The fallback stays until Try
 * again or a changed `resetKey`: two diffs that share a key share it.
 */
export class DiffErrorBoundary extends Component<Props, State> {
  state: State = NO_ERROR;
  private landingFrame = 0;
  private readonly marker = createRef<HTMLSpanElement>();

  static getDerivedStateFromError(error: Error): State {
    return { error, errorKey: null };
  }

  /** Drops an error of another key in the render that brings the new one: an
   *  `<Activity>` show runs no `componentDidUpdate`, so a clear there would
   *  miss a key changed while hidden. */
  static getDerivedStateFromProps(props: Props, state: State): State | null {
    if (state.error === null || state.errorKey === props.resetKey) return null;
    return state.errorKey === null
      ? { error: state.error, errorKey: props.resetKey }
      : NO_ERROR;
  }

  /** Whether something held focus as the error pane was about to appear, change
   *  or go: focus nothing held, or that sits in another boundary, is never
   *  taken. Compares the whole state, since a second crash can throw the same
   *  error object and still remount the pane. */
  getSnapshotBeforeUpdate(_prev: Props, prevState: State): boolean {
    if (this.state === prevState || focusIsLost()) return false;
    const holder = markerOf(document.activeElement);
    return holder === null || holder === this.marker.current;
  }

  componentDidUpdate(_prev: Props, _prevState: State, focusHeld: boolean) {
    if (!focusHeld) return;
    cancelAnimationFrame(this.landingFrame);
    const landing = ++lastLanding;
    // A frame, so the controls `onError` takes away have left as well.
    this.landingFrame = requestAnimationFrame(() => {
      if (landing === lastLanding && focusIsLost())
        this.props.landing?.current?.focus({ preventScroll: true });
    });
  }

  componentDidCatch(error: Error) {
    console.error("Diff render failed:", error);
    // Caught here, it never reaches the app-level boundary's report.
    trackCaughtError(error, false);
    this.props.onError?.();
  }

  componentWillUnmount() {
    cancelAnimationFrame(this.landingFrame);
  }

  private readonly retry = (e: MouseEvent<HTMLButtonElement>) => {
    if (document.activeElement === e.currentTarget)
      this.props.landing?.current?.focus({ preventScroll: true });
    this.setState(NO_ERROR);
  };

  render() {
    return (
      <>
        {/* A marker, not a wrapper: hosts observe the size of their scroller's
            direct children, and a `display: contents` box has none. */}
        <span ref={this.marker} hidden data-diff-boundary="" />
        {this.state.error ? (
          <DiffFailed onRetry={this.retry} />
        ) : (
          this.props.children
        )}
      </>
    );
  }
}
