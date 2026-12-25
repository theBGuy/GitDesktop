import {
  ClockIcon,
  CopyIcon,
  NotePencilIcon,
  RobotIcon,
  ShieldCheckIcon,
  SparkleIcon,
  WarningIcon,
  XIcon,
} from "@phosphor-icons/react";
import { hashKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { AnimatePresence, m } from "motion/react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { keepFocusInView } from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { ElapsedTime } from "@/components/elapsed-time";
import { Markdown } from "@/components/markdown/markdown";
import { RelativeTime } from "@/components/relative-time";
import { Button } from "@/components/ui/button";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/components/ui/combobox";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { useFindScope } from "@/features/find/use-find-scope";
import {
  type AgentInfo,
  type AgentKind,
  detectAgentCli,
  providerKind,
} from "@/lib/ai/agent";
import { LOGIN_COMMAND } from "@/lib/ai/cli-client";
import {
  buildAiCommentBody,
  findSuspectRefs,
  REF_TRIGGERS,
} from "@/lib/ai/comment-branding";
import { modelPickerEmptyText, useAvailableModels } from "@/lib/ai/models";
import {
  defaultModelForProvider,
  PROVIDER_LABELS,
  PROVIDERS_REQUIRING_KEY,
} from "@/lib/ai/providers";
import {
  type AiProviderId,
  REVIEW_MODES,
  type ReviewMode,
} from "@/lib/ai/types";
import { clipTitleFromText } from "@/lib/clip-title";
import { copyText } from "@/lib/clipboard";
import { refusesEscape } from "@/lib/combobox-escape";
import {
  DETAIL_BODY_MIN_CLASS,
  resetDetailColumn,
  SHORT_PANE_HOST_CLASS,
} from "@/lib/detail-column";
import { useForgeStatus } from "@/lib/git/queries";
import { quickTransition } from "@/lib/motion";
import {
  ACT_PENDING_REASON,
  COMMENT_POST_PENDING_REASON,
} from "@/lib/offline-writes";
import {
  useExternalReviews,
  useReviewerNotes,
  useReviewHistory,
  useReviewPartials,
} from "@/lib/pulls/queries";
import {
  type ReviewIncomplete,
  recordIncomplete,
  reviewPostConfirm,
  reviewPostedToast,
} from "@/lib/pulls/review-post-confirm";
import { stampReviewPosted } from "@/lib/pulls/review-posted-stamp";
import {
  getLatestPartialReview,
  type PersistedReview,
  partialReviewReason,
  reviewPartialKey,
  reviewPostedAt,
  reviewText,
} from "@/lib/pulls/reviews-history";
import { useSecretPreview, useSettings } from "@/lib/settings/queries";
import { refuseInDoubt, settingsDoubt } from "@/lib/settings/trust";
import { useConfirm } from "@/lib/stores/confirm";
import { scrollAreaViewport } from "@/lib/stores/list-scroll";
import { useRepoVisitKey } from "@/lib/stores/repo-visit";
import {
  type ReviewContext,
  type ReviewPhase,
  type ReviewTarget,
  reviewRunSeq,
  useReviewRun,
} from "@/lib/stores/reviews";
import { useUiStore } from "@/lib/stores/ui";
import { formatDuration, validEpochMs } from "@/lib/time";
import { toastError } from "@/lib/toast";
import { rereadWhileUnread } from "@/lib/unread-store";
import {
  ARIA_DISABLED_CLASS,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { useLatestRef } from "@/lib/use-latest-ref";
import { cn } from "@/lib/utils";
import { PR_SWITCH_LOADING_REASON } from "./PrMergeabilityBanner";
import { ReviewHistory, ReviewNotices } from "./ReviewHistory";
import { ThoughtsDisclosure } from "./ThoughtsDisclosure";

/** Pre-run note shown when a re-run's "changes since" delta couldn't be used. */
const DELTA_NOTE: Partial<Record<string, string>> = {
  rewritten:
    "History was rewritten since the last review — re-reviewing the full diff.",
  indeterminate:
    "Previous version not available locally — re-reviewing the full diff.",
  "head-unchanged":
    "Head unchanged; the base branch may have moved — re-reviewing the full diff.",
};

const PROVIDER_IDS = Object.keys(PROVIDER_LABELS) as AiProviderId[];

/** The agentic toggle's label, for the CLIs whose agentic run differs from the
 *  default (an Antigravity run gets no GitDesktop tools and reads files by path). */
const AGENTIC_TOGGLE_LABELS: Partial<Record<AgentKind, string>> = {
  antigravity:
    "Agentic review — Antigravity reads the pull request's files on disk (slower, deeper)",
};
const DEFAULT_AGENTIC_TOGGLE_LABEL =
  "Agentic review — read repo files and query the PR with GitDesktop tools (slower, deeper)";

/** The detected CLI is one GitDesktop won't run. A presence test only: the
 *  backend's sentence is rendered as sent, never read. */
const hasNote = (info: AgentInfo) => Boolean(info.unsupported?.trim());

/** A live run that stopped early keeps whatever streamed before it stopped. */
const LIVE_INCOMPLETE: Partial<Record<ReviewPhase, ReviewIncomplete>> = {
  cancelled: "cancelled",
  error: "failed",
};

export function PrReviewPanel({
  context,
  prKind,
  prRef,
  prNoun = "PR",
  onPost,
  posting,
  stale = false,
  conversationHoldReason = null,
}: {
  context: ReviewContext;
  /** Whether this PR is a GitHub PR or a local-only one. */
  prKind: "remote" | "local";
  /** Remote PR number (as a string) or local PR id — identifies the run. */
  prRef: string;
  /** The change-request noun for idle copy ("PR" / "merge request"). Defaults to
   *  "PR" (local PRs / commit reviews). */
  prNoun?: string;
  onPost?: (body: string, opts?: { asBot?: boolean }) => void | Promise<void>;
  posting?: boolean;
  /** The caller is still rendering a previously selected PR, so `context` describes
   *  that one while `prRef` may name the next: holds the run, both Posts, and every
   *  write of the saved reviews (delete, clear, saving a trim). Dismissing a
   *  queued run holds too; Cancel stays live. */
  stale?: boolean;
  /** Why the conversation won't take a comment (locked or archived): holds both
   *  Posts (live and history) with it. A post in flight outranks it; it outranks
   *  `stale`. Local PRs pass none. */
  conversationHoldReason?: string | null;
}) {
  const settings = useSettings();
  const repoName = useUiStore((s) => s.repoName) ?? "";
  // The review run is keyed by repo + lens + PR so it survives this panel
  // unmounting; memoized so its identity is stable across the panel's many
  // re-renders.
  const target = useMemo<ReviewTarget>(
    () => ({
      kind: prKind,
      repoPath: context.repoPath,
      repoName,
      lens: context.lens,
      ref: prRef,
    }),
    [prKind, context.repoPath, repoName, context.lens, prRef],
  );
  const {
    generate,
    cancel,
    reset,
    dismissQueued,
    queuedMode,
    generating,
    text,
    status,
    mode,
    model,
    deltaState,
    truncatedCoverage,
    phase,
    error,
    thoughts,
    notices,
    startedAt,
    endedAt,
    recordId,
    timedOut,
  } = useReviewRun(target);
  const queryClient = useQueryClient();

  // Prior reviews for this PR, used for the per-mode context banner. Read-only —
  // never creates a record, so a first-ever review is unaffected.
  const history = useReviewHistory(
    context.repoPath,
    context.lens,
    prKind,
    prRef,
  );
  const latestByMode = useMemo(() => {
    const out: Partial<Record<ReviewMode, PersistedReview>> = {};
    // The list is newest-first, so the first hit per mode is the latest. Skip
    // empty-text records (trimmed to nothing) — the run feeds them no context,
    // so the banner shouldn't claim it'll "build on" them.
    for (const r of history.data ?? []) {
      if (reviewText(r).trim() && out[r.mode] == null) out[r.mode] = r;
    }
    return out;
  }, [history.data]);
  // The output a failed/timed-out run left behind. The live run store is memory-only,
  // so this is the only copy after a restart; it's shown solely when nothing newer
  // completed, so a finished review always wins the surface.
  const partialRun = useQuery({
    queryKey: reviewPartialKey(context.repoPath, context.lens, prKind, prRef),
    queryFn: () =>
      getLatestPartialReview(context.repoPath, context.lens, prKind, prRef),
    // Local reads (app-data store, CLI probes) must not park on react-query's
    // default "online" mode offline; the same holds for every `networkMode` here.
    networkMode: "always",
    ...rereadWhileUnread,
  });
  const keptPartial = useMemo(() => {
    const record = partialRun.data;
    // History pending (undefined) withholds it rather than guessing: showing kept
    // output that a since-completed review supersedes, then yanking it, reads as a flash.
    if (
      !record ||
      !reviewText(record).trim() ||
      !validEpochMs(record.finishedAt) ||
      !history.data
    )
      return undefined;
    return record.finishedAt > (history.data[0]?.finishedAt ?? 0)
      ? record
      : undefined;
  }, [partialRun.data, history.data]);
  // The live run's own stored record, so a post from its history row shows here
  // too. The same keys ReviewHistory reads, so the shared cache answers both and
  // the read stays live while that disclosure is collapsed.
  const partials = useReviewPartials(
    context.repoPath,
    context.lens,
    prKind,
    prRef,
  );
  const liveRecord = recordId
    ? [...(history.data ?? []), ...(partials.data ?? [])].find(
        (r) => r.id === recordId,
      )
    : undefined;
  const livePosted =
    liveRecord !== undefined && reviewPostedAt(liveRecord) !== undefined;
  // Which modes the next run should ignore the prior review for — derived from
  // the clicked button's mode, never the shared store entry (avoids mislabeling).
  const [ignoredModes, setIgnoredModes] = useState<Set<ReviewMode>>(new Set());
  function toggleIgnore(m: ReviewMode) {
    setIgnoredModes((cur) => {
      const next = new Set(cur);
      if (next.has(m)) next.delete(m);
      else next.add(m);
      return next;
    });
  }

  // Third-party AI reviews (Copilot/CodeRabbit/…) posted on this remote PR, for
  // the "build on external reviews" banner. The run re-fetches them itself; this
  // only drives the banner + the opt-out. Remote PRs only.
  const external = useExternalReviews(context.repoPath, prKind, prRef);
  const externalReviewers = external.data?.reviewers ?? [];
  const externalCount = external.data?.items.length ?? 0;
  // A partial read discloses itself even with zero findings: no row would read
  // as "no external reviews" rather than "couldn't read them all".
  const externalIncomplete = external.data?.incomplete === true;
  const [ignoreExternal, setIgnoreExternal] = useState(false);

  // The author's "Notes for reviewers" on this remote PR (author-gated in the
  // resolver). The run re-resolves them itself; this only drives the row + its
  // per-run opt-out. No notes (or a local/Bitbucket PR) ⇒ the row stays hidden.
  const notes = useReviewerNotes(context.repoPath, prKind, prRef);
  const hasNotes = Boolean(notes.data?.reviewNotes?.trim());
  // Set only beside lifted notes: the read was partial, so newer notes may exist.
  const notesIncomplete =
    hasNotes && notes.data?.reviewNotesIncomplete === true;
  const [ignoreNotes, setIgnoreNotes] = useState(false);

  // Review output cites `#N` constantly, so linkify it against the PR's own repo.
  // `context.provider` is the FORGE provider too, but optional (absent on the
  // local-PR mount); forge status is the resolved source for linkify.
  const forgeProvider = useForgeStatus(context.repoPath).data?.provider;
  const refs = forgeProvider
    ? {
        provider: forgeProvider,
        repoPath: context.repoPath,
        lens: context.lens,
      }
    : undefined;

  const globalReviewAi = settings.data?.reviewAi;
  // Optional dedicated config for security audits (Settings → AI). When set and
  // no in-panel override is active, the Security-audit button runs it; the
  // general Review button always uses `globalReviewAi`.
  const securityReviewAi = settings.data?.securityReviewAi;
  // The provider/model picked in this panel is a per-run OVERRIDE — it changes
  // the model used for THIS review without rewriting the global default (set in
  // Settings → AI). Resets to the default when the panel remounts (e.g. a
  // different PR), so a one-off model choice never leaks into every future review.
  const [reviewOverride, setReviewOverride] = useState<NonNullable<
    typeof globalReviewAi
  > | null>(null);
  // An override copies the whole provider, so one that began on settings in doubt holds
  // defaults nobody chose. This keeps the review providers it began on: once the settings
  // are the user's, it goes if theirs are others, and stays if they kept these.
  const reviewProviders = [globalReviewAi, securityReviewAi];
  const [begunInDoubt, setBegunInDoubt] = useState<
    typeof reviewProviders | null
  >(null);
  if (begunInDoubt && settings.data && !settingsDoubt(settings.data)) {
    setBegunInDoubt(null);
    // By value and in any key order: the settings were read again.
    if (hashKey(begunInDoubt) !== hashKey(reviewProviders))
      setReviewOverride(null);
  }
  // Remembers the model picked for each provider across in-panel provider
  // switches (like Settings → AI's `modelMemory`), so flipping provider to
  // compare and back doesn't discard a choice. A ref, so it resets on remount
  // alongside `reviewOverride` — a one-off choice never leaks past this panel.
  const modelMemory = useRef<Partial<Record<AiProviderId, string>>>({});
  // The same for the CLI path, which names one provider's binary.
  const pathMemory = useRef<Partial<Record<AiProviderId, string>>>({});
  const reviewAi = reviewOverride ?? globalReviewAi;
  const provider = reviewAi?.provider ?? "anthropic";
  const needsKey = PROVIDERS_REQUIRING_KEY.includes(provider);
  const keyPreview = useSecretPreview(provider);
  const cliKind = providerKind(provider);
  const cliDetect = useQuery({
    queryKey: ["agent-detect", provider, reviewAi?.cliPath ?? ""],
    queryFn: () => detectAgentCli(cliKind!, reviewAi?.cliPath),
    enabled: Boolean(cliKind),
    staleTime: 60_000,
    networkMode: "always",
  });
  // Viewing a PR expresses no model-config intent, so the provider catalog is
  // fetched only once the user reaches the picker — sticky, so the list stays put
  // for the rest of the panel's life.
  const [modelsWanted, setModelsWanted] = useState(false);
  const available = useAvailableModels(
    reviewAi ?? {
      provider,
      model: "",
      ollamaBaseUrl: "",
      openaiCompatibleBaseUrl: "",
    },
    Boolean(keyPreview.data),
    undefined,
    { enabled: modelsWanted },
  );
  const models = available.data?.models ?? [];

  // Readiness signaling for the DEDICATED security model. The Security-audit
  // button routes to `securityReviewAi` exactly when there's no in-panel override
  // and one is configured (`securityPathActive` — the same condition that shows
  // the "Security audits use …" hint) — so when that config needs a key / CLI the
  // user hasn't set up, warn about IT specifically instead of letting the audit
  // die into the generic error state. Two distinct trigger cases:
  //  • `providerDiffers` — the security provider differs from the picker's active
  //    one, so it may need its OWN key or CLI (all three warnings apply).
  //  • `cliPathDiffers` — SAME provider (a CLI one) but a different `cliPath`, so
  //    the audit could point at a missing/unauthed binary the picker's warnings
  //    (keyed off the picker's path) never see (only the CLI warnings apply — a
  //    shared provider shares its key, so no key warning here).
  // When neither holds, the picker's own warnings above already cover the case, so
  // nothing extra renders. Hooks run every render (React rules); the render gates +
  // query `enabled` keep them cheap when the security path doesn't apply.
  const securityPathActive = !reviewOverride && Boolean(securityReviewAi);
  const secProvider = securityReviewAi?.provider ?? "anthropic";
  const secCliKind = providerKind(secProvider);
  const providerDiffers =
    securityPathActive && securityReviewAi?.provider !== provider;
  const cliPathDiffers =
    securityPathActive &&
    !providerDiffers &&
    Boolean(secCliKind) &&
    (securityReviewAi?.cliPath ?? "") !== (reviewAi?.cliPath ?? "");
  const secNeedsKey = PROVIDERS_REQUIRING_KEY.includes(secProvider);
  // Dedupes to the picker's own useSecretPreview(provider) at :174 when the
  // security path doesn't apply or shares the provider (same provider-keyed cache
  // entry, zero extra fetch); read only under `providerDiffers`, where the
  // argument is `secProvider`.
  const secKeyPreview = useSecretPreview(
    providerDiffers ? secProvider : provider,
  );
  const secCliDetect = useQuery({
    queryKey: ["agent-detect", secProvider, securityReviewAi?.cliPath ?? ""],
    queryFn: () => detectAgentCli(secCliKind!, securityReviewAi?.cliPath),
    enabled: Boolean(secCliKind) && (providerDiffers || cliPathDiffers),
    staleTime: 60_000,
    networkMode: "always",
  });

  function updateReview(patch: Partial<NonNullable<typeof reviewAi>>) {
    if (!reviewAi) return;
    if (!reviewOverride)
      setBegunInDoubt(settingsDoubt(settings.data) ? reviewProviders : null);
    setReviewOverride({ ...reviewAi, ...patch });
  }

  function run(mode: ReviewMode) {
    if (stale) return;
    // An explicit in-panel pick wins for BOTH buttons; untouched, a security
    // audit uses the dedicated `securityReviewAi` when configured, and every
    // other mode uses the global review model.
    const effective =
      reviewOverride ??
      (mode === "security" && securityReviewAi
        ? securityReviewAi
        : globalReviewAi);
    if (!effective || !settings.data) return;
    // Asked here, since `startReview` gets the provider alone.
    try {
      refuseInDoubt(settings.data);
    } catch (e) {
      toastError(e);
      return;
    }
    // `ai_review_triggered` is emitted in startReview when the run actually begins
    // (so it counts a drained queued run and skips a dismissed one), not here.
    generate(effective, mode, context, {
      ignorePrior: ignoredModes.has(mode),
      // Only suppress external reviews while their toggle is on screen.
      ignoreExternal: ignoreExternal && externalCount > 0,
      // Only suppress the notes while the toggle is actually ON SCREEN: the row
      // hides when the query refetches into an error/empty result, and a stale
      // `ignoreNotes` would then keep skipping them with no affordance to undo.
      ignoreNotes: ignoreNotes && hasNotes,
    });
  }

  // A post's reset unmounts the output and its controls (Post, Copy, links), so
  // focus there falls to <body>; this lands it where the confirm-swap fallback does
  // (the provider picker, else the panel host) once that commit is in. Armed by
  // every reset that ran, for the review target it ran on; focus a surviving
  // control holds is left alone. The panel is unkeyed across PR switches, so an
  // arm for another target is dropped (a render-time adjustment).
  const scopeKey = `${prKind}:${context.repoPath}#${context.lens}#${prRef}`;
  const visitKey = useRepoVisitKey(context.repoPath);
  // Keep in sync with the output chain from the error arm through keptPartial.
  const showsProse =
    text.trim() !== "" ||
    (phase !== "error" && !generating && keptPartial !== undefined);
  // An expanded saved review drawing text or thoughts, reported by
  // ReviewHistory; the prose watch drops folded thoughts.
  const [savedProse, setSavedProse] = useState(false);
  const find = useFindScope({
    scopeKey: `${visitKey}:${scopeKey}`,
    available: !stale && (showsProse || savedProse),
    rowPad: "px-3",
    watchProse: true,
    // The panel sits inside its PR view's scrolling column, so a match below the
    // column's fold reveals through the column, not just within the panel.
    revealInScrollHost: true,
  });
  // The panel stays mounted across pull requests, so each of its scrollers (the
  // find root, plus at full height the header and the output) opens another
  // review at its top. Change-only, so a mount or an `<Activity>` show (which
  // replays this setup) keeps its place.
  const scrollRoot = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const outputRef = useRef<HTMLDivElement | null>(null);
  const findRootRef = find.rootRef;
  const rootRef = useCallback(
    (node: HTMLDivElement | null) => {
      findRootRef(node);
      scrollRoot.current = node;
    },
    [findRootRef],
  );
  const scrolledFor = useRef(scopeKey);
  useLayoutEffect(() => {
    if (scrolledFor.current === scopeKey) return;
    scrolledFor.current = scopeKey;
    for (const el of [hostRef.current, scrollAreaViewport(outputRef.current)])
      if (el) el.scrollTop = 0;
    resetDetailColumn(scrollRoot.current);
    // The column reset keeps only what the inner scrollers left showing, so a
    // focused control kept across reviews is revealed through them.
    keepFocusInView(scrollRoot.current);
  }, [scopeKey]);
  // Crossing the pane's short threshold hands scrolling between the header and
  // output and the find root, which can leave a focused control out of view.
  // The container query decides the mode, so it is read from the header's
  // computed overflow, never recomputed; a resize within one mode does nothing.
  const paneEl = useRef<HTMLDivElement | null>(null);
  const findPaneRef = find.paneRef;
  const paneRef = useCallback(
    (node: HTMLDivElement | null) => {
      findPaneRef(node);
      paneEl.current = node;
    },
    [findPaneRef],
  );
  useEffect(() => {
    const pane = paneEl.current;
    const host = hostRef.current;
    const view = pane?.ownerDocument.defaultView;
    if (!pane || !host || !view) return;
    const modeOf = () => view.getComputedStyle(host).overflowY;
    let mode = modeOf();
    const observer = new ResizeObserver(() => {
      const next = modeOf();
      if (next === mode) return;
      mode = next;
      keepFocusInView(scrollRoot.current);
    });
    observer.observe(pane);
    return () => observer.disconnect();
  }, []);
  const scopeKeyRef = useLatestRef(scopeKey);
  const holdRef = useLatestRef(conversationHoldReason);
  const staleRef = useLatestRef(stale);
  // The confirm host is app-level, so a dialog can outlive this panel, whose
  // refs then freeze at the scope it left.
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [focusArmedFor, setFocusArmedFor] = useState<string | null>(null);
  if (focusArmedFor !== null && focusArmedFor !== scopeKey)
    setFocusArmedFor(null);
  const pickerRef = useRef<HTMLButtonElement>(null);
  const showPost = Boolean(onPost) && text.trim() !== "" && !generating;
  useLayoutEffect(() => {
    if (showPost || focusArmedFor === null) return;
    setFocusArmedFor(null);
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    const picker = pickerRef.current;
    picker?.focus();
    if (document.activeElement !== picker) hostRef.current?.focus();
  }, [showPost, focusArmedFor]);
  // LocalPrView's `posting` covers every update write on the PR, not only comments.
  const postPendingReason =
    prKind === "local" ? ACT_PENDING_REASON : COMMENT_POST_PENDING_REASON;

  // The queued run is `prRef`'s, which under `stale` may not be the PR painted.
  const dismissHold = useDisabledReason({
    disabled: stale,
    reason: PR_SWITCH_LOADING_REASON,
    onClick: () => {
      if (!stale) dismissQueued();
    },
  });

  async function post() {
    if (
      !onPost ||
      !text.trim() ||
      posting ||
      conversationHoldReason !== null ||
      stale
    )
      return;
    // The stamp target and the posted run, pinned before any await: a run starting
    // mid-post takes the entry (and clears its recordId), and a PR switch moves
    // context. The stamp and the reset stay with this one.
    const stampId = recordId;
    const stampRepo = context.repoPath;
    const stampLens = context.lens;
    const stampKind = prKind;
    const stampRef = prRef;
    const postedRun = reviewRunSeq(target);
    const postedScope = scopeKey;
    // A local PR is posted into app data, where no forge cross-reference or
    // notification exists — the refs warning would be false there.
    const suspectRefs =
      prKind === "remote"
        ? findSuspectRefs(
            text,
            // Keyed off the same resolved forge status the linkifier uses; while
            // it's unresolved the detector's both-trigger default applies —
            // over-warning in that window beats a missed live `!N`.
            forgeProvider ? REF_TRIGGERS[forgeProvider] : undefined,
            // GitHub's reference filter runs post-render and links `\#N` anyway;
            // GitLab honors the escape (measured on both) — so only GitLab gets
            // escaped refs excused from the warning.
            forgeProvider !== "gitlab",
          )
        : [];
    // The text is never rewritten here — the user decides.
    // The run's stored record tells a timeout from a failure, which the phase
    // can't; until it loads the live entry's flag does. A cancelled run saves none.
    let incomplete = LIVE_INCOMPLETE[phase] ?? null;
    if (liveRecord) incomplete = recordIncomplete(liveRecord);
    else if (phase === "error" && timedOut) incomplete = "timed-out";
    const confirm = reviewPostConfirm({
      incomplete,
      already: livePosted,
      suspectRefs,
    });
    if (confirm) {
      if (!(await useConfirm.getState().ask(confirm))) return;
      // Read fresh: the dialog's answer counts only for the PR still selected
      // and shown here (mounted, no hold, not stale, same scope).
      if (
        !mountedRef.current ||
        holdRef.current !== null ||
        staleRef.current ||
        scopeKeyRef.current !== postedScope
      )
        return;
    }
    const label = mode === "security" ? "security audit" : "review";
    const body = buildAiCommentBody({
      kind: label,
      model: model || reviewAi?.model || "model",
      automated: false,
      text,
    });
    try {
      await onPost(body, { asBot: true });
    } catch {
      // The caller surfaces the error; keep the text so it isn't lost.
      return;
    }
    // No await before these: while the text stays up, a second click posts again.
    // Read fresh: a run started mid-post owns the entry now and keeps its output.
    if (postedRun !== undefined && reviewRunSeq(target) === postedRun) {
      // The target on screen now, read fresh: a switch mid-post renders another PR.
      if (scopeKeyRef.current === postedScope) setFocusArmedFor(postedScope);
      reset();
    }
    toast.success(reviewPostedToast(mode));
    if (stampId)
      stampReviewPosted(queryClient, {
        repo: stampRepo,
        lens: stampLens,
        kind: stampKind,
        ref: stampRef,
        id: stampId,
      });
  }

  return (
    <div
      ref={paneRef}
      tabIndex={-1}
      onKeyDown={find.onPaneKeyDown}
      className={cn(
        "flex flex-col outline-none",
        DETAIL_BODY_MIN_CLASS,
        SHORT_PANE_HOST_CLASS,
      )}
    >
      {find.bar}

      {/* One find root over the header and the output, so an expanded saved review
          is searched before the live one; the bar's row stays outside it, so its own
          count text never queues a re-count. It scrolls when the column is shorter than
          the header's and the output's min-h-24 floors together, and in a short pane
          it is the panel's only scroller; pb-2 is the 8px bottom slack every scroller
          holding a Switch keeps. */}
      <div
        ref={rootRef}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-2"
      >
        {/* The header shrinks and scrolls down to its min-h-24 floor before the output
            gives up its own, so growable content (banners, an expanded saved review)
            never pushes past the panel; a short pane keeps it whole and the find root
            scrolls instead, since nested scrollers leave too little to read. Also
            ReviewHistory's confirm-swap host: a clear or last delete takes the whole
            disclosure along, so focus lands on the provider picker (its Enter only
            opens a menu, never a run), else here. */}
        <div
          ref={hostRef}
          data-confirm-host
          tabIndex={-1}
          className="min-h-24 space-y-2 overflow-y-auto border-b p-3 outline-none short-pane:shrink-0 short-pane:overflow-visible"
        >
          {/* DOM capture, not Base UI event props. Pointer-down is load-bearing:
              WebKit doesn't focus buttons on click, and the Select moves focus into
              a portalled popup outside this container. */}
          <div
            className="grid grid-cols-2 gap-2"
            onFocusCapture={() => setModelsWanted(true)}
            onPointerDownCapture={() => setModelsWanted(true)}
          >
            <Select
              items={PROVIDER_LABELS}
              value={provider}
              onValueChange={(v) => {
                // Re-picking the current provider (a held Enter landing here)
                // must not mint a per-review override.
                if (!v || !reviewAi || v === provider) return;
                const next = v as AiProviderId;
                modelMemory.current[provider] = reviewAi.model;
                pathMemory.current[provider] = reviewAi.cliPath;
                updateReview({
                  provider: next,
                  model:
                    modelMemory.current[next] ?? defaultModelForProvider(next),
                  cliPath: pathMemory.current[next],
                });
              }}
            >
              <SelectTrigger
                ref={pickerRef}
                data-confirm-fallback
                className="w-full"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PROVIDER_IDS.map((id) => (
                  <SelectItem key={id} value={id}>
                    {PROVIDER_LABELS[id]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Combobox
              items={models}
              inputValue={reviewAi?.model ?? ""}
              onInputValueChange={(v, details) => {
                if (!refusesEscape(details)) updateReview({ model: v });
              }}
              // UNCLAMPED on purpose: Base UI syncs the input to the selected
              // item's label as the popup finishes closing, and a null selection
              // syncs it to "" — clamping to the catalog would wipe a typed id.
              value={reviewAi?.model || null}
              onValueChange={(v, details) => {
                if (!refusesEscape(details) && v) updateReview({ model: v });
              }}
              openOnInputClick
            >
              <ComboboxInput
                aria-label="Model"
                className="w-full"
                placeholder={
                  defaultModelForProvider(provider) || "Account default"
                }
              />
              <ComboboxContent>
                <ComboboxEmpty>
                  {modelPickerEmptyText(available.isFetching)}
                </ComboboxEmpty>
                <ComboboxList>
                  {(item: string) => (
                    <ComboboxItem key={item} value={item}>
                      <span
                        className="truncate font-mono"
                        onMouseEnter={clipTitleFromText}
                      >
                        {item}
                      </span>
                    </ComboboxItem>
                  )}
                </ComboboxList>
              </ComboboxContent>
            </Combobox>
          </div>
          {reviewOverride && (
            <p className="text-xs text-muted-foreground">
              Model set for this review only — the default lives in Settings →
              AI.
            </p>
          )}
          {!reviewOverride &&
            securityReviewAi &&
            globalReviewAi &&
            (securityReviewAi.provider !== globalReviewAi.provider ||
              securityReviewAi.model !== globalReviewAi.model) && (
              <p className="text-xs text-muted-foreground">
                Security audits use {PROVIDER_LABELS[securityReviewAi.provider]}{" "}
                · {securityReviewAi.model || "default model"} — set in Settings
                → AI.
              </p>
            )}
          {needsKey && !keyPreview.data && (
            <p className="text-xs text-warning">
              No {PROVIDER_LABELS[provider]} API key saved — add one in Settings
              to run a review.
            </p>
          )}
          {cliKind &&
            cliDetect.data &&
            !cliDetect.data.found &&
            !hasNote(cliDetect.data) && (
              <p className="text-xs text-warning">
                {PROVIDER_LABELS[provider]} not found — install it or set its
                path in Settings.
              </p>
            )}
          {cliKind &&
            cliDetect.data?.found &&
            cliDetect.data.authed === "notAuthed" && (
              <p className="text-xs text-warning">
                {PROVIDER_LABELS[provider]} is installed but not signed in — run{" "}
                <code className="font-mono">{LOGIN_COMMAND[cliKind]}</code> in a
                terminal.
              </p>
            )}
          {cliKind && cliDetect.data && hasNote(cliDetect.data) && (
            <p className="text-xs text-warning">{cliDetect.data.unsupported}</p>
          )}
          {providerDiffers && secNeedsKey && !secKeyPreview.data && (
            <p className="text-xs text-warning">
              No {PROVIDER_LABELS[secProvider]} API key saved — add one in
              Settings to run a security audit.
            </p>
          )}
          {(providerDiffers || cliPathDiffers) &&
            secCliKind &&
            secCliDetect.data &&
            !secCliDetect.data.found &&
            !hasNote(secCliDetect.data) && (
              <p className="text-xs text-warning">
                {PROVIDER_LABELS[secProvider]} not found — install it or set its
                path in Settings; security audits use it.
              </p>
            )}
          {(providerDiffers || cliPathDiffers) &&
            secCliKind &&
            secCliDetect.data?.found &&
            secCliDetect.data.authed === "notAuthed" && (
              <p className="text-xs text-warning">
                {PROVIDER_LABELS[secProvider]} is installed but not signed in —
                run{" "}
                <code className="font-mono">{LOGIN_COMMAND[secCliKind]}</code>{" "}
                in a terminal to run a security audit.
              </p>
            )}
          {(providerDiffers || cliPathDiffers) &&
            secCliKind &&
            secCliDetect.data &&
            hasNote(secCliDetect.data) && (
              <p className="text-xs text-warning">
                {secCliDetect.data.unsupported} Security audits use{" "}
                {PROVIDER_LABELS[secProvider]}.
              </p>
            )}
          <div className="flex flex-wrap items-center gap-2">
            <AnimatePresence mode="wait" initial={false}>
              {generating ? (
                <m.div
                  key="cancel"
                  className="flex flex-wrap items-center gap-2"
                  initial={{ opacity: 0, scale: 0.96 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.96 }}
                  transition={quickTransition}
                >
                  {/* Live under `stale` too, so a running review can be
                      stopped while another pull request's details load. */}
                  <Button variant="outline" size="sm" onClick={cancel}>
                    <XIcon data-icon="inline-start" />
                    Cancel
                  </Button>
                  {/* Queued runs have no startedAt yet — Cancel shows alone until
                      the run is actually running. */}
                  {startedAt != null && (
                    <ElapsedTime
                      since={startedAt}
                      className="text-xs text-muted-foreground"
                    />
                  )}
                  {/* Queue the OTHER mode to run next — one output surface, so it
                      starts when this run finishes. Hidden once something's queued
                      (only two modes exist). */}
                  {!queuedMode && (
                    <DisabledReasonButton
                      variant="ghost"
                      size="sm"
                      disabled={stale}
                      reason={PR_SWITCH_LOADING_REASON}
                      onClick={() =>
                        run(mode === "security" ? "general" : "security")
                      }
                    >
                      {mode === "security" ? (
                        <SparkleIcon data-icon="inline-start" />
                      ) : (
                        <ShieldCheckIcon data-icon="inline-start" />
                      )}
                      Queue {mode === "security" ? "review" : "security audit"}
                    </DisabledReasonButton>
                  )}
                </m.div>
              ) : (
                <m.div
                  key="run"
                  className="flex items-center gap-2"
                  initial={{ opacity: 0, scale: 0.96 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.96 }}
                  transition={quickTransition}
                >
                  <DisabledReasonButton
                    size="sm"
                    disabled={stale}
                    reason={PR_SWITCH_LOADING_REASON}
                    onClick={() => run("general")}
                  >
                    <SparkleIcon data-icon="inline-start" />
                    Review
                  </DisabledReasonButton>
                  <DisabledReasonButton
                    variant="outline"
                    size="sm"
                    disabled={stale}
                    reason={PR_SWITCH_LOADING_REASON}
                    onClick={() => run("security")}
                  >
                    <ShieldCheckIcon data-icon="inline-start" />
                    Security audit
                  </DisabledReasonButton>
                </m.div>
              )}
            </AnimatePresence>
            {text.trim() && !generating && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => copyText(text, "Review copied")}
              >
                <CopyIcon data-icon="inline-start" />
                Copy
              </Button>
            )}
            {/* ONE element across the posted flip, so focus stays on it. */}
            {showPost && (
              <DisabledReasonButton
                variant="ghost"
                size="sm"
                disabled={posting || conversationHoldReason !== null || stale}
                reason={
                  posting
                    ? postPendingReason
                    : (conversationHoldReason ?? PR_SWITCH_LOADING_REASON)
                }
                onClick={post}
              >
                {posting && <Spinner data-icon="inline-start" />}
                {livePosted ? "Post again" : "Post as comment"}
              </DisabledReasonButton>
            )}
            {phase === "done" &&
              text.trim() &&
              !generating &&
              startedAt != null &&
              endedAt != null &&
              endedAt > startedAt && (
                <span className="text-xs text-muted-foreground">
                  took {formatDuration(endedAt - startedAt)}
                </span>
              )}
          </div>
          {queuedMode && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              <ClockIcon className="size-3 shrink-0" />
              <span className="min-w-0">
                {queuedMode === "security" ? "Security audit" : "Review"} queued
                — runs when the{" "}
                {mode === "security" ? "security audit" : "review"} finishes.
              </span>
              <span
                className={cn(
                  dismissHold.blockedReason !== null && "cursor-not-allowed",
                )}
                title={dismissHold.wrapperTitle}
              >
                <button
                  type="button"
                  className={cn(
                    "cursor-pointer underline-offset-2 hover:underline",
                    ARIA_DISABLED_CLASS,
                  )}
                  aria-describedby={dismissHold.describedBy}
                  {...dismissHold.nativeProps}
                >
                  Dismiss
                </button>
                {dismissHold.blockedReason !== null && (
                  <span id={dismissHold.reasonId} hidden>
                    {dismissHold.blockedReason}
                  </span>
                )}
              </span>
            </div>
          )}
          {REVIEW_MODES.map((m) => {
            const prior = latestByMode[m];
            if (!prior) return null;
            const ignored = ignoredModes.has(m);
            const label = m === "security" ? "security audit" : "review";
            return (
              <div
                key={m}
                className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground"
              >
                <SparkleIcon className="size-3 shrink-0" />
                <span className="min-w-0">
                  {ignored ? (
                    `Next ${label} starts fresh, ignoring your previous one.`
                  ) : validEpochMs(prior.finishedAt) ? (
                    <>
                      {`Next ${label} builds on your last (`}
                      <RelativeTime
                        date={new Date(prior.finishedAt).toISOString()}
                      />
                      {")."}
                    </>
                  ) : (
                    // A corrupt persisted stamp would throw in `toISOString` —
                    // drop the parenthetical, never the sentence.
                    `Next ${label} builds on your last.`
                  )}
                </span>
                <button
                  type="button"
                  aria-pressed={ignored}
                  disabled={generating}
                  className="cursor-pointer underline-offset-2 hover:underline disabled:opacity-50"
                  onClick={() => toggleIgnore(m)}
                >
                  {ignored ? "Use previous review" : "Ignore previous review"}
                </button>
              </div>
            );
          })}
          {hasNotes && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              <NotePencilIcon className="size-3 shrink-0" />
              <span className="min-w-0">
                {ignoreNotes
                  ? "Ignoring the author's notes for reviewers."
                  : "Next review reads the author's notes for reviewers."}
              </span>
              <button
                type="button"
                aria-pressed={ignoreNotes}
                disabled={generating}
                className="cursor-pointer underline-offset-2 hover:underline disabled:opacity-50"
                onClick={() => setIgnoreNotes((v) => !v)}
              >
                {ignoreNotes ? "Use author notes" : "Ignore author notes"}
              </button>
            </div>
          )}
          {notesIncomplete && !ignoreNotes && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              <WarningIcon className="size-3 shrink-0" />
              <span className="min-w-0">
                Newer notes from the author may be missing.
              </span>
            </div>
          )}
          {externalCount > 0 && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              <RobotIcon className="size-3 shrink-0" />
              <span className="min-w-0">
                {ignoreExternal
                  ? `Ignoring ${externalCount} finding${externalCount === 1 ? "" : "s"} from ${externalReviewers.join(", ")}.`
                  : `Next review weighs ${externalCount} finding${externalCount === 1 ? "" : "s"} from ${externalReviewers.join(", ")} as context.`}
              </span>
              <button
                type="button"
                aria-pressed={ignoreExternal}
                disabled={generating}
                className="cursor-pointer underline-offset-2 hover:underline disabled:opacity-50"
                onClick={() => setIgnoreExternal((v) => !v)}
              >
                {ignoreExternal
                  ? "Use external reviews"
                  : "Ignore external reviews"}
              </button>
            </div>
          )}
          {/* The zero-findings arm has no Ignore toggle, so it never hides. */}
          {externalIncomplete && (externalCount === 0 || !ignoreExternal) && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              <WarningIcon className="size-3 shrink-0" />
              <span className="min-w-0">
                {externalCount > 0
                  ? "Some external reviewer findings may be missing."
                  : "External reviewer findings may be missing."}
              </span>
            </div>
          )}
          {cliKind !== "codex" && (
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <Switch
                size="sm"
                checked={Boolean(reviewAi?.cliRepoAware)}
                onCheckedChange={(checked) =>
                  updateReview({ cliRepoAware: checked })
                }
                disabled={generating}
              />
              {(cliKind && AGENTIC_TOGGLE_LABELS[cliKind]) ??
                DEFAULT_AGENTIC_TOGGLE_LABEL}
            </label>
          )}
          {cliKind === "codex" && (
            <p className="text-xs text-muted-foreground">
              Codex reads repo files for context (read-only sandbox).
            </p>
          )}
          {/* The last run saw a truncated diff with no tools to compensate. Every
              provider but codex (always repo-aware, so it has no toggle) can turn
              agentic review on in place; an already-agentic run sets the flag
              false, so it never reaches here, but the guards hold anyway. */}
          {truncatedCoverage &&
            !generating &&
            cliKind !== "codex" &&
            !reviewAi?.cliRepoAware && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                <WarningIcon className="size-3 shrink-0" />
                <span className="min-w-0">
                  This review saw a truncated diff — agentic review lets it read
                  the changed files directly.
                </span>
                <button
                  type="button"
                  className="cursor-pointer underline-offset-2 hover:underline"
                  onClick={() => updateReview({ cliRepoAware: true })}
                >
                  Enable agentic review
                </button>
              </div>
            )}
          <ReviewHistory
            repoPath={context.repoPath}
            lens={context.lens}
            prKind={prKind}
            prRef={prRef}
            onPost={onPost}
            posting={posting}
            stale={stale}
            conversationHoldReason={conversationHoldReason}
            onShowsProse={setSavedProse}
          />
        </div>

        {/* ph-no-capture: AI review output quotes the user's code — block from replay.
            overflow-hidden contains the content's natural height (vendored Root is
            `relative`-only) so long review output can't leak a window scrollbar. The
            min-h-24 floor keeps a few lines of output in view however tall the header;
            a short pane gives it its natural height, so the find root scrolls it. */}
        <ScrollArea
          ref={outputRef}
          className="ph-no-capture min-h-24 flex-1 overflow-hidden short-pane:flex-none"
        >
          <div className="p-4">
            {deltaState &&
              DELTA_NOTE[deltaState] &&
              (text.trim() || generating) && (
                <p className="mb-3 flex items-center gap-1.5 text-xs text-warning">
                  <WarningIcon className="size-3.5 shrink-0" />
                  {DELTA_NOTE[deltaState]}
                </p>
              )}
            {/* Only a finished review: the text never moves while it streams; a
                running review shows the sentence only in its status line, before
                any text arrives. */}
            {phase === "done" && text.trim() && (
              <ReviewNotices notices={notices} className="mb-3" />
            )}
            {phase === "error" ? (
              <div className="space-y-2">
                <p className="flex items-start gap-1.5 text-xs text-destructive">
                  <WarningIcon className="mt-0.5 size-3.5 shrink-0" />
                  <span>
                    {error ||
                      "The review failed. Check the model and try again."}
                  </span>
                </p>
                {/* Keep any partial output that streamed before it failed. */}
                {text.trim() && <Markdown refs={refs}>{text}</Markdown>}
              </div>
            ) : text.trim() ? (
              <>
                <Markdown refs={refs} streaming={generating}>
                  {text}
                </Markdown>
                {thoughts.trim() && <ThoughtsDisclosure thoughts={thoughts} />}
              </>
            ) : generating ? (
              <p className="flex items-center gap-2 text-xs text-muted-foreground">
                <Spinner className="size-3" />
                {status || "Starting review…"}
              </p>
            ) : keptPartial ? (
              <div className="space-y-2">
                <p className="flex items-start gap-1.5 text-xs text-warning">
                  <ClockIcon className="mt-0.5 size-3.5 shrink-0" />
                  <span>
                    {partialReviewReason(keptPartial).timedOut
                      ? "Timed out"
                      : "Stopped early"}{" "}
                    — partial output kept. Run it again for a full review.
                  </span>
                </p>
                <Markdown refs={refs}>{reviewText(keptPartial)}</Markdown>
                {/* After a restart this record is the only copy of the output, so it needs
                    its own copy path — the live run's Copy above is gone with the run. */}
                <Button
                  variant="ghost"
                  size="xs"
                  className="text-muted-foreground"
                  onClick={() =>
                    copyText(reviewText(keptPartial), "Partial output copied")
                  }
                >
                  <CopyIcon data-icon="inline-start" />
                  Copy
                </Button>
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                Run a general review or a security audit of this {prNoun}'s
                changes with the selected model. The result appears here and
                isn't shared unless you post it.
              </p>
            )}
          </div>
        </ScrollArea>
      </div>
    </div>
  );
}
