- **Your own changes come back after a switch, pull, merge or rebase, even when
  another worktree stashes something meanwhile.** GitDesktop remembers the stash
  it made for you, puts exactly that one back and leaves other stashes alone. If
  another stash lands at the very same moment and GitDesktop can't tell which
  one is yours, it puts nothing back and both stay in the stash list.
