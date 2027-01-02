import { getTransport } from "@/lib/transport";

/** The kinds whose wire shape is kind + message alone; every other `AppError`
 *  member, declared in the union below, carries a payload. */
type PlainErrorKind =
  | "notARepo"
  | "gitNotFound"
  | "ghNotFound"
  | "gh"
  | "issuesDisabled"
  | "glabNotFound"
  | "glab"
  | "bitbucketNotConfigured"
  | "bitbucket"
  | "jira"
  | "keyring"
  | "invalidArgument"
  | "command"
  | "io"
  | "timeout";

/** Why a live agent session refused a request (Rust's `AgentSessionRefusal`). */
export type AgentSessionRefusal =
  | "heldElsewhere"
  | "running"
  | "folderBusy"
  | "folderGone"
  | "permissionNotOffered"
  | "useStartEditing"
  | "notStoppable"
  | "kept"
  | "unknownSession"
  | "commitGone"
  | "attachmentTooLarge"
  | "noFileRestore"
  | "changedSince"
  | "ignoredLeft"
  | "branchName";

/** Mirrors Rust's `AppError` — a union on `kind`, so a payload is only in reach
 *  once the kind that carries it has been narrowed. */
export type AppError =
  | { kind: "git"; message: string; code?: number; stderr?: string }
  /** A git operation stopped on conflicts and left the repo mid-op: `op` names
   *  what the user now has to finish, `paths` the conflicted files, `report`
   *  git's own output across both streams. */
  | {
      kind: "conflict";
      message: string;
      op: string;
      paths: string[];
      report: string;
    }
  /** A rebase pull refused because replaying would rewrite local commits away.
   *  Only `message` is declared here: the seven-key decision payload is read
   *  exclusively through `isPullWouldDrop`, which narrows to `PullWouldDrop`
   *  (lib/git/api/sync.ts) — declaring it twice would let the two shapes drift. */
  | { kind: "pullRebaseWouldDrop"; message: string }
  /** A rebase pull refused because the upstream shares no history with the
   *  branch and replaying would move every local commit onto it. Like the
   *  member above, its payload is read only through `isPullWouldReplay`, which
   *  narrows to `PullWouldReplay` (lib/git/api/sync.ts). */
  | { kind: "pullRebaseWouldReplay"; message: string }
  /** A merge, pull or branch update refused because the two histories share no
   *  commit. `remote` is null unless `other` is a configured remote's
   *  tracking ref; `shallow` is whether the repository is a shallow clone,
   *  false when that read failed. */
  | {
      kind: "unrelatedHistories";
      message: string;
      branch: string;
      other: string;
      remote: string | null;
      shallow: boolean;
      stderr: string;
    }
  /** A bounded wait for one of a repo's locks expired. `holder` names what was
   *  running in the user's terms ("a worktree removal"), never the lock itself;
   *  `message` is already the complete sentence a toast shows. */
  | { kind: "busy"; message: string; holder: string }
  /** A branch update refused because another checkout holds `branch` and the
   *  update couldn't run there: `holder` is that checkout's path, `reason` why. */
  | {
      kind: "branchHeld";
      message: string;
      holder: string;
      branch: string;
      reason:
        | "session"
        | "mid-op"
        | "dirty"
        | "conflict"
        | "moved"
        | "replaced"
        | "failed";
    }
  /** A bare push git refused because the branch's upstream tracks a differently-named
   *  branch; `message` is already the complete sentence a toast shows. */
  | {
      kind: "pushUpstreamNameMismatch";
      message: string;
      branch: string;
      remote: string;
      remoteBranch: string;
    }
  /** A push or publish refused because `branch` is marked Keep local. */
  | { kind: "branchKeptLocal"; message: string; branch: string }
  /** A push refused because `remote` is a mirror remote. */
  | { kind: "pushRemoteIsMirror"; message: string; remote: string }
  /** A push refused because `branch` tracks the local branch `upstream`. */
  | {
      kind: "pushUpstreamIsLocal";
      message: string;
      branch: string;
      upstream: string;
    }
  /** A push or publish refused because `branch` is in gd/session/. */
  | { kind: "branchIsAgentSession"; message: string; branch: string }
  /** A push refused because it would land on `remote`/`dest` in gd/session/. */
  | {
      kind: "pushDestinationIsAgentSession";
      message: string;
      branch: string;
      remote: string;
      dest: string;
    }
  /** `open_with_default` refused a file whose default action would run it;
   *  `name` is its file name. */
  | { kind: "defaultOpenRefused"; message: string; name: string }
  /** A push naming no remote refused because the configured push remote `value`
   *  (from the config key `key`) is empty, invalid or not a remote of the repository;
   *  a URL's userinfo arrives replaced by `***`. */
  | {
      kind: "pushRemoteUnusable";
      message: string;
      branch: string;
      key: string;
      value: string;
    }
  /** A create-only push refused because `remote` holds `dest` at another commit. */
  | {
      kind: "pushDestinationExists";
      message: string;
      branch: string;
      remote: string;
      dest: string;
    }
  /** A pinned push refused because HEAD left `expected` (`HEAD` = was detached). */
  | { kind: "pushHeadMoved"; message: string; expected: string }
  /** A pinned force push refused because `branch` moved after its confirm. */
  | { kind: "pushTipMoved"; message: string; branch: string }
  /** A pinned force push refused because it would also rewrite other branches:
   *  `push.default` is `matching` (`cause` "matching") or `remote` has push
   *  refspecs of its own (`cause` "refspecs"). */
  | {
      kind: "pushForceMultiRef";
      message: string;
      branch: string;
      remote: string;
      cause: "matching" | "refspecs";
    }
  /** A live agent session refused a request; `message` is the whole sentence. */
  | { kind: "agentSession"; message: string; code: AgentSessionRefusal }
  | { kind: PlainErrorKind; message: string };

export function isAppError(e: unknown): e is AppError {
  return (
    typeof e === "object" &&
    e !== null &&
    "kind" in e &&
    "message" in e &&
    typeof (e as AppError).message === "string"
  );
}

export function errorMessage(e: unknown): string {
  if (isAppError(e)) return e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}

/** Typed wrapper around the installed transport's invoke that normalizes
 *  thrown errors to AppError. */
export async function invoke<T>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  // Outside the try: a missing installer surfaces as its own raw Error
  // instead of being reclassified as an `io` AppError below.
  const transport = getTransport();
  try {
    return await transport.invoke<T>(cmd, args);
  } catch (e) {
    if (isAppError(e)) throw e;
    throw {
      kind: "io",
      message: typeof e === "string" ? e : errorMessage(e),
    } satisfies AppError;
  }
}
