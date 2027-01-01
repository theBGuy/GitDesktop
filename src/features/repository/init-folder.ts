import { flushSync } from "react-dom";
import { toast } from "sonner";
import { create } from "zustand";
import { COPY_FAILED, writeClipboard } from "@/lib/clipboard";
import { presentError } from "@/lib/error-summary";
import {
  type FolderCheck,
  gitCheckFolder,
  gitInitFolder,
  type InitFolderOptions,
  validateRepo,
} from "@/lib/git/api";
import type { RepoInfo } from "@/lib/git/types";
import { anyOpenModal } from "@/lib/hotkeys/open-modal";
import { repoNameFromPath } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";
import { toastComposedError, toastError } from "@/lib/toast";

/** How long a check runs before a toast says so. */
const SLOW_CHECK_MS = 500;
const REFUSAL_TOAST_MS = 10_000;
/** Puts a refusal's button under its text. `max-h-33` keeps the toast within
 *  `TOAST_MAX_HEIGHT` (toast-clearance.ts): 34 px of padding and border, 132 of text, a
 *  4 px gap and sonner's 24 px button. */
const BUTTON_BELOW = {
  toast: "flex-wrap gap-y-1!",
  content: "max-h-33! grow basis-[calc(100%-2rem)]!",
};

/** The repository a folder turned out to be, or was made: `made` = by this offer. */
export interface FolderAnswer {
  info: RepoInfo;
  made: boolean;
}

/** An offer to make `path` a repository. */
export interface FolderOffer {
  /** Tells offers apart, for the form that must start anew with each. */
  id: number;
  path: string;
  name: string;
  /** Where `path` led when the user was asked. */
  folder: string;
  hasFiles: boolean;
  hasReadme: boolean;
  hasGitignore: boolean;
  /** Ends the request that asked; null = nothing to open. */
  answer: (answer: FolderAnswer | null) => void;
}

/** The offer on screen. `InitFolderDialog` draws it. */
export const useInitFolder = create<{ offer: FolderOffer | null }>()(() => ({
  offer: null,
}));

let offersMade = 0;
// Offers whose repository is being made. One closed by hand stays here until it answers.
const making = new Set<FolderOffer>();

const shownOffer = () => useInitFolder.getState().offer;
const show = (offer: FolderOffer | null) => useInitFolder.setState({ offer });

/** Closes the offer on screen. One still waiting answers null; one whose repository is
 *  being made answers when that ends. */
export function dismissOffer(): void {
  const offer = shownOffer();
  if (offer === null) return;
  show(null);
  if (!making.has(offer)) offer.answer(null);
}

// The dialog sits above the view switch, so a move leaves it over a screen it wasn't
// asked from.
useUiStore.subscribe((s, prev) => {
  if (s.repoPath !== prev.repoPath || s.view !== prev.view) dismissOffer();
});

/** A drive (`C:\`) or a share's root, whose last part is no folder name. */
const WHOLE_DRIVE = /^(?:[a-z]:|[\\/]{2}[^\\/]+[\\/]+[^\\/]+)[\\/]*$/i;

const folderName = (path: string) =>
  WHOLE_DRIVE.test(path) ? path : repoNameFromPath(path);

type CheckOf<K extends FolderCheck["kind"]> = Extract<FolderCheck, { kind: K }>;
type Refusal = Exclude<FolderCheck, { kind: "repository" }>;

/** What terminals still read between double quotes: `$`, a backtick, `\` and the history's
 *  `!` (bash, zsh), `%NAME%` (cmd), a curly quote as the closing one (PowerShell). A control
 *  character, such as a line break, can run the line. */
