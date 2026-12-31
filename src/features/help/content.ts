import { actionsPage } from "./pages/actions";
import { agentPage } from "./pages/agent";
import { aiPage } from "./pages/ai";
import { bitbucketPage } from "./pages/bitbucket";
import { branchesPage } from "./pages/branches";
import { changesPage } from "./pages/changes";
import { codeTodosPage } from "./pages/code-todos";
import { discussionsPage } from "./pages/discussions";
import { explorePage } from "./pages/explore";
import { findingsPage } from "./pages/findings";
import { gettingStartedPage } from "./pages/getting-started";
import { historyPage } from "./pages/history";
import { hooksPage } from "./pages/hooks";
import { insightsPage } from "./pages/insights";
import { issuesPage } from "./pages/issues";
import { keyboardPage } from "./pages/keyboard";
import { myWorkPage } from "./pages/my-work";
import { projectsPage } from "./pages/projects";
import { pullRequestsPage } from "./pages/pull-requests";
import { releasesPage } from "./pages/releases";
import { repoSettingsPage } from "./pages/repo-settings";
import { repositoriesPage } from "./pages/repositories";
import { settingsPage } from "./pages/settings";
import { syncingPage } from "./pages/syncing";
import { tasksPage } from "./pages/tasks";

/**
 * A section of the in-app user guide, rendered as Markdown in the Help screen.
 *
 * Keyboard shortcuts in `body` are written as tokens, NOT literal keys, so the
 * guide always shows the right key for the platform (⌘ on macOS) and reflects
 * the user's rebindings:
 *   - \`{{kbd:action-id}}\` — a rebindable action from the hotkey registry; resolves
 *     to its current effective binding (or "unbound" if the user cleared it, or if
 *     another action's override holds its default).
 *   - \`{{key:mod+b}}\` — a fixed, non-rebindable combo (e.g. the Markdown editor's
 *     formatting keys); resolves to the platform-formatted form only.
 *
 * AI content is gated by the "Hide AI features" setting:
 *   - A whole section with \`ai: true\` is dropped from the guide when AI is hidden.
 *   - An inline passage wrapped in \`{{ai}}…{{/ai}}\` is stripped when AI is hidden
 *     (and the markers alone are stripped when AI is on).
 * HelpScreen drops the hidden sections; resolve-body.ts does the rest, for the page
 * and for the search.
 */
export interface GuideSection {
  id: string;
  /** Left-nav label. */
  label: string;
  /** The page list's group; the order inside a group is guide-groups.ts. */
  group: "start" | "git" | "hosting" | "ai" | "app";
  /** AI-only section: hidden when "Hide AI features" is on. */
  ai?: boolean;
  /** Markdown body (with {{kbd:…}} / {{key:…}} / {{ai}}…{{/ai}} tokens). */
  body: string;
}

/** A new page is a file in `pages/`, named after its id, plus its line here and its
 *  place in guide-groups.ts. */
export const GUIDE_SECTIONS: GuideSection[] = [
  gettingStartedPage,
  repositoriesPage,
  explorePage,
  myWorkPage,
  repoSettingsPage,
  changesPage,
  historyPage,
  branchesPage,
  syncingPage,
  pullRequestsPage,
  issuesPage,
  projectsPage,
  discussionsPage,
  releasesPage,
  actionsPage,
  findingsPage,
  bitbucketPage,
  insightsPage,
  codeTodosPage,
  agentPage,
  aiPage,
  hooksPage,
  tasksPage,
  keyboardPage,
  settingsPage,
];
