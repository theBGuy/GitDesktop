// What `@` and `#` offer in the composer: the session's files, and the forge's issues and
// pull requests, each of which also joins the draft as context.
import type { QueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { type DraftKey, useAgentStore } from "@/features/agent/store";
import { isSameReference } from "@/features/agent/store/drafts";
import type { DraftContext } from "@/features/agent/store/types";
import {
  type MentionCandidate,
  type MentionSource,
  type MentionTrigger,
  useMentionCandidates,
} from "@/features/conversations/useMentionCandidates";
import { presentError } from "@/lib/error-summary";
import {
  issueDetailsOptions,
  prDetailsOptions,
  useForgeStatus,
  useTrackedFiles,
} from "@/lib/git/queries";
import type { RemoteLens } from "@/lib/git/types";
import { useRepoLens } from "@/lib/repo-lens/queries";
import { say, startWaiting, stopWaiting } from "./pending";

const MAX_FILES = 8;

export type ReferenceKind = "issue" | "pull";

export interface Reference {
  kind: ReferenceKind;
  number: number;
  /** As the user reads it: "#12", or GitLab's "!12". */
  ref: string;
}

function fileCandidate(path: string): MentionCandidate {
  const slash = path.lastIndexOf("/") + 1;
  return {
    key: `file:${path}`,
    insert: path,
    label: path.slice(slash),
    detail: path.slice(0, slash) || undefined,
  };
}

function matchingFiles(files: string[], query: string): MentionCandidate[] {
  const needle = query.toLowerCase();
  const found: MentionCandidate[] = [];
  for (const path of files) {
    if (needle && !path.toLowerCase().includes(needle)) continue;
    found.push(fileCandidate(path));
    if (found.length === MAX_FILES) break;
  }
  return found;
}

const isForgeTrigger = (trigger: MentionTrigger) => trigger !== "@";

export interface ComposerMentions {
  source: MentionSource;
  /** The trigger that lists this kind here; null while the forge can't be asked. */
  triggerFor: (kind: ReferenceKind) => MentionTrigger | null;
  /** The reference `text` (its trigger and number) names. */
  referenceOf: (text: string) => Reference | undefined;
  lens: RemoteLens;
}

/** `only` narrows the references to one kind, for "Start from an issue". */
export function useComposerMentions({
  repoPath,
  folder,
  only,
}: {
  repoPath: string;
  /** Where the agent works, whose files `@` lists. */
  folder: string;
  only: ReferenceKind | null;
}): ComposerMentions {
  const lens = useRepoLens(repoPath);
  const provider = useForgeStatus(repoPath).data?.provider;
  const forge = useMentionCandidates({ repoPath, lens, provider, only });
  const [wanted, setWanted] = useState(false);
  const tracked = useTrackedFiles(folder, wanted && !!folder);
  const forgeTriggers = forge.triggers.filter(isForgeTrigger);

  const query: MentionSource["query"] = (trigger, text) =>
    isForgeTrigger(trigger)
      ? forge.query(trigger, text)
      : {
          items: matchingFiles(tracked.data ?? [], text),
          loading: tracked.isLoading,
          isError: tracked.isError,
        };

  return {
    lens,
    source: {
      ...forge,
      triggers: ["@", ...forgeTriggers],
      onActive: () => {
        setWanted(true);
        forge.onActive();
      },
      query,
    },
    triggerFor: (kind) => {
      const trigger = kind === "pull" && provider === "gitlab" ? "!" : "#";
      return forgeTriggers.includes(trigger) ? trigger : null;
    },
    referenceOf: (text) => {
      const trigger = text[0] as MentionTrigger;
      const number = text.slice(1);
      if (!isForgeTrigger(trigger) || !/^[0-9]+$/.test(number)) return;
      const row = forge.refAt(trigger, Number(number));
      return (
        row && {
          kind: row.isPr ? "pull" : "issue",
          number: Number(number),
          ref: text,
        }
      );
    },
  };
}

/** The description, then what was said under it. */
export function bodyOf(details: {
  body: string;
  comments: { author: string; body: string }[];
}): string {
  return [
    details.body.trim(),
    ...details.comments.map(({ author, body }) => `${author}: ${body.trim()}`),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Reads the reference into the draft that was open at the call. One that is there already is
 *  read again, and stands there as it was until then. */
export async function addReference(
  queryClient: QueryClient,
  key: DraftKey,
  { repoPath, lens }: { repoPath: string; lens: RemoteLens },
  reference: Reference,
): Promise<void> {
  const { kind, number, ref } = reference;
  const { setDraft } = useAgentStore.getState();
  const isSame = (block: DraftContext) =>
    isSameReference(block, { type: kind, ref, lens });
  const id = `${kind}:${lens}:${ref}`;
  // Picked twice before the first read answered.
  stopWaiting(key, "references", id);
  startWaiting(key, "references", { id, label: ref, lens });
  try {
    const details =
      kind === "issue"
        ? await queryClient.fetchQuery({
            ...issueDetailsOptions(repoPath, number, lens),
            staleTime: 0,
          })
        : await queryClient.fetchQuery({
            ...prDetailsOptions(repoPath, number, lens),
            staleTime: 0,
          });
    if (!stopWaiting(key, "references", id)) return;
    const block: DraftContext = {
      type: kind,
      title: details.title,
      body: bodyOf(details),
      ref,
      lens,
    };
    setDraft(key, ({ context }) => {
      const at = context.findIndex(isSame);
      return {
        context: at < 0 ? [...context, block] : context.with(at, block),
      };
    });
  } catch (error) {
    if (!stopWaiting(key, "references", id)) return;
    const isThere = useAgentStore.getState().drafts[key]?.context.some(isSame);
    say(
      key,
      `${ref} couldn't be read${isThere ? " again, so it goes along as it was" : ", so only its number is in your message"}. ${presentError(error).summary}`,
    );
  }
}
