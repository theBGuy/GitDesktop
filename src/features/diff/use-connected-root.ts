import { useState } from "react";

/**
 * A diff's root, from the state its ref callback sets. A tab hide nulls that
 * state and leaves the rows in the document, so the last root stands until it
 * leaves; then it is dropped, since holding it would keep its whole table.
 */
export function useConnectedRoot(
  attached: HTMLElement | null,
): HTMLElement | null {
  const [last, setLast] = useState(attached);
  const root = attached ?? (last?.isConnected ? last : null);
  if (root !== last) setLast(root);
  return root;
}
