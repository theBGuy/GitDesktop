import { create } from "zustand";
import type { BranchHead, RemoteLens } from "@/lib/git/types";
import { anyOpenModal } from "@/lib/hotkeys/open-modal";
import type { RemoteIdentity } from "@/lib/local-landing/match";
import { landedIn, notifyRepoChanged } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";

/** The branch a link asked for in a repository on screen that is on something else. */
export interface LinkQuestion {
  repoPath: string;
  /** The link's repository, `<owner>/<name>`, which is what a missing branch is fetched
   *  from. */
  repository: string;
  /** What `side` has to answer still before a fetch or a checkout from it: it can be
   *  pointed at another repository while the question is open. */
  identity: RemoteIdentity;
  branch: string;
  /** The remote that repository is here. */
  side: RemoteLens;
  /** Looked up once the question is over. */
  filepath: string | null;
  current: CheckedOut;
}

interface CheckedOut {
  /** The branch, or a detached HEAD's short commit id. */
  label: string;
  detached: boolean;
}

/** `asking` and `changes` each have their dialog on screen; `working` has neither: the
 *  gap between the two, and bringing or stashing changes. */
type LinkStage = "asking" | "changes" | "working";

interface LinkQuestionState {
  /** Kept from the question until its whole attempt is over. */
  question: LinkQuestion | null;
  stage: LinkStage;
  /** How many were asked, which tells one question's dialogs from the next one's. */
  asked: number;
  /** False while another question is still open. */
  ask: (q: LinkQuestion) => boolean;
  /** Both act only while `q` itself is the open question, so late work can't reach
   *  another one. */
  toStage: (q: LinkQuestion, stage: LinkStage) => void;
  end: (q: LinkQuestion) => void;
}

export const useLinkQuestion = create<LinkQuestionState>()((set, get) => ({
  question: null,
  stage: "asking",
  asked: 0,
  ask: (question) => {
    if (get().question !== null) return false;
    set({ question, stage: "asking", asked: get().asked + 1 });
    return true;
  },
  toStage: (q, stage) => {
    if (get().question === q) set({ stage });
  },
  end: (q) => {
    if (get().question === q) set({ question: null });
  },
}));

export function checkedOut({ name, oid, detached }: BranchHead): CheckedOut {
  return {
    label: (detached ? oid?.slice(0, 7) : name) ?? "?",
    detached,
  };
}

const writing = new WeakSet<LinkQuestion>();
/** The writes that run now, those whose question ended meanwhile included. */
let running = 0;

/** Runs a git write for `q`, which nothing can stop once it started. A write that lands
 *  keeps its mark: its question ends there. */
export async function runWrite<T>(
  q: LinkQuestion,
  write: () => Promise<T>,
): Promise<T> {
  writing.add(q);
  running += 1;
  try {
    return await write();
  } catch (e) {
    writing.delete(q);
    throw e;
  } finally {
    running -= 1;
  }
}

/** Whether a git write for `q` runs, or ran and landed. */
export const isWriting = (q: LinkQuestion): boolean => writing.has(q);

/** What keeps a link from landing: a dialog on screen, or an earlier link's switch, which
 *  runs with none and can outlast its question. */
export type LinkBlock = "dialog" | "switching";

export function linkBlock(
  modals?: Parameters<typeof anyOpenModal>[0],
): LinkBlock | null {
  const { question, stage } = useLinkQuestion.getState();
  if (question !== null) return stage === "working" ? "switching" : "dialog";
  if (running > 0) return "switching";
  return anyOpenModal(modals) ? "dialog" : null;
}

// The dialogs outlive a repository switch, and an effect on `repoPath` would miss a switch
// away and back in one batch. The listener runs inside the view transition's update, hence
// the deferred notice. A write that runs reports its own end, so it goes without one.
useUiStore.subscribe((s, prev) => {
  if (s.repoPath === prev.repoPath) return;
  const { question, end } = useLinkQuestion.getState();
  if (question === null || landedIn(question.repoPath).live) return;
  end(question);
  if (isWriting(question)) return;
  queueMicrotask(() =>
    notifyRepoChanged(question.repoPath, "no branch was checked out"),
  );
});
