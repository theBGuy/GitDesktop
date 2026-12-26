import { type Ref, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";

/** What stands in for a form or a list whose saved values couldn't be read. It leaves the
 *  DOM once they arrive: the caller owns the `useRetryFocusRescue` host, or a root that
 *  carries `data-focus-rescue`.
 *
 *  The message arrives a frame after its live region, since one that mounts together with
 *  its text is often not announced. While it stays, it changes nothing and is said once. */
export function LoadFailed({
  message,
  onRetry,
  retryRef,
}: {
  message: string;
  onRetry: () => void;
  retryRef?: Ref<HTMLButtonElement>;
}) {
  const [said, setSaid] = useState<string | null>(null);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setSaid(message));
    return () => cancelAnimationFrame(frame);
  }, [message]);
  return (
    <div className="space-y-2">
      <p role="status" className="min-h-[1lh] text-xs text-muted-foreground">
        {said}
      </p>
      <Button ref={retryRef} variant="outline" size="xs" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}
