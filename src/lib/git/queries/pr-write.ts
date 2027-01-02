import {
  type MutationCache,
  type QueryKey,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback } from "react";
import {
  LABEL_CREATE_REMOTE_CHANGED,
  LABELS_EDIT_REMOTE_CHANGED,
} from "@/features/conversations/label-picker-model";
import { createdNumberOf } from "@/lib/attachments/references";
import { useMutation } from "@/lib/started-mutation";
import { toastError } from "@/lib/toast";
import * as api from "../api";
import type {
  AttachmentRefs,
  PrDetails,
  RemoteLens,
  RepoLabel,
} from "../types";
import { invalidateRepoAfterWrite, repoKeys } from "./core";
import {
  type EditSaveArgs,
  patchEditSave,
  rollbackEditSave,
} from "./edit-save-patch";
import { useMutationCacheSnapshot, useRepoMutation } from "./internal";
import { prChecksRecheck } from "./pr-actions";
import {
  type EditLabelsVars,
  pendingLabelEditFor,
  pendingMutationEntries,
  prWriteKey,
} from "./pr-writes";
import { markLabelCreated, prDetailsOptions, repoLabelsOptions } from "./prs";
import { recheckRunsAfterPush } from "./push-writes";
import { remoteUnchangedSince } from "./remote-epoch";

type EditPrArgs = EditSaveArgs & {
  /** Retarget the PR onto this base branch. Omit to leave the base alone —
   *  a no-op retarget is still a forge write, and GitHub rejects one on a
   *  stacked PR. */
  base?: string;
};

export function useEditPr(repo: string, lens: RemoteLens) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: EditPrArgs) =>
      api.forgePrEdit(
        repo,
        args.number,
        args.title,
        args.body,
        lens,
        args.base,
        args.attachments,
      ),
    // The base is never patched: the item's re-read settles it.
    onMutate: (args: EditPrArgs) =>
      patchEditSave<PrDetails>(
        queryClient,
        prDetailsOptions(repo, args.number, lens).queryKey,
        args,
      ),
    // No toast: the Edit dialog's catch arm reports every failed save.
    onError: (e, _args, patch) =>
      rollbackEditSave<PrDetails>(queryClient, patch, e),
    onSettled: () => void invalidateRepoAfterWrite(queryClient, repo),
  });
}

/** Stack a chain of open PRs (bottom→top) into a new stack. Takes the default
 *  whole-repo invalidation: stacking rewrites every member's base and position,
 *  so the PR detail, the list, and each member's own row all go stale at once —
 *  the same reasoning as the PR-lifecycle mutations beside it. The member list
 *  names every PR the write holds while it runs. */
export function useStackCreate(repo: string, lens: RemoteLens) {
  return useRepoMutation(
    repo,
    (pullRequests: number[]) => api.forgeStackCreate(repo, pullRequests, lens),
    { identity: prWriteKey("stack-create", repo) },
  );
}

/** Append a chain of open PRs (bottom→top) to an existing stack. */
export function useStackAdd(repo: string, lens: RemoteLens) {
  return useRepoMutation(
    repo,
    (args: { stackNumber: number; pullRequests: number[] }) =>
      api.forgeStackAdd(repo, args.stackNumber, args.pullRequests, lens),
    { identity: prWriteKey("stack-add", repo) },
  );
}

/** Dissolve a stack — its members stay open on their branches, unstacked. */
export function useStackDissolve(repo: string, lens: RemoteLens) {
  return useRepoMutation(
    repo,
    (stackNumber: number) => api.forgeStackDissolve(repo, stackNumber, lens),
    { identity: prWriteKey("stack-dissolve", repo) },
  );
}

export type CreateLabelVars = {
  name: string;
  color: string;
  description: string | null;
  /** The checkout's remote epoch the create was drafted under. */
  epoch: number;
};

/** Create a repository label. The labels entry is keyed at mutate time and read
 *  back from the context. Success records the label for the read overlay and
 *  writes it into the cached list without refetching: a read right after the
 *  write could predate it. Failure re-reads the list, which a taken name or a
 *  create that may have landed puts behind; a refusal sent nothing and re-reads
 *  nothing. No toast: the caller owns failure. The create is refused unsent
 *  unless its epoch still holds and no remote write runs
 *  (`remoteUnchangedSince`), and a success settling after an in-app remote
 *  write started, or while one runs, writes nothing into the cached list and
 *  only re-reads it, since the label belongs to a remote the key may no longer
 *  name.
 *  Moved before the record, nothing is recorded; moved during the cancel, the
 *  record already minted carries the old epoch, so the overlay reads it as
 *  absent. */