const READ_IN_QUOTES = /["$`!\\\u201c\u201d\u201e\p{Cc}]|%[^%]*%/u;
/** A path from a drive or a share, which git takes with `/` as well. */
const WINDOWS_PATH = /^(?:[a-z]:|[\\/]{2})/i;

/** The command that joins a worktree to its moved repository again, for the refusal's
 *  text and its button; null when it isn't the remedy or can't name the folder. */
function commandToCopy(check: Refusal): string | null {
  if (check.kind !== "broken" || check.worktreeOf === null || check.ownerThere)
    return null;
  const at = WINDOWS_PATH.test(check.at)
    ? check.at.replaceAll("\\", "/")
    : check.at;
  return READ_IN_QUOTES.test(at) ? null : `git worktree repair "${at}"`;
}

/** Why Git refuses the `.git` it found: in the folder itself, or in one above it. */
function describeBroken(check: CheckOf<"broken">): string {
  const { at, above, isFile, missingTarget, worktreeOf, ownerThere } = check;
  if (worktreeOf !== null && ownerThere)
    return above
      ? `The folder above it, ${at}, was a worktree of ${worktreeOf}, but that repository no longer lists it. Open that repository instead.`
      : `It was a worktree of ${worktreeOf}, but that repository no longer lists it. Open that repository instead.`;
  if (worktreeOf !== null) {
    const canCopy = commandToCopy(check) !== null;
    const fix = canCopy
      ? "copy the repair command and run it in its new folder"
      : "run git worktree repair in its new folder, with the worktree's path,";
    return above
      ? `The folder above it, ${canCopy ? folderName(at) : at}, is a worktree of a repository that is no longer at ${worktreeOf}. If that repository moved, ${fix} before you open its branch menu or Worktrees…, which can make Git forget that worktree.`
      : `It's a worktree of a repository that is no longer at ${worktreeOf}. If that repository moved, ${fix} before you open its branch menu or Worktrees…, which can make Git forget this worktree.`;
  }
  if (missingTarget !== null)
    return above
      ? `The .git file of the folder above it, ${at}, points to ${missingTarget}, which isn't there.`
      : `Its .git file points to ${missingTarget}, which isn't there.`;
  if (isFile)
    return above
      ? `The folder above it, ${at}, has a .git file that Git can't use.`
      : "Its .git file is there, but Git can't use it.";
  return above
    ? `The folder above it, ${at}, has a .git folder that Git can't read. That repository may be damaged.`
    : "Its .git folder is there, but Git can't read it. The repository may be damaged.";
}

/** `names` holds the first few of `total`. */
function listNames(names: string[], total: number): string {
  const more = total - names.length;
  const parts = more > 0 ? [...names, `${more} more`] : names;
  if (parts.length < 2) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

function describeRepositories({
  names,
  total,
  openable,
}: CheckOf<"holdsRepositories">): string {
  const listed = listNames(names, total);
  const holds =
    total === 1
      ? `It holds another repository: ${listed}.`
      : `It holds other repositories: ${listed}.`;
  const them = total === 1 ? "it" : "them";
  const instead = total === 1 ? "that one" : "one of those";
  return openable
    ? `${holds} Open ${instead} instead, or leave ${them} out with a .gitignore file.`
    : `${holds} Choose a different folder, or leave ${them} out with a .gitignore file.`;
}

/** What each refused folder is told; `ready` is one whose request no longer stands. */
const REFUSALS: {
  [K in Refusal["kind"]]: (check: CheckOf<K>) => string | undefined;
} = {
  ready: () => undefined,
  missing: () =>
    "The folder may have been moved or deleted, or its drive isn't connected.",
  notAFolder: () => undefined,
  home: ({ above }) =>
    above
      ? "Your home folder is inside it. Choose a smaller folder to make a repository."
      : "It's your home folder. Choose a folder inside it to make a repository.",
  drive: () =>
    "It's a whole drive. Choose a folder on it to make a repository.",
  damagedBare: () =>
    "It looks like a bare Git repository that Git can't read. It may be damaged.",
  broken: describeBroken,
  holdsRepositories: describeRepositories,
};

const notARepository = (path: string) =>
  `${folderName(path)} isn't a Git repository`;

function refusalTitle(path: string, kind: Refusal["kind"]): string {
  switch (kind) {
    case "missing":
      return `There's nothing at ${path}`;
    case "notAFolder":
      return `${folderName(path)} is a file, not a folder`;
    default:
      return notARepository(path);
  }
}

/** The refusal's text doesn't hold the command, so a copy that fails shows it. */
async function copyCommand(command: string): Promise<void> {
  try {
    await writeClipboard(command);
  } catch {
    toast.error(COPY_FAILED, {
      description: command,
      duration: REFUSAL_TOAST_MS,
      // Two spaces in the path stay two.
      classNames: { description: "whitespace-pre-wrap" },
    });
    return;
  }
  toast.success("Command copied. Run it in the repository's new folder.");
}

function sayRefused(path: string, check: Refusal): void {
  // The lookup pairs a kind with its own check, which TypeScript can't follow here.
  const describe = REFUSALS[check.kind] as (c: Refusal) => string | undefined;
  const command = commandToCopy(check);
  toast.error(refusalTitle(path, check.kind), {
    description: describe(check),
    duration: REFUSAL_TOAST_MS,
    ...(command !== null && {
      action: {
        label: "Copy command",
        onClick: () => void copyCommand(command),
      },
      classNames: BUTTON_BELOW,
    }),
  });
}

async function checkFolder(path: string): Promise<FolderCheck> {
  let checking: string | number | undefined;
  const slow = setTimeout(() => {
    checking = toast.loading(`Checking ${folderName(path)}…`);
  }, SLOW_CHECK_MS);
  try {
    return await gitCheckFolder(path);
  } finally {
    clearTimeout(slow);
    if (checking !== undefined) toast.dismiss(checking);
  }
}

/** A folder that turned out to be a repository, validated for the open to go on. */
async function alreadyRepository(
  root: string,
  name: string,
): Promise<FolderAnswer | null> {
  try {
    return { info: await validateRepo(root), made: false };
  } catch (e) {
    toastComposedError({
      title: `Couldn't open ${name}`,
      errors: [e],
      description: presentError(e).summary,
    });
    return null;
  }
}

/**
 * Whether a request may show its offer; says why when it may not. An offer still waiting
 * leaves the page while this asks, since a launch request's `isCurrent` counts any open
 * dialog as a refusal, and comes back when the answer is no: it can belong to a newer
 * request than this one, whose folder took longer to check.
 */
function mayOffer(
  path: string,
  check: CheckOf<"ready">,
  isCurrent: () => boolean,
): boolean {
  const waiting = shownOffer();
  const running = waiting !== null && making.has(waiting);
  if (waiting !== null && !running) flushSync(() => show(null));
  const refuse = (say: () => void) => {
    if (waiting !== null) show(waiting);
    say();
    return false;
  };
  if (running || anyOpenModal())
    return refuse(() =>
      toast.error(notARepository(path), {
        description:
          "Close the open dialog, then open the folder again to make it a repository.",
        duration: REFUSAL_TOAST_MS,
      }),
    );
  // Never silent: a launch request that gets its turn back counts on this first try
  // having named the folder.
  if (!isCurrent()) return refuse(() => sayRefused(path, check));
  waiting?.answer(null);
  return true;
}

/**
 * What to do with a folder Git calls no repository: offers to make it one, or says why
 * it can't. Resolves the repository to open, or null when there is none; never rejects.
 * `isCurrent` is the request's claim, asked once at most and only while no offer is on
 * screen. `lastWait`, which must not reject, runs right before the offer: one shown ahead
 * of it would refuse a newer request still on its way.
 */
export async function offerToInit(
  path: string,
  isCurrent: () => boolean,
  lastWait?: () => Promise<void>,
): Promise<FolderAnswer | null> {
  let check: FolderCheck;
  try {
    check = await checkFolder(path);
  } catch (e) {
    toastComposedError({
      title: `Couldn't check ${folderName(path)}`,
      errors: [e],
      description: presentError(e).summary,
    });
    return null;
  }
  if (check.kind === "repository")
    return alreadyRepository(check.root, folderName(path));
  if (check.kind !== "ready") {
    sayRefused(path, check);
    return null;
  }
  const { kind: _ready, ...folder } = check;
  if (lastWait !== undefined) await lastWait();
  // Nothing may be awaited between this and `show`, or its answer is out of date.
  if (!mayOffer(path, check, isCurrent)) return null;
  return new Promise((answer) => {
    offersMade += 1;
    show({ id: offersMade, path, ...folder, answer });
  });
}

/** Ends `offer` with `answer`, its dialog closed first: the request goes on to ask
 *  whether a dialog is open. */
function finish(offer: FolderOffer, answer: FolderAnswer | null): void {
  if (shownOffer() === offer) show(null);
  offer.answer(answer);
}

/** The repository exists from here on, so nothing leaves the dialog open over it. */
async function finishMade(
  offer: FolderOffer,
  root: string,
  unwritten: string | null,
): Promise<void> {
  let info: RepoInfo | null = null;
  let failure: unknown;
  try {
    info = await validateRepo(root);
  } catch (e) {
    failure = e;
  }
  finish(offer, info && { info, made: true });
  if (info === null)
    toastComposedError({
      title: `Created ${offer.name}, but it couldn't be opened`,
      errors: [failure],
      description: presentError(failure).summary,
    });
  if (unwritten !== null)
    toast.warning(`Created ${offer.name}, but a file couldn't be written`, {
      description: unwritten,
    });
}

/** The path is a link that was pointed elsewhere since the offer, to `folder`. */
function sayMoved(offer: FolderOffer, folder: string): void {
  toast.error(`${offer.name} leads to another folder now`, {
    description: `Nothing was made. It now leads to ${folder}. If that's the folder you want, open it again.`,
    duration: REFUSAL_TOAST_MS,
  });
}

/** Makes `offer`'s folder a repository and answers its request, whether or not the dialog
 *  is still open by then. A failure leaves an open dialog up for another try. Does nothing
 *  for an offer that was answered or is being made already. */
export async function makeRepository(
  offer: FolderOffer,
  choices: Omit<InitFolderOptions, "path" | "folder">,
): Promise<void> {
  if (shownOffer() !== offer || making.has(offer)) return;
  making.add(offer);
  try {
    const { path, folder } = offer;
    const outcome = await gitInitFolder({ path, folder, ...choices });
    if (outcome.kind === "created") {
      await finishMade(offer, outcome.root, outcome.unwritten);
      return;
    }
    const { check } = outcome;
    if (check.kind === "repository") {
      finish(offer, await alreadyRepository(check.root, offer.name));
      return;
    }
    finish(offer, null);
    if (check.kind === "ready") sayMoved(offer, check.folder);
    else sayRefused(path, check);
  } catch (e) {
    if (shownOffer() !== offer) offer.answer(null);
    toastError(e);
  } finally {
    making.delete(offer);
  }
}
