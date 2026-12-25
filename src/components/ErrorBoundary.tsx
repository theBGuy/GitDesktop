import { Component, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { trackCaughtError } from "@/lib/analytics";

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error): void {
    // The first report of an error object wins, so one that later reaches another
    // reporter (a window listener, a catch) stays counted once, as fatal.
    trackCaughtError(error, true);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex h-screen flex-col items-center justify-center gap-3 p-8">
          <p className="text-sm font-medium">Something went wrong</p>
          <p className="max-w-lg text-center text-xs text-muted-foreground">
            {this.state.error.message}
          </p>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => this.setState({ error: null })}>
              Try again
            </Button>
            {/* Escape hatch when the error is deterministic and "Try again" just
                re-renders into the same crash — a full reload resets everything. */}
            <Button
              size="sm"
              variant="outline"
              onClick={() => window.location.reload()}
            >
              Reload
            </Button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
