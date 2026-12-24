- **Git hooks stay off around the work of an agent in a container.** AI reviews
  check code out without running any Git hook. In a repository where an agent in a
  container has worked, no hook runs either when GitDesktop merges a pull request or
  updates a branch in a checkout of its own, out of your sight, because the agent
  could have changed it. That includes your own `pre-merge-commit` and
  `commit-msg` hooks. In every other repository they run there as before.
