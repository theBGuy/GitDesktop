- **AI text names files from your project down.** In commit messages, pull
  request descriptions, reviews, plans and research reports, a path inside your
  project starts at the project (`C:/Work/shop/src/cart.ts` reads `src/cart.ts`)
  and your home folder reads `~` with the rest of the path after it, so these
  paths leave out your account name and the folders above your project. When the AI
  works in a worktree, a path in the repository's main checkout reads
  `.../shop/src/cart.ts`. This covers plain text and inline code. A link to a file
  on a Windows drive, in your home folder or in your project becomes plain text
  with its line number, and a link that is missing its closing parenthesis is
  cleaned up too. Code blocks normally stay as the AI wrote them.
