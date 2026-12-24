// What a start from a pull request asks.
import { PR_NOUN, PR_SIGIL } from "@/lib/pulls/pr-state";
import { type EndPrompt, namesOf } from "./copy";

/** The commit decides how many there are, and the prompt has to fit the window. */
const MOST_NAMED = 12;

/** Before the files of a pull request can start programs. `runs` = those files and folders.
 *  A forge that doesn't say where one comes from gets the same words, so they claim no fork. */
export function letFilesRunPrompt(
  ref: string,
  runs: readonly string[],
  /** " in shop", when that repository isn't open. */
  where: string,
): EndPrompt {
  const all = namesOf({ names: runs, more: 0, isUnsure: false }, MOST_NAMED);
  const noun = PR_NOUN[ref.startsWith(PR_SIGIL.gitlab) ? "gitlab" : "github"];
  return {
    title: `Start from ${ref}${where} and let its files run programs?`,
    body: [
      `As far as GitDesktop can tell, ${ref} doesn't come from a branch of the repository it is for.`,
      `It has ${all}, and an agent that edits, or Git, can run what ${runs.length === 1 ? "it says" : "they say"} on your computer without asking you first.`,
      // One of those files can start another that isn't named here.
      `If you don't know the author, look through what this ${noun} changes before you start.`,
    ].join(" "),
    confirmLabel: "Start",
  };
}
