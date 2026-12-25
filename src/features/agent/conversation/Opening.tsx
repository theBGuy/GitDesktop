import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAgentStore } from "@/features/agent/store";
import { presentError } from "@/lib/error-summary";

/** The start of a conversation, while it is read. */
function LoadingTurns() {
  return (
    <div className="mx-auto flex min-h-0 w-full max-w-223 flex-1 flex-col gap-3 overflow-hidden px-4 py-3.5">
      <span role="status" className="sr-only">
        Loading the conversation…
      </span>
      <Skeleton className="h-4 w-10" />
      <Skeleton className="h-9 w-3/5" />
      <Skeleton className="h-4 w-4/5" />
      <Skeleton className="h-4 w-2/3" />
      <Skeleton className="h-6.5 w-full" />
      <Skeleton className="h-6.5 w-full" />
      <Skeleton className="h-4 w-3/4" />
    </div>
  );
}

function OpenFailed({
  sessionId,
  error,
}: {
  sessionId: string;
  error: unknown;
}) {
  return (
    <div
      role="alert"
      className="m-auto flex max-w-120 flex-col items-center gap-3 p-6 text-center text-xs"
    >
      <p className="font-medium">This session couldn't be opened.</p>
      <p className="wrap-break-word text-muted-foreground">
        {presentError(error).summary}
      </p>
      <Button
        size="sm"
        variant="outline"
        onClick={() => useAgentStore.getState().retryOpen(sessionId)}
      >
        Try again
      </Button>
    </div>
  );
}

/** What stands for a conversation that isn't open yet, or couldn't be opened. */
export function Opening({ sessionId }: { sessionId: string }) {
  const error = useAgentStore((s) => s.openErrors[sessionId]);
  const hasFailed = useAgentStore((s) => sessionId in s.openErrors);
  return hasFailed ? (
    <OpenFailed sessionId={sessionId} error={error} />
  ) : (
    <div aria-busy className="flex min-h-0 flex-1 flex-col">
      <LoadingTurns />
    </div>
  );
}
