import { useState } from "react";

/**
 * Whether a conversation feed is open: from the first render its reads have
 * `answered` for the entity `key` names, until the key changes. A read that
 * failed with nothing loaded turns pending when it is asked again (a Retry, or a
 * tab or the user guide giving the view back): a feed that closed on that would
 * drop the comment being edited in it.
 */
export function useFeedLatch(key: string, answered: boolean): boolean {
  const [openFor, setOpenFor] = useState<string | null>(null);
  const latch = answered || openFor === key ? key : null;
  if (latch !== openFor) setOpenFor(latch);
  return latch !== null;
}
