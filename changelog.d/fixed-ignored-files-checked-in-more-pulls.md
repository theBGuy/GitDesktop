- **Pulls check freshly fetched commits for ignored files in more setups.** A
  pull that merges or fast-forwards also checks the commits it has just
  fetched when `submodule.recurse` or `pull.ff` is set, when the remote also
  fetches tags or custom refs, and when the branch lists more than one
  upstream branch. A remote set up to fetch straight into your local branches
  is the exception: Git runs that pull itself.
