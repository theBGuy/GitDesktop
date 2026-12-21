- When a remote pull request's diff is too large to read in full, an automated
  review of it now takes the changed files from the pull request where it can
  read them, so files past the cut stay on the list it reviews, and the review
  is told when that list may be incomplete. A review that reads only the diff
  still leaves off the files your AI ignore rules hide. Automated agentic
  reviews run by a CLI agent are also told to read the files the diff left
  out, as reviews from the panel are.
