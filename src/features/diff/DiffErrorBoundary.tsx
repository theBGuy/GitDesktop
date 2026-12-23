import {
  Component,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Button } from "@/components/ui/button";
import { trackCaughtError } from "@/lib/analytics";
import { focusIsLost } from "@/lib/focus-lost";
import { useReportPaneSettled } from "./diff-pane-hold";

interface Props {
  /** When this changes, a caught error is cleared (e.g. a new file/commit). */
  resetKey: string;
  /** Takes the focus a crash or Try again drops, since each unmounts the
   *  control that held it. Outside this boundary, so it outlives the crash. */
  landing?: RefObject<HTMLElement | null>;
  /** Runs when a crash is caught, for a host whose own controls act on what
   *  the crashed view drew. */
  onError?: () => void;
  children: ReactNode;
}

interface State {
  error: Error | null;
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
      <p className="text-xs">This file's diff couldn't be displayed.</p>
      <Button size="xs" variant="outline" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

/**
 * Contains crashes from the third-party diff renderer to the diff pane, so a
 * single bad diff can't take down the whole app. Selecting another file/commit
 * changes `resetKey` and clears the fallback.
 */
export class DiffErrorBoundary extends Component<Props, State> {
  state: State = { error: null };
  private landingFrame = 0;

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  /** Whether something held focus as a crash was about to take its view: focus
   *  nothing held is never taken. Read before the DOM changes. */
  getSnapshotBeforeUpdate(_prev: Props, prevState: State): boolean {
    return (
      this.state.error !== null && prevState.error === null && !focusIsLost()
    );
  }

  componentDidUpdate(prev: Props, prevState: State, focusHeld: boolean) {
    // A frame, so the controls `onError` takes away have left as well.
    if (focusHeld) {
      this.landingFrame = requestAnimationFrame(() => {
        if (focusIsLost())
          this.props.landing?.current?.focus({ preventScroll: true });
      });
    }
    // Only an error already showing: one the new key itself brought would just
    // throw again and be reported twice.
    if (prevState.error && prev.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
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
    this.setState({ error: null });
  };

  render() {
    if (this.state.error) {
      return <DiffFailed onRetry={this.retry} />;
    }
    return this.props.children;
  }
}
