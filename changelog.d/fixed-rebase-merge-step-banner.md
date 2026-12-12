- **The conflict banner finishes a rebase that stops while recreating
  a merge.** When Git is set to keep merges during a rebase
  (`rebase.rebaseMerges`) and one of them conflicts, **Continue
  rebase** and **Abort** now act on the rebase. The recreated merge
  keeps its author and date, and its commits stay on the branch.
