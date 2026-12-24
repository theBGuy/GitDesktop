// A plan or a report on screen names no folder of the user's. The session keeps the raw
// text, and the rest of the conversation shows it.
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { create } from "zustand";
import { useAgentStore } from "@/features/agent/store";
import { plainTitle, withoutTitle } from "@/features/agent/words/plain";
import {
  createLocalLinkCleaner,
  type UserFolders,
  withoutLocalFileLinks,
} from "@/lib/ai/local-file-links";
import {
  foldersKnown,
  ownFolders,
  subscribeOwnFolders,
} from "@/lib/ai/own-folders";
import { useStepScope } from "./context";
import { ownFoldersOf } from "./folder";

/** What a repository's folders were when they were looked up last, as text. */
const useLookedUp = create<Record<string, string>>()(() => ({}));

/** False until the lookups of a repository's folders have settled for the first time. No
 *  plan or report of it is shown, copied or saved before. */
export function useFoldersKnown(repoPath: string): boolean {
  // Every view asks again: a memo answers what is fresh.
  useEffect(() => {
    void foldersKnown(repoPath).then(() => {
      // Draws every card again only where one more folder became known.
      const found = JSON.stringify(ownFolders(repoPath));
      if (useLookedUp.getState()[repoPath] !== found)
        useLookedUp.setState({ [repoPath]: found });
    });
  }, [repoPath]);
  return useLookedUp((all) => all[repoPath]) !== undefined;
}

interface CardText {
  title: string;
  markdown: string;
  /** Whether a path is inside a folder of the user's. */
  isOwn: (path: string) => boolean;
}

/** What a card shows of an artifact: its title in plain words, and its text without that
 *  title. Null while the folders aren't known. */
export function useCardText({
  title,
  markdown,
}: {
  title: string;
  markdown: string;
}): CardText | null {
  const { sessionId, folders } = useStepScope();
  const record = useAgentStore((s) => s.open[sessionId]?.record);
  const own = record ? ownFoldersOf(record) : folders;
  const isKnown = useFoldersKnown(record?.repoPath ?? own[0] ?? "");
  // Some become known late. A snapshot is read on every render, where the React Compiler
  // would cache a plain call, and as text it compares by value.
  const found = useSyncExternalStore(subscribeOwnFolders, () =>
    JSON.stringify(ownFolders(...own)),
  );
  // This cleaner goes on from the text it had last, so only the growing one gets it.
  const [known, clean] = useMemo(() => {
    const all: UserFolders = JSON.parse(found);
    return [all, createLocalLinkCleaner(all)] as const;
  }, [found]);
  if (!isKnown) return null;
  return {
    title: plainTitle(withoutLocalFileLinks(title, known)),
    markdown: clean(withoutTitle(markdown, title)),
    isOwn: (path) => withoutLocalFileLinks(path, known) !== path,
  };
}
