- When Git can't end a merge, cherry-pick, revert or rebase because files would be lost,
  **Abort** names all of them and says which to unstage and which to move first. Changes that
  Git's `merge.autoStash` put aside stay safe until the merge ends.
