import { reloadLocalIssues } from "@/lib/issues/local";
import { reloadLocalPrs } from "@/lib/pulls/local";
import { reloadReviewNotes } from "@/lib/review-notes/store";

interface McpWritableStore {
  /** Bring the GUI's view of the store file up to date with the disk; a store
   *  the GUI reads straight from the file resolves at once. */
  reload: () => Promise<void>;
  /** Query-key prefix invalidated once the reload lands. */
  queryKey: readonly string[];
}

/** Every app-data store the MCP server (`--allow-write`) can mutate out of process
 *  registers here. The focus sweep reloads each from DISK before invalidating,
 *  because a store the GUI holds in tauri-plugin-store's memory would otherwise
 *  re-read the stale snapshot forever (review notes are read in Rust from the
 *  file, so theirs only invalidates). A plugin-held store missing from this table
 *  shows external writes only after an app relaunch. */
export const MCP_WRITABLE_STORES: readonly McpWritableStore[] = [
  { reload: reloadLocalPrs, queryKey: ["local-prs"] },
  { reload: reloadReviewNotes, queryKey: ["review-notes"] },
  { reload: reloadLocalIssues, queryKey: ["local-issues"] },
];
