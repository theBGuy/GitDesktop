import { loadRepoTabs } from "./store";

// Starts the tab list's launch load at app start, before the first effect runs:
// first paint waits on it (bounded). Imported once by App.tsx.
void loadRepoTabs();
