import { invoke } from "@/lib/tauri/invoke";
import type {
  OpAbortLosses,
  OpContinueOutcome,
  OpLogEntry,
  RepoOp,
  RepoOpState,
} from "../types";

/** Full operation journal, newest-first (pure read). */
export const gitOplogList = (repoPath: string) =>
  invoke<OpLogEntry[]>("git_oplog_list", { repoPath });

/** Reconciles the journal against the repo and returns the genuinely
 *  interrupted op (0 or 1). Writes the store as an idempotent side effect. */
export const gitOplogCheck = (repoPath: string) =>
  invoke<OpLogEntry[]>("git_oplog_check", { repoPath });

/** Marks a journal entry "dismissed" so it stops surfacing as interrupted. */
export const gitOplogDismiss = (repoPath: string, id: string) =>
  invoke<void>("git_oplog_dismiss", { repoPath, id });

export const gitOpState = (repoPath: string) =>
  invoke<RepoOpState>("git_op_state", { repoPath });

/** `shown` are the files that the question had named at the press, `null` where it said
 *  that it couldn't check. Answers `null` once it aborted. Where something else would be
 *  lost too, nothing is aborted and the answer is what would go now. */
export const gitOpAbort = (
  repoPath: string,
  op: RepoOp,
  shown: string[] | null,
) => invoke<OpAbortLosses | null>("git_op_abort", { repoPath, op, shown });

/** Reads only: no lock, and the index stays as it is. */
export const gitOpAbortLosses = (repoPath: string, op: RepoOp) =>
  invoke<OpAbortLosses>("git_op_abort_losses", { repoPath, op });

/** `skipPick` is the user's yes to skipping exactly that pick, an id an `askToSkip`
 *  answer named. */
export const gitOpContinue = (
  repoPath: string,
  op: RepoOp,
  skipPick?: string,
) =>
  invoke<OpContinueOutcome>("git_op_continue", {
    repoPath,
    op,
    skipPick: skipPick ?? null,
  });
