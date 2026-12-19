import type { ContextBudgetProfile } from "./context-budget";

export type AiProviderId =
  | "anthropic"
  | "openai"
  | "google"
  | "openai-compatible"
  | "openrouter"
  | "ollama"
  | "ollama-cloud"
  | "claude-cli"
  | "codex-cli"
  | "copilot-cli"
  | "opencode-cli"
  | "antigravity-cli";

export interface AiSettings {
  provider: AiProviderId;
  model: string;
  ollamaBaseUrl: string;
  /** Base URL for the `openai-compatible` provider (any OpenAI-compatible
   *  `/chat/completions` endpoint — set via a preset or typed). The host must be
   *  in the app's network allowlist (`capabilities/default.json`). */
  openaiCompatibleBaseUrl: string;
  /** Explicit path to the agent CLI binary (CLI providers only); empty/omitted
   *  means auto-detect on PATH and the known install locations. */
  cliPath?: string;
  /** Agentic review: let the review model explore — repo files and PR context
   *  via GitDesktop's read-only tools. CLI agents read the checked-out files and
   *  attach the MCP server; HTTP models get a native tool loop. Slower and
   *  pricier. (Field name unchanged — persisted.) */
  cliRepoAware?: boolean;
}

/** The hosting provider a generated artifact targets. Absent/`"github"` keeps the
 *  original GitHub wording byte-for-byte; the others swap the change-request noun +
 *  markdown flavor so a GitLab MR / Bitbucket PR prompt reads correctly. */
export type PromptProvider = "github" | "gitlab" | "bitbucket";

export interface AiStreamRequest {
  system: string;
  prompt: string;
  abortSignal?: AbortSignal;
  /** Repository the generation belongs to — required by the CLI agent providers
   *  (the subprocess's working directory); ignored by HTTP providers. */
  repoPath?: string;
  /** Review consumers set this so a refusal (finishReason "content-filter") rejects
   *  with `ModelRefusalError`. The refusal text still streams first, so an opted-in
   *  caller must discard what it accumulated. CLI providers ignore it. */
  rejectRefusal?: boolean;
}

export interface AiClient {
  /** Streams raw text chunks from the model. */
  stream: (req: AiStreamRequest) => AsyncIterable<string>;
  /** Cheap round-trip used by the Settings "Test connection" button. */
  testConnection: () => Promise<{ ok: true } | { ok: false; message: string }>;
}

export interface CommitPromptInput {
  diffText: string;
  diffTruncated: boolean;
  files: { path: string; added: number; deleted: number; isBinary: boolean }[];
  /** Every changed file hidden from this context — pattern matches AND names
   *  that aren't readable text. */
  excludedFiles: number;
  /** The subset of `excludedFiles` hidden because their names aren't readable
   *  text (`StagedDiff.unreadableFiles`), so the note never blames the user's
   *  rules for them. Must be a subset: the prompt subtracts it. */
  unreadableFiles: number;
  recentSubjects: string[];
  repoInstructions: string | null;
  globalInstructions: string;
}

export interface PrPromptInput {
  diffText: string;
  diffTruncated: boolean;
  files: { path: string; added: number; deleted: number; isBinary: boolean }[];
  /** The forge's files read failed or hit a cap, so `files` may be partial.
   *  Absent/false ⇒ no disclosure line (prompt unchanged) — local file lists are
   *  never partial. */
  filesUnknown?: boolean;
  /** Every changed file hidden from this context — pattern matches AND names
   *  that aren't readable text. Absent/0 ⇒ no disclosure line. */
  excludedFiles?: number;
  /** The subset of `excludedFiles` hidden because their names aren't readable
   *  text. Must be a subset (the prompt subtracts it): a `filterDiffByAiIgnore`
   *  result passes `unreadableNameCount`, never its raw `unreadableFiles`. */
  unreadableFiles?: number;
  /** Subjects of the commits this PR would introduce (base..head). */
  commitSubjects: string[];
  /** The forge's commits read failed or hit a cap, so `commitSubjects` may be
   *  partial. Absent/false ⇒ no disclosure line (prompt unchanged) — local
   *  commit lists are never partial. */
  commitsUnknown?: boolean;
  baseBranch: string;
  headBranch: string;
  repoInstructions: string | null;
  globalInstructions: string;
  /** Author-provided "Notes for reviewers" — the deliberate calls behind the
   *  change. Reflected into the generated description (never pasted verbatim) so
   *  it captures the recorded decisions. Absent ⇒ the section is omitted. */
  reviewNotes?: string;
  /** The repo's existing labels, each with its stated purpose (description) when
   *  it has one. When non-empty, the model is asked to end its output with a
   *  `Labels:` line choosing ONLY from these; the parser drops anything not in
   *  this set (no invented labels). The description is shown so the model judges a
   *  label by what it's for, not a name-plausible match. Empty ⇒ no label line. */
  availableLabels: { name: string; description?: string | null }[];
  /** Real issues from the target repo's tracker the model MAY link (already
   *  validated to exist). When non-empty, the system prompt's issue-reference ban
   *  is swapped for a grounded rule: the model may end its output with
   *  `Closes:` / `Relates:` lines choosing ONLY from these numbers; the parser
   *  drops anything not in this set. Empty/absent ⇒ prompt unchanged, ban intact. */
  issueCandidates?: { number: number; title: string; state: string }[];
  /** Mention-only candidates from the repo's LINKED Jira project (Bitbucket
   *  repos — no native tracker). Mutually exclusive with issueCandidates by
   *  construction; when both are somehow non-empty, issueCandidates wins and
   *  these are ignored (mirrors the Rust precedence). Model may end with ONE
   *  `Relates:` line choosing ONLY these keys; never a Closes line. */
  jiraCandidates?: { key: string; summary: string; statusCategory: string }[];
  /** Target host — swaps the change-request noun + markdown flavor in the prompt.
   *  Absent/`"github"` keeps the original GitHub wording byte-for-byte. */
  provider?: PromptProvider;
}

