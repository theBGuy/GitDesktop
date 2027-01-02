// What the dialogs make of their fields. Pure: a field holds null until the user or a
// generation writes in it, and until then shows what the session gives it, as that changes.
import type {
  CommitWords,
  JoinWish,
  SessionCommits,
  SessionSummary,
} from "@/features/agent/contract";
import { holdsWork } from "@/features/agent/store/groups";
import type { CommitsRead } from "@/features/agent/store/use-commits";
import {
  COMMITS_STAY,
  COUNTING_COMMITS,
  GENERATING_HOLD,
  nameProblemText,
  TITLE_REQUIRED,
} from "@/features/agent/words/branch";
import type { NameProblem } from "@/lib/git/session-branch-name";

export interface WordsForm {
  /** Of several commits, or of one that the app named: one with words of its own, or all of them
   *  as they are. */
  pick: "one" | "all";
  title: string | null;
  description: string | null;
}

export interface BranchForm extends WordsForm {
  name: string | null;
}

/** The `defaultValues` of a dialog's form. */
export const BRANCH_FORM: BranchForm = {
  name: null,
  pick: "one",
  title: null,
  description: null,
};

const NO_WORDS: CommitWords = { title: "", description: "" };

/** What the fields start with: the one commit's words where somebody wrote them, else nothing,
 *  since a message of the chat makes no title. */
const givenWords = (commits: SessionCommits | undefined): CommitWords =>
  (commits?.count === 1 ? commits.words : null) ?? NO_WORDS;

/** What the fields show. */
export function shownWords(
  { title, description }: WordsForm,
  commits: SessionCommits | undefined,
): CommitWords {
  const given = givenWords(commits);
  return {
    title: title ?? given.title,
    description: description ?? given.description,
  };
}

/** What stands for the commits in a dialog: "words" = the fields for the one commit, with the
 *  choice above them where `offersPick` says so. */
export type CommitsPart =
  | { type: "none" }
  | { type: "line"; text: string }
  | { type: "words"; commits: SessionCommits };

export function commitsPart({
  commits,
  isReading,
  isFailed,
}: CommitsRead): CommitsPart {
  if (isReading) return { type: "none" };
  if (isFailed || commits?.whyNot === "unknown")
    return { type: "line", text: COMMITS_STAY.unknown };
  if (!commits || commits.count === 0) return { type: "none" };
  if (commits.canJoin) return { type: "words", commits };
  return commits.whyNot === "shared"
    ? {
        type: "line",
        text: COMMITS_STAY[commits.count === 1 ? "sharedOne" : "shared"],
      }
    : { type: "none" };
}

/** Whether the commits can be left as they are by choice. One that somebody gave words stays so by
 *  itself. */
export const offersPick = (commits: SessionCommits): boolean =>
  commits.count > 1 || !commits.words;

/** Whether the fields for the one commit show. */
export const asksWords = (
  pick: WordsForm["pick"],
  part: CommitsPart,
): part is Extract<CommitsPart, { type: "words" }> =>
  part.type === "words" && pick === "one";

const trimmed = ({ title, description }: CommitWords): CommitWords => ({
  title: title.trim(),
  description: description.trim(),
});

/** The one place that decides whether commits are joined. Undefined = they stay as they are.
 *  One commit keeps its own words only where somebody wrote them and nothing waits to be
 *  committed: the engine commits that first, which makes two. `commits` is undefined where the
 *  dialog says nothing of them. */
export function joinOf(
  form: WordsForm,
  commits: SessionCommits | undefined,
  summary: SessionSummary,
): JoinWish | undefined {
  if (!commits?.canJoin || commits.count === 0) return undefined;
  if (form.pick === "all") return undefined;
  const words = trimmed(shownWords(form, commits));
  const { tip, from, staged } = commits;
  const join = { ...words, of: { tip, from, staged } };
  if (commits.count > 1 || !commits.words || holdsWork(summary)) return join;
  const was = trimmed(commits.words);
  return words.title === was.title && words.description === was.description
    ? undefined
    : join;
}

/** Whether the press makes a commit that takes staged files along. */
export const takesStaged = (
  form: WordsForm,
  commits: SessionCommits | undefined,
  summary: SessionSummary,
): boolean =>
  typeof commits?.staged === "string" &&
  joinOf(form, commits, summary) !== undefined;

const differs = (typed: string | null, given: string) =>
  typed !== null && typed.trim() !== given.trim();

/** Whether a close would drop a text that was typed or generated. `started` = the name the
 *  dialog gave. */
export function holdsTyping(
  { name, title, description }: BranchForm,
  started: string,
  commits: SessionCommits | undefined,
): boolean {
  const given = givenWords(commits);
  return (
    differs(name, started) ||
    differs(title, given.title) ||
    differs(description, given.description)
  );
}

export interface FormHold {
  reason: string;
  /** Where the user puts it right. */
  field?: "name" | "title";
}

/** Why the dialog's press waits for its fields. Enter gets past a held button, so the submit
 *  asks too. */
export function formHold(
  form: WordsForm,
  {
    nameProblem,
    read,
    isGenerating,
  }: {
    /** Null too without a name field. */
    nameProblem: NameProblem | null;
    read: CommitsRead;
    isGenerating: boolean;
  },
): FormHold | null {
  if (isGenerating) return { reason: GENERATING_HOLD };
  if (nameProblem)
    return { reason: nameProblemText(nameProblem), field: "name" };
  if (read.isReading) return { reason: COUNTING_COMMITS };
  const part = commitsPart(read);
  return asksWords(form.pick, part) &&
    shownWords(form, part.commits).title.trim() === ""
    ? { reason: TITLE_REQUIRED, field: "title" }
    : null;
}
