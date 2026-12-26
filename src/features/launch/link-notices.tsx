import type { ReactNode } from "react";
import { toast } from "sonner";
import { PathText } from "@/components/path-text";
import type { LinkedPath, LinkRefused } from "@/lib/git/api";
import { useUiStore } from "@/lib/stores/ui";
import type { LinkBlock } from "./link-question";

// Any web page can send a link, so no line here says where one came from, and each is a
// plain notice: nothing in it is the user's mistake. A path is that page's text, so it
// stands in the description alone: inside a sentence it could go on as the app's own words.

const NOTICE_MS = 10_000;
/** The id of the toast on screen, which the next notice takes over, so a page that sends
 *  several links leaves one notice. Null once that toast begins to close: sonner draws it
 *  for 200 ms more, and what came under its id would leave with it. The next one then
 *  stands beside it for as long. */
let live: string | null = null;
let toasts = 0;

interface NoticeAction {
  label: string;
  onClick: (event: { preventDefault: () => void }) => void;
}

/** Shows a notice, on the turn of the one it replaces when that is given: what took a turn
 *  since then still speaks after it. */
export type NextNotice = (turn?: number) => void;

/** One count for the notices and for what may end in one later, a link's landing or a file
 *  lookup: the newest of them all has the last word. */
let turns = 0;
/** The turn of the last notice shown. */
let shown = 0;

/** Takes the turn of a landing or a file lookup as it begins, which leaves the notice on
 *  screen alone. Returns whether nothing has taken one since: only then may it show one. */
export function takeTurn(): () => boolean {
  const mine = ++turns;
  return () => mine === turns;
}

/** sonner merges a repeated id into the toast on screen, so every option is always passed:
 *  left out, the path or the button of the notice before would stay under this text.
 *  Returns what ends this notice, by the one given, which gets its turn, or by taking it
 *  down, unless a later one replaced it. */
function showNotice(
  text: string,
  {
    description,
    action,
    brief = false,
    turn = ++turns,
  }: {
    description?: ReactNode;
    action?: NoticeAction;
    brief?: boolean;
    turn?: number;
  } = {},
): (next: NextNotice | null) => void {
  shown = turn;
  live ??= `link-notice-${++toasts}`;
  const id = live;
  // Can be told late, when a newer toast is the live one.
  const retire = () => {
    if (live === id) live = null;
  };
  toast.info(text, {
    id,
    duration: brief ? undefined : NOTICE_MS,
    description,
    action: action && {
      label: action.label,
      onClick: (event) => {
        action.onClick(event);
        // sonner then closes the toast, and calls neither function below.
        if (!event.defaultPrevented) retire();
      },
    },
    onAutoClose: retire,
    onDismiss: retire,
  });
  return (next) => {
    if (turn !== shown) return;
    if (next === null) {
      toast.dismiss(id);
      retire();
    } else next(turn);
  };
}

const REFUSED: Record<
  LinkRefused["reason"],
  { text: string; action?: NoticeAction }
> = {
  off: {
    text: '"Open with GitHub Desktop" links are turned off in GitDesktop.',
    action: {
      label: "Open Settings",
      onClick: () =>
        useUiStore.getState().openSettings("general", "github-links"),
    },
  },
  unsupported: {
    text: "GitDesktop can't open that link. It opens repositories on github.com and on GitHub servers you're signed in to.",
  },
};

/** Says why the backend turned a link away. */
export function showLinkRefused(reason: LinkRefused["reason"]): void {
  const { text, action } = REFUSED[reason];
  showNotice(text, { action });
}

/** Says that an open dialog kept a link from opening. */
export function showLinkDialogRefusal(): void {
  showNotice("Close the open dialog, then open the link again.", {
    brief: true,
  });
}

const BLOCKED: Record<LinkBlock, () => void> = {
  dialog: showLinkDialogRefusal,
  switching: () =>
    showNotice(
      "GitDesktop is switching branches. Open the link again when it's done.",
    ),
};

/** Says what kept a link from opening. */
export function showLinkBlock(block: LinkBlock): void {
  BLOCKED[block]();
}

// Positioned, since the toast's scrolling text isn't: it holds the path's hidden copy.
const linkedPath = (filepath: string) => (
  <PathText path={filepath} className="relative font-mono text-xs" />
);

const THERE: Record<Extract<LinkedPath, "file" | "folder">, string> = {
  file: "The link points to this file:",
  folder: "The link points to this folder:",
};

/** Points to the file or folder a link names. `reveal` shows it in its folder and never
 *  rejects; it answers the notice to put in this one's place, or null. */
export function showLinkFileThere(
  kind: keyof typeof THERE,
  filepath: string,
  reveal: () => Promise<NextNotice | null>,
): void {
  let isPressed = false;
  const end = showNotice(THERE[kind], {
    description: linkedPath(filepath),
    action: {
      label: "Show in folder",
      onClick: (event) => {
        // sonner removes a pressed notice by its id 200 ms later, which would take the
        // one that answers this press with it.
        event.preventDefault();
        if (isPressed) return;
        isPressed = true;
        void reveal().then(end);
      },
    },
  });
}

/** Says that the file a link names isn't in the checkout. `away` names that repository
 *  once the user has left it. */
export function showLinkFileMissing(
  filepath: string,
  detached: boolean,
  away: string,
  turn?: number,
): void {
  const place = detached ? "commit" : "branch";
  showNotice(`This file isn't in the ${place} you have checked out${away}:`, {
    description: linkedPath(filepath),
    turn,
  });
}

/** Says that GitDesktop won't show the path a link names. `away` as for a missing one. */
export function showLinkFileRefused(
  filepath: string,
  away: string,
  turn?: number,
): void {
  showNotice(`GitDesktop can't show this file${away}:`, {
    description: linkedPath(filepath),
    turn,
  });
}

/** Says that a fork clone of the link's repository was found, but its upstream view
 *  couldn't be used, where the number would name the fork's own pull request. */
export function showLinkUpstreamUnread(repository: string, pr: number): void {
  showNotice(
    `GitDesktop couldn't read ${repository} through your fork, so pull request #${pr} wasn't opened. Check that you're signed in to GitHub, then open the link again.`,
  );
}