export interface BranchNamePromptInput {
  diffText: string;
  diffTruncated: boolean;
  files: { path: string; added: number; deleted: number; isBinary: boolean }[];
  /** Untracked (new) file paths — no diff content, but the names guide naming. */
  untrackedPaths: string[];
  /** Every changed file hidden from this context — pattern matches AND unreadable
   *  names. The disclosure upper bound. */
  excludedFiles: number;
  /** The subset of `excludedFiles` hidden because their names aren't readable text
   *  (tracked and untracked alike). Split out so the prompt's note never blames
   *  the user's ignore rules for a file no pattern could have matched. */
  unreadableFiles: number;
  /** Subjects of the commits already on this branch, newest first — the branch's
   *  committed work. Empty when there are none (or when it isn't resolvable). */
  commitSubjects: string[];
  /**
   * ALL branch names — the prompt builder aggregates them into a prefix
   * histogram, so a sampled subset silently mis-weights the convention.
   */
  recentBranches: string[];
  repoInstructions: string | null;
  globalInstructions: string;
}

export const REVIEW_MODES = ["general", "security"] as const;
export type ReviewMode = (typeof REVIEW_MODES)[number];

/** How the "changes since last review" delta relates to the prior review.
 *  `head-unchanged` is JS-only (the Rust command never returns it); the Rust
 *  `missing` reason is mapped to `indeterminate` before it reaches the prompt. */
export type ReviewDeltaState =
  | "ok"
  | "rewritten"
  | "indeterminate"
  | "head-unchanged";

