import {
  type MouseEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { hljsUpgradeStore } from "@/components/markdown/markdown-hljs";
import { LinkPreviewContext } from "@/components/markdown/markdown-link-card";
import { focusIsLost } from "@/lib/focus-lost";
import { gatePictures, type Picture, PLACEHOLDER } from "../pictures";

const NONE: ReadonlySet<string> = new Set();
const BUTTON =
  "my-0.5 inline-flex max-w-full cursor-pointer items-center border bg-background px-2 py-0.5 text-left text-[11px] leading-4 wrap-anywhere text-foreground outline-none hover:bg-muted focus-visible:ring-1 focus-visible:ring-ring";
/** Enough of an address to judge it by. */
const TITLE_CHARS = 300;

function buttonFor({ url, host, alt }: Picture): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = BUTTON;
  button.dataset.picture = url;
  button.title = url.slice(0, TITLE_CHARS);
  button.textContent = `Show picture from ${host}${alt ? `: ${alt}` : ""}`;
  return button;
}

/** Hands `children` the text with a button in place of each picture from the network,
 *  which loads once it is pressed. Its links show their address only: a hover must not ask
 *  for it either. */
export function PictureGate({
  text,
  children,
}: {
  text: string;
  children: (text: string) => ReactNode;
}) {
  const [shown, setShown] = useState(NONE);
  const rootRef = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);
  const gated = gatePictures(text, shown);
  // Its upgrade writes the whole body again, buttons included.
  const highlighting = useSyncExternalStore(
    hljsUpgradeStore.subscribe,
    hljsUpgradeStore.getSnapshot,
    hljsUpgradeStore.getServerSnapshot,
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the body was written again
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    for (const mark of root.querySelectorAll(`span[title^="${PLACEHOLDER}"]`)) {
      const at = Number(mark.getAttribute("title")?.slice(PLACEHOLDER.length));
      const picture = gated.pictures[at];
      if (!picture) continue;
      // A button can't work inside a link, so it goes behind it.
      const link = mark.closest("a");
      if (!link) {
        mark.replaceWith(buttonFor(picture));
        continue;
      }
      mark.remove();
      link.after(" ", buttonFor(picture));
      if (!link.textContent?.trim()) link.textContent = picture.alt || "Link";
    }
    if (!pressed.current) return;
    pressed.current = false;
    // The button left with its press.
    if (focusIsLost()) root.focus({ preventScroll: true });
  }, [gated.text, highlighting]);

  const onClick = (e: MouseEvent) => {
    if (!(e.target instanceof Element)) return;
    const button = e.target.closest<HTMLElement>("button[data-picture]");
    const url = button?.dataset.picture;
    if (url === undefined) return;
    pressed.current = true;
    setShown((now) => new Set(now).add(url));
  };

  return (
    // The buttons are written into the body, so their presses are heard here.
    <div ref={rootRef} tabIndex={-1} onClick={onClick} className="outline-none">
      <LinkPreviewContext value={false}>
        {children(gated.text)}
      </LinkPreviewContext>
    </div>
  );
}