export function useCreateLabel(repo: string, lens: RemoteLens) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: ["create-label", repo, lens],
    mutationFn: async (vars: CreateLabelVars) => {
      // The backend resolves the remote when the command runs, so a remote
      // write starting after this check is not caught here.
      if (!remoteUnchangedSince(queryClient, repo, vars.epoch))
        throw new Error(LABEL_CREATE_REMOTE_CHANGED);
      return api.forgeCreateLabel(
        repo,
        vars.name,
        vars.color,
        vars.description,
        lens,
      );
    },
    onMutate: () => ({
      key: repoLabelsOptions(repo, lens).queryKey,
      repo,
    }),
    onSuccess: async (label, vars, ctx) => {
      const moved = () =>
        !remoteUnchangedSince(queryClient, ctx.repo, vars.epoch);
      const reread = () =>
        void queryClient.invalidateQueries({ queryKey: ctx.key, exact: true });
      if (moved()) return reread();
      markLabelCreated(queryClient, ctx.key, label);
      // A read in flight would land a list without the label over the write.
      await queryClient.cancelQueries({ queryKey: ctx.key, exact: true });
      // The cancel still pairs with a re-read.
      if (moved()) return reread();
      const current = queryClient.getQueryData(ctx.key);
      if (Array.isArray(current)) {
        queryClient.setQueryData(ctx.key, withCreatedLabel(current, label));
      } else {
        // The cancel always pairs with a write or a re-read.
        void queryClient.invalidateQueries({ queryKey: ctx.key, exact: true });
      }
    },
    onError: (e, _vars, ctx) => {
      const refused =
        e instanceof Error && e.message === LABEL_CREATE_REMOTE_CHANGED;
      if (ctx && !refused)
        void queryClient.invalidateQueries({ queryKey: ctx.key, exact: true });
    },
  });
}

/** The list with `label` appended, or replacing the entry of its exact name. */
function withCreatedLabel(list: RepoLabel[], label: RepoLabel): RepoLabel[] {
  const at = list.findIndex((l) => l.name === label.name);
  if (at === -1) return [...list, label];
  return list.map((l, i) => (i === at ? label : l));
}

/** Add/remove labels on an issue, MR, or GitHub Discussion. GitHub uses the node-id path
 *  (`labelableId` + `addIds`/`removeIds`); GitLab uses names (`target` + `number` +
 *  `addNames`/`removeNames`). `kind` is the reconcile discriminator and picks the wire
 *  `target` (issue→"issue", mr→"mr", discussion→"issue" with number 0, which the node-id
 *  path ignores). Reconciles per-kind on settle instead of whole-repo. */
