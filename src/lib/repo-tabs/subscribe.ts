import { useUiStore } from "@/lib/stores/ui";
import { folderName } from "./list";
import { healRepoTab, loadRepoTabs } from "./store";

// Side-effect module, imported once by App. The heal lives here because ui.ts imports
// the store at runtime, and watches `repoPath` because every landing sets it, whichever
// route it took.
const unsubscribe = useUiStore.subscribe((s, prev) => {
  if (s.repoPath === prev.repoPath || s.repoPath === null) return;
  const name = s.repoName || folderName(s.repoPath) || s.repoPath;
  void healRepoTab({ path: s.repoPath, name });
});

// A dev re-execution of this module would otherwise stack a second listener.
import.meta.hot?.dispose(() => unsubscribe());

// Starts the tab list's launch load at app start, before the first effect runs:
// first paint waits on it (bounded).
void loadRepoTabs();
