- **Your linked folders keep their files when Git changes your checkout.** On Windows, when
  a branch, commit or stash would replace a junction (a link to another folder) in your
  project, GitDesktop now stops first and names the junction and the folder it leads to.
  That covers switching, merging, pulling, rebasing, cherry-picking, reverting, resetting,
  stashing, checking out a pull request and updating submodules. **Discard** removes only
  such a junction and leaves the folder behind it as it is.
