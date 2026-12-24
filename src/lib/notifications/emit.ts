import { pathIsDir, repoOriginPath, validateRepo } from "@/lib/git/api";
import { normPath } from "@/lib/git/path";
import {
  peekRepoIdentity,
  repoIdentity,
  repoIdentityUnmemoized,
} from "@/lib/git/repo-identity";
import { withDeadline } from "@/lib/local-landing/deadline";
import { notify, notifyIfUnfocused } from "@/lib/notify";
import {
  DEFAULT_SETTINGS,
  loadSettings,
  type NotificationOutcome,
  type NotificationSource,
  type OutcomeSource,
} from "@/lib/settings/api";
import {
  AI_NOTIFICATION_KINDS,
  DEDUPE_WINDOW_MS,
  type NotificationClick,
  pushNotification,
} from "@/lib/stores/notifications";
import { deliveredChannels, overrideForRepo } from "./overrides";

export interface EmitOsPing {
  title: string;
  body?: string;
  /** "unfocused" → notifyIfUnfocused; "always" → notify (agent surfaces ping
   *  even focused — you may be watching a different session). */
  focus: "unfocused" | "always";
}

/** When each `source:repoPath:producerKey` last claimed the window. Held here rather
 *  than left to the inbox's own dedupe because that one can only suppress the row,
 *  never the OS ping. A key is claimed synchronously and RELEASED again if the gates
 *  end up delivering nothing, so a suppressed no-op can't shadow the next event. */
const lastEmit = new Map<string, number>();
/** Bound on a long session's key churn; the oldest delivered key is evicted first
 *  (insertion order tracks delivery time, since every write re-inserts). */
const MAX_DEDUPE_KEYS = 500;

/** How long the reads behind a click's stamps may hold up a delivery before the row
 *  ships without them: they make the click land right, never a precondition. */
const STAMP_TIMEOUT_MS = 1_500;

/** The stamp reads still running, by read and folder, each with the moment the send
 *  that started it stops waiting. */
const running = new Map<string, { read: Promise<unknown>; until: number }>();

/** Joins the `kind` of read running for `repoPath`, else starts `read`, so sends that
 *  wait for the same reads can't swap their rows. Joined only until the `deadline` of
 *  the send that started it, so a hung read can't hold later sends; nothing outlives
 *  the settle. */
function sharedRead<T>(
  read: (repoPath: string) => Promise<T>,
  kind: "live" | "identity" | "root",
  repoPath: string,
  deadline: number,
): Promise<T> {
  const key = `${kind}:${repoPath}`;
  const joined = running.get(key);
  // Each kind names one read, so the entry holds what that read answers.
  if (joined && Date.now() < joined.until) return joined.read as Promise<T>;
  const started = read(repoPath);
  const entry = { read: started, until: deadline };
  running.set(key, entry);
  // A read that outlived its deadline may have been replaced by a newer one.
  const drop = () => {
    if (running.get(key) === entry) running.delete(key);
  };
  started.then(drop, drop);
  return started;
}

const rootOf = async (repoPath: string) => (await validateRepo(repoPath)).root;

/** Check-and-set, synchronous by contract: two same-tick fires must not both pass
 *  the window. True = this key already holds the window and is suppressed. */
function seenRecently(key: string, now: number): boolean {
  const last = lastEmit.get(key);
  if (last !== undefined && now - last < DEDUPE_WINDOW_MS) return true;
  for (const [k, ts] of lastEmit) {
    if (now - ts >= DEDUPE_WINDOW_MS) lastEmit.delete(k);
  }
  lastEmit.delete(key);
  lastEmit.set(key, now);
  while (lastEmit.size > MAX_DEDUPE_KEYS) {
    const oldest = lastEmit.keys().next().value;
    if (oldest === undefined) break;
    lastEmit.delete(oldest);
  }
  return false;
}

/** Hands a claimed window back when the gates delivered nothing, but only if this
 *  call still owns it — a later fire's claim must never be cancelled by an earlier
 *  one settling. */
function releaseDedupeKey(key: string, claimedAt: number): void {
  if (lastEmit.get(key) === claimedAt) lastEmit.delete(key);
}

/**
 * The single gate every notification producer calls: it resolves the source's
 * channels (global settings merged with the repo's override) and delivers the
 * inbox row, the OS ping, or neither. Fire-and-forget: internally async, never
 * throws or rejects — a missed notification must never break the work that fired
 * it.
 *
 * Each read degrades to its own default independently: a failed settings read
 * falls back to DEFAULT_SETTINGS (every channel on, AI unhidden) while a surviving
 * repo override still applies, and a failed override read leaves the user's real
 * global prefs governing. Silence is never the failure mode.
 */
