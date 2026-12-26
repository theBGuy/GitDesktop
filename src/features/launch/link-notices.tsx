import type { ReactNode } from "react";
import { toast } from "sonner";
import type { LinkRefused } from "@/lib/git/api";
import { useUiStore } from "@/lib/stores/ui";
import type { LinkBlock } from "./link-question";

// Any web page can send a link, so no line here says where one came from, and each is a
// plain notice: nothing in it is the user's mistake. A path is that page's text, so it
// stands in the description alone: inside a sentence it could go on as the app's own words.

/** One id for all of them: a page that sends several links leaves one notice. */
const NOTICE_ID = "link-notice";
const NOTICE_MS = 10_000;

interface NoticeAction {
  label: string;
  onClick: (event: { preventDefault: () => void }) => void;
}

let shown = 0;

/** sonner merges a repeated id into the toast on screen, so every option is always passed:
 *  left out, the path or the button of the notice before would stay under this text.
 *  Returns what takes this notice down, unless a later one replaced it. */
function showNotice(
  text: string,
  {
    description,
    action,
    brief = false,
  }: { description?: ReactNode; action?: NoticeAction; brief?: boolean } = {},
): () => void {
  const mine = ++shown;
  toast.info(text, {
    id: NOTICE_ID,
    duration: brief ? undefined : NOTICE_MS,
    description,
    action,
  });
  return () => {
    if (mine === shown) toast.dismiss(NOTICE_ID);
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

const PATH_LIMIT = 160;
const PATH_HEAD = 60;
const PATH_TAIL = 90;

/** `filepath` short enough to show whole: a toast scrolls its text, with nothing to show
 *  that there is more. */
function shownPath(filepath: string): ReactNode {
  // Code points: a cut by UTF-16 length could halve a character.
  const chars = Array.from(filepath);
  const text =
    chars.length > PATH_LIMIT
      ? `${chars.slice(0, PATH_HEAD).join("")}…${chars.slice(-PATH_TAIL).join("")}`
      : filepath;
  return <span className="block font-mono text-xs">{text}</span>;
}

/** Points to the file a link names. `reveal` shows it in its folder and never rejects; it
 *  may answer with another notice. */
export function showLinkFileThere(
  filepath: string,
  reveal: () => Promise<void>,
): void {
  let isPressed = false;
  const close = showNotice("The link points to this file:", {
    description: shownPath(filepath),
    action: {
      label: "Show in folder",
      onClick: (event) => {
        // sonner removes a pressed notice by its id 200 ms later, which would take the
        // one that answers this press with it.
        event.preventDefault();
        if (isPressed) return;
        isPressed = true;
        void reveal().then(close);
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
): void {
  const place = detached ? "commit" : "branch";
  showNotice(`This file isn't in the ${place} you have checked out${away}:`, {
    description: shownPath(filepath),
  });
}

/** Says that a fork clone of the link's repository was found, but its upstream view
 *  couldn't be used, where the number would name the fork's own pull request. */
export function showLinkUpstreamUnread(repository: string, pr: number): void {
  showNotice(
    `GitDesktop couldn't read ${repository} through your fork, so pull request #${pr} wasn't opened. Open the link again to retry.`,
  );
}
