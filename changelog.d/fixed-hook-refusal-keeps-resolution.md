- **A hook that refuses a commit leaves your conflict resolution alone.** When a
  hook stops the commit that finishes a merge or a cherry-pick, everything you
  resolved stays in place, whatever the hook prints. **Discard** also waits while
  **Finish & push** runs, even after you open another pull request and come back.