export function emitNotification(
  input:
    | {
        source: OutcomeSource;
        /** Compulsory by type, which is why a CI producer cannot forget to hand
         *  the outcome filter the class it needs. */
        outcome: NotificationOutcome;
        row: Parameters<typeof pushNotification>[0];
        os?: EmitOsPing;
      }
    | {
        source: Exclude<NotificationSource, OutcomeSource>;
        /** No outcome axis — `never` so passing one is a compile error rather than
         *  a field the gate silently ignores. */
        outcome?: never;
        row: Parameters<typeof pushNotification>[0];
        os?: EmitOsPing;
      },
): void {
  const { source, os, outcome } = input;
  // Taken out of the row, so only the stamp computed below reaches either channel.
  const { repoId: givenId, ...row } = input.row;
  // Producer keys vary: most are repo-unqualified (`opened:42`), a few already
  // embed the path (harmlessly duplicated here), so isolation rests on THIS
  // uniform prefix, not the producer — and the inbox gets the key we claimed.
  const dedupeKey = row.dedupeKey
    ? `${source}:${row.repoPath}:${row.dedupeKey}`
    : undefined;
  // Claimed before the first await, so two same-tick fires of one transition can't
  // both get through and double-deliver on BOTH channels.
  const claimedAt = Date.now();
  if (dedupeKey && seenRecently(dedupeKey, claimedAt)) return;
  void (async () => {
    // Before any read below, which can replace what the memo holds.
    const held = peekRepoIdentity(row.repoPath);
    // Probe THEN read: resolving a DEAD path caches the raw-path fallback under the
    // key every identity-keyed store reads. All share one deadline, so a hung mount
    // holds a delivery until then at most.
    const { target } = row;
    const inUpstream =
      target?.type === "pr" &&
      target.kind === "remote" &&
      target.lens === "upstream";
    const deadline = Date.now() + STAMP_TIMEOUT_MS;
    const probe = sharedRead(pathIsDir, "live", row.repoPath, deadline).catch(
      () => false,
    );
    const whileLive = (read: () => Promise<string>) =>
      withDeadline<string | undefined>(
        probe.then((live) => (live ? read() : undefined)),
        deadline,
        undefined,
      );
    // With no answer the memo is still PEEKED — read-only, so no poisoning — because
    // a repo muted under its identity key must stay muted once its checkout is gone.
    const keyed = whileLive(() => repoIdentity(row.repoPath)).then(
      (id) => id ?? peekRepoIdentity(row.repoPath) ?? row.repoPath,
    );
    const gitStamp = async () => {
      const [known, fresh] = await Promise.all([
        keyed,
        whileLive(() =>
          sharedRead(
            repoIdentityUnmemoized,
            "identity",
            row.repoPath,
            deadline,
          ),
        ),
      ]);
      // The click follows what git says now: the memo outlives a folder another
      // repository took over. Git answering the path itself found no repository
      // there, and the memo then still leads to the main checkout.
      const now = fresh === undefined || fresh === row.repoPath ? known : fresh;
      if (held === undefined || normPath(now) === normPath(held)) return now;
      if (now === row.repoPath) return held;
      // Git walks up, so a folder that lost its own `.git` inside another
      // repository answers with the enclosing one, and keeps what was held. An
      // unread root settles neither, so nothing is named.
      const root = await whileLive(() =>
        sharedRead(rootOf, "root", row.repoPath, deadline),
      );
      if (root === undefined) return row.repoPath;
      return normPath(root) === normPath(row.repoPath) ? now : held;
    };
    // An automation result stays on the memo's key, the one it is saved under.
    // Elsewhere a producer that read the identity as its work began is believed
    // over git's answer now.
    const stamped =
      target?.type === "automation-result" ? keyed : (givenId ?? gitStamp());
    const [settings, stamp, override, upstreamProject] = await Promise.all([
      loadSettings().catch(() => DEFAULT_SETTINGS),
      stamped,
      // Always the memo's key, which every per-repo store is keyed by, never the
      // fresh stamp. A raw path here reads the legacy override key only and never
      // reaches the resolver, so on a cold memo a mute stored under the identity is
      // missed for that one event, the price of never blocking delivery on a hung
      // mount.
      keyed
        .then((id) => overrideForRepo(row.repoPath, id))
        .catch(() => undefined),
      // Never for origin, whose address a rename made in the app rewrites, nor
      // over a project the producer read as its work began.
      inUpstream && !target.upstreamProject
        ? whileLive(async () => {
            const { path } = await repoOriginPath(row.repoPath, "upstream");
            return path;
          })
        : undefined,
    ]);
    // A cold-cache dead path, hung probe, unresolvable repo or unread root all answer
    // the raw path, and an absent stamp is the honest answer for each: a checkout path
    // posing as an identity key would mislead the click-time ladder.
    const repoId = stamp === row.repoPath ? undefined : stamp;
    const clickTarget =
      inUpstream && upstreamProject ? { ...target, upstreamProject } : target;
    // The kind rides along for every source; the seam scopes it to the one source
    // that carries a kind axis.
    const channels = deliveredChannels(
      settings.notifications,
      override,
      source,
      outcome,
      row.kind,
    );
    const rowId = channels.inApp
      ? pushNotification({
          ...row,
          target: clickTarget,
          ...(dedupeKey ? { dedupeKey } : {}),
          ...(repoId ? { repoId } : {}),
        })
      : undefined;
    // Hiding AI features mutes the OS ping for AI-minted kinds — a hidden feature
    // must not tap you on the shoulder — but never the inbox row above, which the
    // dock filters at render time.
    const aiMuted = settings.hideAi && AI_NOTIFICATION_KINDS.has(row.kind);
    const pinged = Boolean(os) && channels.os && !aiMuted;
    if (os && pinged) {
      const click: NotificationClick = {
        id: rowId,
        kind: row.kind,
        target: clickTarget,
        repoPath: row.repoPath,
        repoName: row.repoName,
        repoId,
      };
      void (os.focus === "always"
        ? notify(os.title, os.body, click)
        : notifyIfUnfocused(os.title, os.body, click));
    }
    // Nothing left the gate, so the window was never really used — hand it back,
    // or a source switched on mid-window would lose its first real event.
    if (dedupeKey && !channels.inApp && !pinged) {
      releaseDedupeKey(dedupeKey, claimedAt);
    }
  })().catch(() => {
    // best-effort — a missed notification must never break the work that fired it
  });
}
