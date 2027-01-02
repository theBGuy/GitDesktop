import { type RefObject, useEffect, useEffectEvent, useState } from "react";

/** Which of its host's dialogs a create dialog is. */
export interface CreateMount {
  /** One object per host instance. */
  of: object;
  /** The repository and the branch the dialog was asked for. */
  key: string;
  /** Takes the dialog, and the draft it holds, out of its host. */
  leave: () => void;
}

interface Entry<S> {
  key: string;
  repo: string;
  seed: S;
}

/**
 * The create dialogs a host keeps mounted: one per repository and branch asked
 * for, since a dialog's form is the only place its draft lives. `asked` is what
 * is open now, `isTaken` whether the host shows another dialog in its place.
 * Each keeps the latest seed for its fade and the ready toast's View, and hands
 * it on only in its own repository.
 */
export function useCreateMounts<S extends object>(
  repoPath: string,
  asked: S | null,
  headOf: (seed: S) => string,
  isTaken = false,
) {
  const [of] = useState(() => ({}));
  const [entries, setEntries] = useState<readonly Entry<S>[]>([]);
  // A ref name holds no space, so the two parts can't run together.
  const askedKey = asked === null ? null : `${headOf(asked)} ${repoPath}`;
  if (
    asked !== null &&
    askedKey !== null &&
    entries.find((e) => e.key === askedKey)?.seed !== asked
  ) {
    const entry = { key: askedKey, repo: repoPath, seed: asked };
    setEntries((prev) =>
      prev.some((e) => e.key === askedKey)
        ? prev.map((e) => (e.key === askedKey ? entry : e))
        : [...prev, entry],
    );
  }
  return entries.map(({ key, repo, seed }) => {
    const isOpen = key === askedKey;
    return {
      key,
      isOpen,
      /** What its latest opening handed in. */
      last: seed,
      seed: repo === repoPath ? seed : undefined,
      /** Another dialog of the host has taken this one's place on screen. */
      replaced: !isOpen && repo === repoPath && (askedKey !== null || isTaken),
      mount: {
        of,
        key,
        leave: () => setEntries((prev) => prev.filter((e) => e.key !== key)),
      } satisfies CreateMount,
    };
  });
}

/** Whether the store holds `key`'s dialog open now. A create that ends late closes
 *  its own dialog only, never the one that took its place. */
export const isAskedNow = (
  key: string,
  head: string | undefined,
  repoPath: string | null,
) => `${head} ${repoPath}` === key;

/**
 * Takes a closed dialog out of its host once it is off screen and holds nothing:
 * `isSpent` says that no create of it runs and no opening would keep its draft.
 * Returns the dialog's `onOpenChangeComplete`. Nothing happens without a `mount`.
 */
export function useLeaveWhenSpent({
  mount,
  open,
  popupRef,
  isSending,
  isSpent,
}: {
  mount: CreateMount | undefined;
  open: boolean;
  popupRef: RefObject<HTMLElement | null>;
  isSending: boolean;
  isSpent: () => boolean;
}): (isOpen: boolean) => void {
  const leave = () => {
    if (mount !== undefined && !open && isSpent()) mount.leave();
  };
  // A create that ends behind the closed dialog; while the popup still fades,
  // the completed close decides.
  const leaveBehind = useEffectEvent(() => {
    if (popupRef.current === null) leave();
  });
  useEffect(() => {
    if (!isSending) leaveBehind();
  }, [isSending]);
  return (isOpen) => {
    if (!isOpen) leave();
  };
}
