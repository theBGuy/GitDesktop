import {
  ChartBarIcon,
  ChatCircleIcon,
  CircleDashedIcon,
  FilesIcon,
  GitCommitIcon,
  GitDiffIcon,
  GitPullRequestIcon,
  type Icon,
  KanbanIcon,
  LightningIcon,
  ListChecksIcon,
  PlayIcon,
  ShieldCheckIcon,
  SparkleIcon,
  TagIcon,
} from "@phosphor-icons/react";
import type { RepoTab } from "@/lib/stores/ui";

/** Each tab's glyph in the sidebar's tab bar and in the Appearance pickers. Total
 *  over RepoTab, so a new tab fails to compile until it has one. */
export const SIDEBAR_TAB_ICON: Record<RepoTab, Icon> = {
  changes: FilesIcon,
  history: GitCommitIcon,
  pulls: GitPullRequestIcon,
  compare: GitDiffIcon,
  actions: PlayIcon,
  agent: SparkleIcon,
  "code-todos": ListChecksIcon,
  discussions: ChatCircleIcon,
  findings: ShieldCheckIcon,
  insights: ChartBarIcon,
  issues: CircleDashedIcon,
  projects: KanbanIcon,
  tags: TagIcon,
  tasks: LightningIcon,
};
