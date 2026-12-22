// The site's one description sentence, rendered by the footer
// (SiteLayout.astro) and the structured data (Head.astro) from this export so
// the two can't drift. "GitDesktop" collides with GitHub Desktop and a
// discontinued macOS client that owns the .com, so every clause is a
// discriminator no competitor shares. The README and GitHub's About text carry
// their own wording.
export const canonicalSentence =
  "GitDesktop is a free, open-source (Apache-2.0) desktop Git client for " +
  "Windows, macOS, and Linux, built with Tauri 2 and React 19 by theBGuy. " +
  "It works with GitHub, GitLab, and Bitbucket: staging, diffs, branches, " +
  "history, and the full pull-request loop with code review, CI, and issues " +
  "— plus optional AI you can hide entirely.";