export function useEditPrLabels(repo: string, lens: RemoteLens) {
  const queryClient = useQueryClient();
  return useMutation({
    // The entity rides the variables, so a picker remounted on it still finds the
    // write ({@link usePendingLabelEdit}) and a switch never detaches it.
    mutationKey: prWriteKey("labels", repo),
    // A write parked offline runs here on reconnect, so the check covers it.
    // The backend resolves the remote when the command runs, so a remote write
    // starting after this check is not caught here.
    mutationFn: async (args: EditLabelsVars) => {
      if (!remoteUnchangedSince(queryClient, repo, args.epoch))
        throw new Error(LABELS_EDIT_REMOTE_CHANGED);
      return api.forgeEditLabels(
        repo,
        args.kind === "mr" ? "mr" : "issue",
        // GitHub Discussions use the node-id path; the wire number is unused and
        // stays 0 to match the old `args.number ?? 0` default byte-for-byte.
        args.kind === "discussion" ? 0 : args.number,
        args.labelableId,
        args.addIds,
        args.removeIds,
        args.addNames ?? [],
        args.removeNames ?? [],
      );
    },
    // Mutation-level: see useTimeTrackingMutation. The label pickers are keyed per
    // entity, so a switch mid-flight used to drop the failure silently.
    onError: (e) => toastError(e),
    onSettled: (_d, _e, args) => {
      // Issue/MR narrow keys carry the lens they were read under; discussions are
      // not lens-scoped (GitHub Discussions have no fork lens) — keyed as before.
      const keysByKind: Record<typeof args.kind, (n: number) => QueryKey[]> = {
        issue: (n) => [
          [...repoKeys.issueList(repo), lens],
          ["repo", repo, "issue", lens, n],
        ],
        mr: (n) => [
          ["repo", repo, "pr", lens, n],
          [...repoKeys.prList(repo), lens],
          // A label edit moves the PR's `updatedAt`, so the grouping map has to
          // refresh with the rows (see usePrReviewState). Issues and discussions
          // have no such sibling.
          [...repoKeys.prReviewState(repo), lens],
        ],
        discussion: (n) => [
          ["repo", repo, "discussion", n],
          repoKeys.discussionList(repo),
        ],
      };
      // RETURNED, not voided: react-query holds `isPending` until this settles,
      // so the label picker's trigger stays held until the refetched labels land.
      return Promise.all(
        keysByKind[args.kind](args.number).map((queryKey) =>
          queryClient.invalidateQueries({ queryKey }),
        ),
      );
    },
  });
}

const NO_PENDING_LABEL_EDIT = { pending: false, paused: false };

/** Whether a label edit on the `kind` entity `number` is in flight in `repo`, and
 *  whether it is parked offline. Read from the mutation cache: the pickers are keyed
 *  per entity, and a remounted one's own observer would read idle. */
export function usePendingLabelEdit(
  repo: string,
  kind: EditLabelsVars["kind"],
  number: number,
): { pending: boolean; paused: boolean } {
  const select = useCallback(
    (cache: MutationCache) =>
      pendingLabelEditFor(
        pendingMutationEntries(
          cache.findAll({
            mutationKey: prWriteKey("labels", repo),
            status: "pending",
          }),
        ),
        repo,
        kind,
        number,
      ),
    [repo, kind, number],
  );
  return useMutationCacheSnapshot(select, NO_PENDING_LABEL_EDIT);
}

/** Every provider pushes the head branch before opening the PR, so a create arms
 *  the delayed run recheck like a push. */
export function useCreatePr(repo: string) {
  const queryClient = useQueryClient();
  return useRepoMutation(
    repo,
    (args: {
      base: string;
      head: string;
      title: string;
      body: string;
      draft: boolean;
      /** Create-time reviewer account uuids (Bitbucket-only; omit elsewhere). */
      reviewers?: string[];
      /** Create-time label names (GitHub/GitLab; omit for Bitbucket). */
      labels?: string[];
      /** Create-time assignee login/username strings (GitHub/GitLab; omit for Bitbucket). */
      assignees?: string[];
      /** Which repo the PR opens against: the fork itself ("origin", default) or
       *  its parent ("upstream" — GitHub fork only; the backend composes
       *  `owner:head` and rejects reviewers/labels/assignees on that path). */
      lens?: RemoteLens;
      /** Staged images the body references, in first-occurrence order. */
      attachments?: AttachmentRefs;
      /** No branch named `head` may be on the remote yet; the backend refuses
       *  the push when one is. */
      creates?: boolean;
    }) =>
      api.forgePrCreate(
        repo,
        args.base,
        args.head,
        args.title,
        args.body,
        args.draft,
        args.reviewers,
        args.labels,
        args.assignees,
        args.lens ?? "origin",
        args.attachments,
        args.creates,
      ),
    {
      // Pinned: the call and its invalidation close over `repo`, and the dialog
      // host survives a repo switch — without the key the newly-live repo's
      // controls would read the pending create as busy. `args.lens` is per-call,
      // already frozen in the vars.
      identity: ["create-pr", repo],
      // The new PR's number comes back from the forge; its lens is the one it
      // opened against. A number that couldn't be read names no PR, so the
      // numberless form re-reads the lens's details and CI badges instead.
      onSuccess: (pr, args) => {
        const number = createdNumberOf(pr);
        recheckRunsAfterPush(
          queryClient,
          repo,
          prChecksRecheck(repo, args.lens ?? "origin", number ?? undefined),
        );
      },
    },
  );
}