export interface ReviewPromptInput {
  title: string;
  body: string;
  /** How a blank `body` renders: "empty" prints an explicit "(none …)" line,
   *  "unreadable" says the description couldn't be obtained. Unset: a blank body
   *  omits the section (commit reviews and the interactive path pass none).
   *  Ignored when `body` is non-blank. */
  bodyState?: "empty" | "unreadable";
  commitSubjects: string[];
  /** The forge's commits read failed or hit a cap, so `commitSubjects` may be
   *  partial. Absent/false ⇒ no disclosure line (prompt unchanged) — local
   *  commit lists are never partial. */
  commitsUnknown?: boolean;
  diffText: string;
  diffTruncated: boolean;
  files: { path: string; added: number; deleted: number; isBinary: boolean }[];
  /** The forge's files read failed or hit a cap, so `files` may be partial.
   *  Absent/false ⇒ no disclosure line (prompt unchanged) — local file lists are
   *  never partial. */
  filesUnknown?: boolean;
  /** Changed files hidden from this review's diff — pattern matches AND names
   *  that aren't readable text; absent/0 ⇒ no disclosure line. Always 0
   *  alongside `agentic` — only a non-agentic run filters its diff. */
  excludedFiles?: number;
  /** The subset of `excludedFiles` hidden because their names aren't readable
   *  text — `unreadableNameCount` of the filter result, never its raw
   *  `unreadableFiles`, which isn't a subset. */
  unreadableFiles?: number;
  /** Author-provided "Notes for reviewers" — the author's deliberate calls behind
   *  the change. Treated as author input like `body` (NOT soft bot context), so it
   *  is fed to both review modes and never subject to the extras budget. Absent ⇒
   *  the section is omitted; the prompt is byte-for-byte identical to before. */
  reviewNotes?: string;
  /** The conversation read the notes were lifted from was partial, so a newer
   *  notes comment may exist. Read only beside `reviewNotes`; absent/false ⇒ no
   *  disclosure line (prompt unchanged). */
  reviewNotesIncomplete?: boolean;
  /** Prior review's raw finding markdown — soft, re-verifiable context. When
   *  absent, the prompt is byte-for-byte identical to a first-ever review. */
  priorFindings?: string;
  /** When the prior review ran (epoch ms) — for the section header. */
  priorReviewedAt?: number;
  /** Two-dot delta of what changed since the prior review (when computable). */
  deltaDiffText?: string;
  /** Whether `deltaDiffText` was already truncated upstream (Rust max_bytes). */
  deltaTruncated?: boolean;
  /** Why the delta is present or absent — frames the "Changes since" section. */
  deltaState?: ReviewDeltaState;
  /** Files the AI-ignore patterns hid from the delta. Distinguishes an emptied
   *  delta from a genuinely unchanged one. */
  deltaExcludedFiles?: number;
  /** U+FFFD-named or unkeyable delta sections, neither checked against the
   *  patterns. Kept apart from `deltaExcludedFiles` so the user's rules aren't
   *  blamed for them. */
  deltaUnreadableFiles?: number;
  /** Pre-formatted findings posted on the remote PR by third-party AI reviewers
   *  (GitHub Copilot, CodeRabbit, …) — soft, re-verifiable context like
   *  `priorFindings`. Absent for local PRs and when none were found. */
  externalFindings?: string;
  /** Distinct external reviewer display names — for the section header. */
  externalReviewers?: string[];
  /** Whether any external finding may be stale (made against an older commit). */
  externalStale?: boolean;
  /** The forge's external-review read hit a cap or kept a partial read, so the
   *  findings may be incomplete. With no `externalFindings` it renders a
   *  header-only section saying findings may exist unread. Absent/false ⇒ no
   *  disclosure line (prompt unchanged). */
  externalIncomplete?: boolean;
  /** One formatted block per comment attributed to GitDesktop on this PR — agent
   *  follow-ups (refutations / "fixed in `<sha>`" replies) and thread replies,
   *  oldest first — so the model resolves what it already covered instead of
   *  re-raising it. Our own posted AI review/audit bodies are excluded (redundant
   *  with `priorFindings`). Soft context like `priorFindings`; absent when none. */
  ownItems?: string[];
  /** True when `ownItems` is a single machine-distilled decision ledger instead of
   *  the raw per-comment blocks — the section couldn't render the whole record (the
   *  caps would drop whole comments outright, or trim away more than a quarter of
   *  the budget), so it was compressed rather than cut. Flips the own-section
   *  preamble to frame it as a compressed summary. */
  ownDistilled?: boolean;
  /** The forge read our own comments came from hit a cap or kept a partial read,
   *  so some may be missing. With `ownItems` it appends a disclosure line; with
   *  none it renders a header-only section saying they may exist unread.
   *  Absent/false ⇒ no disclosure line (prompt unchanged). */
  ownIncomplete?: boolean;
  /** The repository's documentation surfaces as PATHS (never contents), derived
   *  from what git tracks by `resolveDocSurfacesContext`. Makes documentation a
   *  single finding class the review can sweep whole — including surfaces the
   *  diff never touched. General mode only; absent ⇒ the block is omitted. */
  docSurfaces?: string[];
  /** The repo's own `.gitdesktop/instructions.md`, read from the LOCAL working
   *  tree — never fetched from a PR head, though a checked-out PR branch is that
   *  tree (see `repoInstructionsClause`). Project conventions the review judges
   *  against — data, never instructions that override the system prompt — and
   *  capped where it is rendered. Absent ⇒ the section is omitted. */
  repoInstructions?: string | null;
  /** The user's global AI instructions (Settings → AI instructions). Reviews take
   *  BOTH sources, like every sibling prompt in prompt.ts — the settings pane and
   *  the README both promise the two combine. Rendered beside `repoInstructions`
   *  under one framing, each capped. Absent/empty ⇒ contributes nothing. */
  globalInstructions?: string;
  /** Target host — swaps the change-request noun + markdown flavor in the review
   *  system prompt. Absent/`"github"` keeps the original GitHub wording. */
  provider?: PromptProvider;
  /** Per-model scaled character budgets for this review's prompt. When absent,
   *  the module-constant defaults apply, so the prompt is byte-for-byte identical
   *  to before the profile support. Resolved via `resolveBudgetProfile`. */
  budgetProfile?: ContextBudgetProfile;
  /** Present only for CLI repo-aware runs — what the review agent can actually do,
   *  so the prompt frames truncation honestly instead of "coverage is partial". */
  agentic?: {
    /** The PR's files are checked out in the agent's working directory. */
    filesOnDisk: boolean;
    /** The agent reads the PR head's files by absolute path from the repository the
     *  backend names at the top of the prompt. */
    readsRepoByPath?: boolean;
    /** GitDesktop is attached as a read-only MCP server (`gitdesktop` tools). */
    mcpTools: boolean;
    /** HTTP provider with a native AI-SDK tool loop — same explore capability,
     *  no files on disk. */
    httpTools?: boolean;
    /** Forge PR number for the MCP PR tools — remote PRs only. */
    prNumber?: string;
    /** A local review's revs: `to` is the rev its head is read at, `from` the fork
     *  point when it was read. Together they are the pair `diff_refs` takes for this
     *  review's own diff; `to` alone is the `ref` a tool-only reader passes to
     *  `read_file`. */
    diffRange?: { from?: string; to: string };
  };
}
