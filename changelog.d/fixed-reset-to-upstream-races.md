- **Reset to upstream** now reports success only when the branch ends up matching its
  upstream. If a fetch moves the upstream before the branch moves, nothing is reset; if
  a worktree or rebase turns out to be using the branch at its old tip once it moves, the
  reset moves the branch back, or leaves it reset and names what is using it.
