import { useQueryClient } from "@tanstack/react-query";
import DOMPurify from "dompurify";
// Static `lib/common` (~37 languages) so the common fences highlight instantly
// with no flicker. Rarer tags trigger a one-time lazy load of the full ~192-lang
// build (see markdown-hljs.ts), which registers into this same core singleton.
import hljs from "highlight.js/lib/common";
import { Marked, Renderer, type Tokens } from "marked";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import {
  fileNameFromSrc,
  ImageLightbox,
  type LightboxImage,
} from "@/components/image-lightbox";
import {
  DIFF_MAX_LINE_CHARS,
  hasLineLongerThan,
} from "@/features/diff/cap-diff";
import { diffLang } from "@/features/diff/diff-lang";
import {
  MARKDOWN_BODY_CODE_MAX_CHARS,
  MARKDOWN_CODE_MAX_CHARS,
} from "@/features/diff/highlight-budget";
import { referencesName } from "@/lib/attachments/references";
import {
  type StagedImageSource,
  stagedImageUrl,
  stagedSourceState,
  subscribeAttachments,
} from "@/lib/attachments/store";
import { focusIsLost } from "@/lib/focus-lost";
import { type FileBytes, forgeRepoUrl } from "@/lib/git/api";
import { fileAtRevOptions, issueDetailsOptions } from "@/lib/git/queries";
import type { ForgeProvider, ForgeStatus } from "@/lib/git/types";
import type {
  HostedImage,
  HostedImageUnavailable,
} from "@/lib/hosted-images/api";
import {
  holdHostedRead,
  hostedImageOptions,
  reconnectStore,
} from "@/lib/hosted-images/queries";
import { hasChordModifier } from "@/lib/hotkeys/binding";
import { createCardLatch } from "@/lib/hover-card-latch";
import {
  CARD_CLOSE_DELAY,
  CARD_OPEN_DELAY,
  cancelFrame,
  cancelTimer,
} from "@/lib/hover-card-timing";
import { openExternalUrl } from "@/lib/open-external-url";
import {
  cachedLensInputsComplete,
  cachedRepoLens,
} from "@/lib/repo-lens/queries";
import { useUiStore } from "@/lib/stores/ui";
import { isAppError } from "@/lib/tauri/invoke";
import { toastError } from "@/lib/toast";
import { useRetained } from "@/lib/use-retained";
import { cn } from "@/lib/utils";
import {
  CODE_BLOCK_ATTR,
  markCodeBlock,
  useCodeCopy,
} from "./markdown-code-copy";
import { hljsUpgradeStore, upgradeToFullHljs } from "./markdown-hljs";
import {
  ANY_SCHEME,
  AUTHORITY_PREFIX,
  captionName,
  captionReason,
  createBudgetStore,
  decodedByteLength,
  hostedWebUrl,
  IMAGE_CAPTION_REASON,
  IMAGE_ICON_PATH,
  IMAGE_ICON_VIEWBOX,
  type ImageBudget,
  type ImageCaptionReason,
  type ImageFailure,
  type ImageOwnSrc,
  imageFate,
  isRepoRelativeImageUrl,
  keepsShownImage,
  LEADING_SEPARATOR,
  type MarkdownHostedImages,
  normalizeHref,
  OPEN_ON_GITHUB,
  ownsImageUrl,
  parseSrcset,
  REPO_IMAGE_ATTRS,
  REPO_IMAGE_MAX_IN_FLIGHT,
  RUN_ATTR,
  relativeUrlAttrs,
  renderableImageMime,
  resolveRepoImagePath,
  runCapped,
  SHOWN_SRC_ATTR,
  type SrcsetCandidate,
  serializeSrcset,
  unitNeedsWalk,
} from "./markdown-images";
import {
  isMermaidDiagram,
  MERMAID_CODE_CLASS,
  MERMAID_SOURCE_ATTR,
  useMermaidBlocks,
} from "./markdown-mermaid-blocks";
import {
  cachedRefKind,
  isPullRefUrl,
  type MarkdownForgeTarget,
  type MarkdownLinkTarget,
  MarkdownRefCard,
  type MarkdownRefTarget,
} from "./markdown-ref-card";
import {
  forgeRefExtension,
  isEmittableRefKind,
  isValidRefNum,
  isValidRefUser,
  type MarkdownRefs,
  setActiveMarkdownRefs,
} from "./markdown-refs";
import "./markdown-code-copy.css";
import "./markdown-highlight.css";
import "./markdown-mermaid.css";

export type { MarkdownHostedImages } from "./markdown-images";

/**
 * Resolve a fenced code block's info string to a highlight.js language id, or
 * null to render it as plain text. highlight.js resolves its own aliases
 * (`js`, `ts`, `py`, `sh`, `yml`…); if that misses, we treat the tag as a file
 * extension and reuse the diff's extension→language map (so `rs` → rust etc.).
 *
 * A miss can mean the language lives only in the full highlight.js build (not the
 * static `lib/common` set), so we kick off the one-time lazy upgrade; once it
 * lands, subscribed Markdown components re-parse and the fence highlights.
 */
function resolveCodeLang(info: string | undefined): string | null {
  if (!info) return null;
  const tag = info.trim().toLowerCase().split(/\s+/)[0];
  if (!tag) return null;
  if (hljs.getLanguage(tag)) return tag;
  const mapped = diffLang(`f.${tag}`);
  if (mapped && hljs.getLanguage(mapped)) return mapped;
  // Unknown to the currently-loaded set: the full build may know it — load it
  // once. If it's unknown even to the full build, the fence stays plain (the
  // renderer's guard never highlights an unresolved tag, so it can't throw).
  upgradeToFullHljs();
  return null;
}

/**
 * A marked instance whose code renderer syntax-highlights fenced blocks with
 * highlight.js: the ~37 common languages highlight instantly from the static
 * `lib/common` import, and the first fence naming a rarer language lazy-loads the
 * full ~192-language build (keeping its ~2MB off the startup bundle) and
 * re-highlights once it arrives. Tokens are emitted as `hljs-*`-classed spans,
 * colored by the GitHub palette in `markdown-highlight.css` (scoped to
 * `.markdown-body`). Untagged or still-unknown languages, and code past the
 * limits below, get marked's default escaped block.
 */
const md = new Marked({ gfm: true });
/** marked's own block writer, so a mermaid placeholder's text is escaped
 *  byte for byte as any other fence's. */
const defaultRenderer = new Renderer();

/** Marks a tag this module's renderer wrote: always its first attribute, with
 *  a key minted per parse. The sanitizer drops it, as no listed `data-*`. */
const OWN_ATTR = "data-own";
let ownKey = "";

/** The characters of code this parse may still color. Refilled where `ownKey`
 *  is minted, so no body starts on what another one spent; zero until then. */
let codeBudget = 0;

/** Sixteen hex digits a body can't have been written to hold. */
function mintOwnKey(): string {
  return Array.from(crypto.getRandomValues(new Uint32Array(2)), (n) =>
    n.toString(16).padStart(8, "0"),
  ).join("");
}

/** `html` with every opening tag marked as ours. Only for renderer output whose
 *  text and values are escaped, so that each `<name` in it is a tag. */
const own = (html: string) =>
  html.replace(/<([a-z]+)/g, `<$1 ${OWN_ATTR}="${ownKey}"`);

/**
 * A fence tagged `mermaid` (any casing) becomes a diagram candidate: marked's
 * default block with the class lowercased and the placeholder marker on its
 * `pre`, which markdown-mermaid-blocks.ts draws. It never reaches
 * resolveCodeLang, since `mermaid` is no highlight.js language and its miss
 * would load the full build for nothing.
 */
function mermaidPlaceholder(token: Tokens.Code): string | false {
  if (token.lang?.trim().split(/\s+/)[0]?.toLowerCase() !== "mermaid")
    return false;
  const block = defaultRenderer.code({ ...token, lang: "mermaid" });
  const head = `<pre><code class="${MERMAID_CODE_CLASS}">`;
  if (!block.startsWith(head)) return false;
  return `<pre ${MERMAID_SOURCE_ATTR}>${block.slice("<pre>".length)}`;
}

md.use({
  renderer: {
    code(token) {
      const { text, lang, raw } = token;
      const block = (html: string) => own(markCodeBlock(html, raw));
      const placeholder = mermaidPlaceholder(token);
      if (placeholder !== false) return block(placeholder);
      // highlight.js's time can grow with the square of what it is handed. Ahead
      // of the language lookup, so a block that stays plain loads no grammars.
      if (
        text.length > MARKDOWN_CODE_MAX_CHARS ||
        text.length > codeBudget ||
        hasLineLongerThan(text, DIFF_MAX_LINE_CHARS)
      )
        return block(defaultRenderer.code(token));
      const language = resolveCodeLang(lang);
      if (!language) return block(defaultRenderer.code(token));
      // The plain-text grammar (`text`, `txt`) draws no colors, so it is free.
      if (hljs.getLanguage(language) !== hljs.getLanguage("plaintext"))
        codeBudget -= text.length;
      const { value } = hljs.highlight(text, {
        language,
        ignoreIllegals: true,
      });
      return block(
        `<pre><code class="hljs language-${language}">${value}</code></pre>`,
      );
    },
    checkbox: (token) => own(defaultRenderer.checkbox(token)),
  },
});
/** The bodies' own sanitizer, so a body's sanitize runs only the hooks this
 *  module installs: a hook another user of the shared DOMPurify instance adds,
 *  mermaid included, never reaches it. */
const purify = DOMPurify(window);

/** What every `id` and `name` of a body gets in front, as on GitHub. DOMPurify's
 *  SANITIZE_NAMED_PROPS leaves one that already carries it alone, which would
 *  give `usage` and `user-content-usage` in one body the same id, so the hook
 *  below prefixes those. */
const BODY_ID_PREFIX = "user-content-";

/**
 * Takes from a body's own raw HTML what only this renderer may write: classes
 * and `data-*` (they would carry the app's styles and answer its lookups) and
 * inputs. A mark counts only as the first attribute: a tag the body left open
 * swallows our next one, mark included, but `<` and its name come first.
 */
purify.addHook("beforeSanitizeAttributes", (node) => {
  // A form never survives, and a field named like a DOM method would shadow
  // that method on it.
  if (!(node instanceof Element) || node instanceof HTMLFormElement) return;
  const names = node.getAttributeNames();
  if (names[0] === OWN_ATTR && node.getAttribute(OWN_ATTR) === ownKey) return;
  if (node.nodeName === "INPUT") {
    node.remove();
    return;
  }
  for (const name of names) {
    if (name === "class" || name.startsWith("data-"))
      node.removeAttribute(name);
    if (name !== "id" && name !== "name") continue;
    // DOMPurify looks at the trimmed value.
    const value = (node.getAttribute(name) ?? "").trim();
    if (value.startsWith(BODY_ID_PREFIX))
      node.setAttribute(name, BODY_ID_PREFIX + value);
  }
});

/**
 * What a body may carry, on every surface. Anyone can write one, so it may not
 * act on the app around it; BODY_CLIP holds what it draws.
 * - HTML only: SVG and MathML bring their own ways to paint and to fetch.
 * - No form or image map: each navigates the webview with no anchor for the
 *   click dispatch to claim, and there is no CSP to fall back on.
 * - No other form control, and no bare `id`: a `label` presses any control in
 *   the app by id, and the app's own lookups by id would find the body's.
 * - No `tabindex`, `role` or `aria-*` but two: they reorder the app's Tab stops
 *   and move its controls into the body's part of the accessibility tree.
 */
const SANITIZE_CONFIG = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: [
    "area",
    "button",
    "datalist",
    "dialog",
    "fieldset",
    "form",
    "label",
    "legend",
    "map",
    "optgroup",
    "option",
    "output",
    "select",
    "style",
    "textarea",
  ],
  FORBID_ATTR: ["autoplay", "role", "style", "tabindex"],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  SANITIZE_NAMED_PROPS: true,
  ADD_ATTR: [
    "aria-hidden",
    "aria-label",
    // Ours; the hook above has already taken them off every other element.
    "data-ref",
    "data-ref-num",
    "data-ref-user",
    CODE_BLOCK_ATTR,
    MERMAID_SOURCE_ATTR,
  ],
};

/** Keeps a body's drawing, and the presses it takes, off the app around it: plain
 *  HTML paints outside its box (`sub` and `font` offsets add up). `clip-path`
 *  moves no layout, so no pane gains a scrollbar or loses its spacing. The room is
 *  for focus rings, and at the sides for list numbers. The cleared end stretches
 *  the box around a float (`<img align="right">`), which the clip would cut. */
const BODY_CLIP =
  "[clip-path:inset(-4px_-1.5rem)] after:block after:clear-both";

// Forge references (`#N` / `!N` / `@user`) are GitHub-style post-processing, not
// GFM, so they only linkify through this extension — and only while a body's
// active context names a provider (see markdown-refs.ts).
md.use({
  extensions: [
    {
      ...forgeRefExtension,
      renderer(token) {
        const html = forgeRefExtension.renderer.call(this, token);
        return typeof html === "string" ? own(html) : html;
      },
    },
  ],
});

/** The card's own subtree, for telling "the pointer left the anchor" apart from
 *  "the pointer moved into the card" — which the DOM reports identically, the
 *  popup being portaled out of the body. Both slots: `hover-card.tsx` stamps the
 *  popup, and the portal wrapper covers the positioner between them. */
const CARD_POPUP_SELECTOR =
  '[data-slot="hover-card-content"],[data-slot="hover-card-portal"]';

/** Any popup Base UI gives a dialog role (Dialog, AlertDialog, Popover, raw
 *  ones included), whose focus management can focus a body's anchor by script.
 *  Found from the body root: the host is always an ancestor of the body. */
const FOCUS_HOST_SELECTOR = '[role="dialog"],[role="alertdialog"]';

/** Base UI's focus-guard spans: a focus arriving from one follows the user's
 *  move onto the guard (a Tab wrap, or a Tab or VoiceOver's cursor into a
 *  non-modal popover), never the popup's opening focus. */
const FOCUS_GUARD_ATTR = "data-base-ui-focus-guard";

/** A popover trigger's focus guard moves focus on from its own focus: Base UI
 *  1.10.0 flushSyncs the close, unmounting the guard, then focuses the next
 *  tabbable synchronously (utils/popups/useTriggerFocusGuards.mjs:21-29), so it
 *  lands with no relatedTarget. A focus nested in that dispatch (a Tab or a
 *  VoiceOver cursor on it) counts; the record is dropped a task later. */
let guardFocus: FocusEvent | null = null;

function onGuardFocusin(e: FocusEvent) {
  const { target } = e;
  if (!(target instanceof Element) || !target.hasAttribute(FOCUS_GUARD_ATTR))
    return;
  guardFocus = e;
  setTimeout(() => {
    if (guardFocus === e) guardFocus = null;
  }, 0);
}

if (typeof document !== "undefined") {
  document.addEventListener("focusin", onGuardFocusin, true);
}

// A dev re-execution of this module would otherwise stack a second listener.
import.meta.hot?.dispose(() => {
  document.removeEventListener("focusin", onGuardFocusin, true);
  guardFocus = null;
});

/** Whether a focus is landing inside a focus guard's own focus dispatch. */
function inGuardTransfer() {
  return guardFocus !== null && guardFocus.eventPhase !== Event.NONE;
}

/** The schemes a rendered link opens directly in the system browser.
 *  Case-insensitive because schemes are: marked emits `HTTPS://…` verbatim and
 *  DOMPurify's own allowlist keeps it, so a case-sensitive test would drop the
 *  href through to the any-scheme rule below and leave a perfectly good link
 *  inert, with no card on the deceptive-looking URLs this most needs to expose. */
const EXTERNAL_HREF = /^(https?:|mailto:)/i;

/** Where each forge serves a file from the repo's default branch, appended to
 *  the repo's own web URL. A body's href resolves against this base, so `./`,
 *  `../`, and percent-escapes are the URL parser's job rather than ours. */
const BLOB_PATH: Record<ForgeProvider, string> = {
  github: "blob/HEAD/",
  gitlab: "-/blob/HEAD/",
  bitbucket: "src/HEAD/",
};

/** The repo URL's own trailing slash, dropped before the blob path is appended:
 *  a doubled slash mid-path is a segment the forge doesn't serve. */
const TRAILING_SLASH = /\/+$/;

/** A body's handle on its own card — every field stable for the body's life, so
 *  the object doubles as that body's identity in the latch below. */
interface CardOwner {
  timer: React.RefObject<ReturnType<typeof setTimeout> | null>;
  frame: React.RefObject<number | null>;
  pointerAnchor: React.RefObject<HTMLAnchorElement | null>;
  setTarget: (target: MarkdownRefTarget | null) => void;
}

/** Everything that can open or hold one body's card, torn down together. The
 *  pointer claim goes with it: a card closed from outside its own routes fires
 *  no `pointerout`, and a claim left set would block that body's next keyboard
 *  card from closing on blur. */
function resetCard(owner: CardOwner) {
  cancelTimer(owner.timer);
  cancelFrame(owner.frame);
  owner.pointerAnchor.current = null;
  owner.setTarget(null);
  releaseCard(owner);
}

/** This family is every rendered Markdown body, so the two cards it keeps apart
 *  are typically a conversation's description and one of its comments. */
const { claim: claimCard, release: releaseCard } =
  createCardLatch<CardOwner>(resetCard);

/** THE rulebook for what a non-reference anchor opens: the click dispatch and
 *  the preview card read this one verdict, so the set that opens and the set
 *  that previews are the same set by construction. Null means "opens nothing" —
 *  the dispatch still claims the click, and no card is offered. Judged on the
 *  normalized RAW attribute rather than the resolved `anchor.href`, so the card
 *  names exactly what the click will act on. */
function linkTarget(
  anchor: HTMLAnchorElement,
  hasRefs: boolean,
): MarkdownLinkTarget | null {
  const raw = anchor.getAttribute("href");
  // No href attribute is the ONE not-a-link case — every other shape gets a
  // card explaining why it won't open, even though the click stays inert.
  if (raw === null) return null;
  const href = normalizeHref(raw);
  if (href === "") return { kind: "inert", variant: "empty", href };
  if (EXTERNAL_HREF.test(href)) return { kind: "external", href };
  // marked's own headings carry no ids, so a fragment usually addresses nothing.
  // The dispatch still checks the body for a raw-HTML id before giving up.
  if (href.startsWith("#")) return { kind: "inert", variant: "fragment", href };
  if (ANY_SCHEME.test(href)) return { kind: "inert", variant: "scheme", href };
  if (AUTHORITY_PREFIX.test(href))
    return { kind: "inert", variant: "external", href };
  if (!hasRefs) return { kind: "inert", variant: "repoNoForge", href };
  // The string the click will actually resolve, computed HERE so the card and
  // the resolver judge the same one: a root-relative href addresses the
  // REPOSITORY root, so one leading separator comes off, and the result is
  // re-normalized because the strip can expose whitespace the URL parser drops.
  // Anything still reading as an authority, a scheme, or a site-root escape is
  // refused now rather than promised and then dropped by the origin gate.
  const path = normalizeHref(href.replace(LEADING_SEPARATOR, ""));
  if (
    AUTHORITY_PREFIX.test(path) ||
    ANY_SCHEME.test(path) ||
    LEADING_SEPARATOR.test(path)
  )
    return { kind: "inert", variant: "notRepoPath", href };
  return { kind: "repoFile", href, path };
}

/** Natural-size floor, both axes, for an image the viewer will open: it clears
 *  shields-style badges (~120×20) and emoji (~20×20) while any screenshot passes.
 *  One knob — widen or narrow it here. */
const LIGHTBOX_MIN_PX = 48;

/** Whether an embedded image is worth opening fullscreen. A linked image belongs
 *  to its link whatever the href — badges are near-universally wrapped in one —
 *  one in a `<summary>` belongs to the disclosure, whose toggle the viewer's own
 *  `preventDefault` would swallow, one inside a collapsed `<details>` isn't on
 *  screen to be opened or navigated past, and an image that hasn't loaded (or
 *  failed) reports 0 for both axes, which the floor rejects on its own. A
 *  diagram the body drew skips the floor, never the load: however small, it
 *  is the fence's content, not a badge, and the guide promises it opens. */
function isLightboxImage(img: HTMLImageElement): boolean {
  if (
    img.closest("a") ||
    img.closest("summary") ||
    img.closest("details:not([open])")
  )
    return false;
  if (isMermaidDiagram(img))
    return img.naturalWidth > 0 && img.naturalHeight > 0;
  return (
    img.naturalWidth >= LIGHTBOX_MIN_PX && img.naturalHeight >= LIGHTBOX_MIN_PX
  );
}

/** Every qualifying image in a body, in document order — the set the viewer's
 *  prev/next walks, whichever one was clicked. */
function lightboxImagesIn(root: Element): HTMLImageElement[] {
  return Array.from(root.querySelectorAll("img")).filter(isLightboxImage);
}

/** Make a loaded, qualifying image reachable without a pointer. Non-qualifying
 *  images are left exactly as the body wrote them. The zoom cursor and focus
 *  ring hang off `data-lightbox` rather than class tokens added here — the
 *  wrapper's own `[&_img[data-lightbox]]:` rules then carry them, in the same
 *  cascade layer and at a higher specificity than its `[&_img]:` block. */
function markLightboxImage(img: HTMLImageElement, owns: Owns) {
  if (!isLightboxImage(img)) return;
  // The viewer's own caption fallback over the same shown candidate, so the two
  // name an image identically. It carries its own http(s) guard, so a data: URI
  // resolves to "" here; a repository image is named from the value it loaded.
  const shown = shownCandidate(img);
  const name =
    img.alt || fileNameFromSrc(shown.url) || shownFileName(shown, owns);
  img.tabIndex = 0;
  img.setAttribute("role", "button");
  img.setAttribute("aria-label", name ? `View image: ${name}` : "View image");
  img.dataset.lightbox = "";
  lightboxMarked.add(img);
}

/** Images markLightboxImage marked, so only its own affordances come off. */
const lightboxMarked = new WeakSet<HTMLImageElement>();

/** Takes markLightboxImage's affordances off an image it marked; true when it
 *  removed them. */
function unmarkLightboxImage(img: HTMLImageElement): boolean {
  if (!lightboxMarked.delete(img)) return false;
  img.removeAttribute("tabindex");
  img.removeAttribute("role");
  img.removeAttribute("aria-label");
  delete img.dataset.lightbox;
  return true;
}

/** Brings a loaded or failed image's affordances in line with whether it
 *  qualifies now: an image refreshed into a badge-sized one, or one that no
 *  longer decodes, loses them. Focus on an image that loses them lands on
 *  `home`. */
function reconcileLightboxImage(
  img: HTMLImageElement,
  home: HTMLElement,
  owns: Owns,
) {
  if (isLightboxImage(img)) {
    markLightboxImage(img, owns);
    return;
  }
  const focused = img.ownerDocument.activeElement === img;
  // Focus stays on the image until the browser's own fixup moves it, so only
  // a move elsewhere (a handler run by a blur) keeps the landing away.
  if (
    unmarkLightboxImage(img) &&
    focused &&
    (focusIsLost() || img.ownerDocument.activeElement === img)
  )
    rescueFocus(home);
}

/**
 * Lands focus on the rendered body when the node holding it leaves or stops
 * being focusable, rather than letting it drop to `<body>`. A root with no
 * tabindex of its own gets -1 for this one landing, taken off again when it
 * blurs, so a later click on plain text doesn't focus the root.
 */
function rescueFocus(home: HTMLElement) {
  const added = !home.hasAttribute("tabindex");
  if (added) home.tabIndex = -1;
  home.focus({ preventScroll: true });
  if (!added) return;
  if (home.ownerDocument.activeElement === home)
    home.addEventListener("blur", () => home.removeAttribute("tabindex"), {
      once: true,
    });
  else home.removeAttribute("tabindex");
}

/** The candidate an image shows, and the owned value it was loaded for: null
 *  for an absolute candidate, which names itself. */
interface ShownCandidate {
  url: string;
  raw: string | null;
}

/** Each srcset the loader wrote, as the owned value behind every candidate in
 *  order (null where the candidate was kept as written). */
const writtenRaws = new WeakMap<Element, (string | null)[]>();

/**
 * The candidate `img` shows: the browser's pick (`currentSrc`), or while that
 * is "" its src, then its own first srcset candidate. The owned value comes from
 * the src it matches, else from the matching candidate of its own srcset or its
 * picture's sources, as the loader recorded it. currentSrc is serialized, so a
 * candidate also matches by its resolved href.
 */
function shownCandidate(img: HTMLImageElement): ShownCandidate {
  const ownSrcset = img.getAttribute("srcset");
  const url =
    img.currentSrc ||
    img.src ||
    (ownSrcset === null ? "" : (parseSrcset(ownSrcset)[0]?.url ?? ""));
  const matches = (candidate: string) => {
    if (candidate === url) return true;
    try {
      return new URL(candidate, img.baseURI).href === url;
    } catch {
      return false;
    }
  };
  const src = img.getAttribute("src");
  if (src !== null && matches(src)) {
    const fallback = img.getAttribute(SHOWN_SRC_ATTR);
    if (fallback !== null) return { url, raw: fallback };
    // The value names the src only once it loaded as it; an http(s) src is an
    // absolute candidate the loader fell back to.
    const loaded = src.startsWith("data:") || src.startsWith("blob:");
    return { url, raw: loaded ? (img.dataset.repoSrc ?? null) : null };
  }
  const sets = [
    img,
    ...(img.closest("picture")?.querySelectorAll("source") ?? []),
  ];
  for (const el of sets) {
    const srcset = el.getAttribute("srcset");
    if (srcset === null) continue;
    const at = parseSrcset(srcset).findIndex((c) => matches(c.url));
    if (at !== -1) return { url, raw: writtenRaws.get(el)?.[at] ?? null };
  }
  return { url, raw: null };
}

/** The file name a shown repository or staged candidate goes by, or null: a
 *  repository value behind its data: URL by its last segment, a staged one
 *  behind its blob: URL by its staged name. A hosted value is named by alt or
 *  "Image", never its asset uuid, and an absolute candidate names itself. */
function shownFileName(shown: ShownCandidate, owns: Owns): string | null {
  const { url, raw } = shown;
  if (raw === null || hostedWebUrl(raw, undefined, undefined, owns) !== null)
    return null;
  if (url.startsWith("blob:")) return raw;
  return url.startsWith("data:") ? captionName("", raw) : null;
}

function toLightboxImage(img: HTMLImageElement, owns: Owns): LightboxImage {
  const shown = shownCandidate(img);
  // `label` stays unset so the viewer falls back to alt, then the filename,
  // except for a repository or staged image, whose URL names no file.
  const label = img.alt ? null : shownFileName(shown, owns);
  // A hosted image shows as a data: URL, so the viewer opens its web URL.
  const webUrl =
    shown.raw === null
      ? null
      : hostedWebUrl(shown.raw, undefined, undefined, owns);
  // Only a drawn diagram has one: the sanitizer keeps it off a body's own image.
  const description = img.getAttribute("aria-description");
  return {
    src: shown.url,
    alt: img.alt,
    ...(description ? { description } : {}),
    ...(label === null ? {} : { label }),
    ...(webUrl === null ? {} : { webUrl }),
    naturalWidth: img.naturalWidth,
    naturalHeight: img.naturalHeight,
  };
}

/** Stable empty set for a viewer that has never been opened. */
const NO_IMAGES: LightboxImage[] = [];

/** Where a body's repository-relative images load from: the repository at `rev`
 *  (null = the working tree), resolved against the document's directory. A
 *  changed `refreshKey` re-reads every image under the same text; a caller whose
 *  version can't change keeps it constant. */
export interface MarkdownRepoImages {
  repoPath: string;
  rev: string | null;
  baseDir: string;
  refreshKey: number;
}

/**
 * DOMPurify `afterSanitizeAttributes` hook for a render whose hosted source
 * names `host` (null without one): moves every image URL the render owns
 * (ownsImageUrl: repository-relative, or hosted on `host`) off the attribute
 * the webview would load it from, and removes every
 * other relative URL it would fetch (RELATIVE_URL_ATTRS), which nothing loads.
 * Resolved against the webview's own origin, such a URL loads the app's files,
 * never the repository's; the loader effect reads the moved image values
 * instead. Absolute values stay as DOMPurify left them, so a body without
 * relative URLs serializes to the identical string. No CSS fetch is left to
 * cover: the sanitizer drops `style` and SVG.
 */
function neutralizeImages(host: string | null): (node: Element) => void {
  const owns = (v: string) => ownsImageUrl(v, host);
  return (node) => neutralizeImageNode(node, owns);
}

function neutralizeImageNode(node: Element, owns: (v: string) => boolean) {
  for (const attr of REPO_IMAGE_ATTRS) node.removeAttribute(attr);
  const tag = node.nodeName;
  for (const attr of relativeUrlAttrs(tag)) {
    const value = node.getAttribute(attr);
    if (value !== null && isRepoRelativeImageUrl(value))
      node.removeAttribute(attr);
  }
  if (tag === "IMG") {
    const src = node.getAttribute("src");
    if (src !== null && owns(src)) {
      node.setAttribute("data-repo-src", src);
      node.removeAttribute("src");
    }
  }
  if (tag === "IMG" || tag === "SOURCE") {
    const srcset = node.getAttribute("srcset");
    if (srcset !== null && parseSrcset(srcset).some((c) => owns(c.url))) {
      node.setAttribute("data-repo-srcset", srcset);
      node.removeAttribute("srcset");
    }
  }
}

/** A relative image value's fate: the data: URL it loaded as, or why not. */
type ImageOutcome = { url: string } | { reason: ImageFailure };

/** A `<picture>` with its image and sources, or a lone image or source: the
 *  loader writes one at once, every srcset before the image's own src, so the
 *  browser picks a source once. `slot` is the node standing in the document for
 *  it: its root, or the caption that replaced the root. */
interface ImageUnit {
  slot: Element;
  root: Element;
  img: HTMLImageElement | null;
  sources: HTMLSourceElement[];
}

/** Each caption's original unit root, kept detached so a later run whose read
 *  succeeds can put it back. */
const captionedRoots = new WeakMap<Element, Element>();

function imageUnit(root: Element, slot: Element): ImageUnit | null {
  if (root.nodeName === "PICTURE")
    return {
      slot,
      root,
      img: root.querySelector("img"),
      sources: Array.from(
        root.querySelectorAll<HTMLSourceElement>("source[data-repo-srcset]"),
      ),
    };
  if (root instanceof HTMLImageElement)
    return { slot, root, img: root, sources: [] };
  if (root instanceof HTMLSourceElement)
    return { slot, root, img: null, sources: [root] };
  return null;
}

/** Every unit the neutralize hook marked, written or not, and every caption the
 *  loader left, grouped in document order. */
function repoImageUnits(body: HTMLElement): ImageUnit[] {
  const units = new Map<Element, ImageUnit>();
  for (const node of body.querySelectorAll(
    "[data-repo-src],[data-repo-srcset],[data-repo-image-caption]",
  )) {
    const original = node.hasAttribute("data-repo-image-caption")
      ? captionedRoots.get(node)
      : undefined;
    const root = original ?? node.closest("picture") ?? node;
    const slot = original === undefined ? root : node;
    if (units.has(slot)) continue;
    const unit = imageUnit(root, slot);
    if (unit) units.set(slot, unit);
  }
  return [...units.values()];
}

/** Which image values a render owns: the neutralize hook's own rule. */
type Owns = (raw: string) => boolean;

/** A neutralized srcset's owned candidates. */
function relativeCandidates(raw: string | undefined, owns: Owns): string[] {
  if (raw === undefined) return [];
  return parseSrcset(raw)
    .map((c) => c.url)
    .filter(owns);
}

/** An image's own owned values, src first: the first one names a caption. */
function imgRelativeUrls(img: HTMLImageElement, owns: Owns): string[] {
  const src = img.dataset.repoSrc;
  return [
    ...(src === undefined ? [] : [src]),
    ...relativeCandidates(img.dataset.repoSrcset, owns),
  ];
}

/** The owned values a unit loads, in document order (a picture's sources come
 *  before its image). */
function unitRelativeUrls(unit: ImageUnit, owns: Owns): string[] {
  return [
    ...unit.sources.flatMap((s) =>
      relativeCandidates(s.dataset.repoSrcset, owns),
    ),
    ...(unit.img ? imgRelativeUrls(unit.img, owns) : []),
  ];
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** The inline stand-in for an image that can't be shown: a glyph, then the
 *  `name` (the image's alt text, or `Image` for a hosted image without one) and
 *  the reason as plain text. Styled from the body's class list
 *  (`[data-repo-image-caption]`); untitled, since its text is the whole message.
 *  With a `webUrl` (a hosted image outside any link, button or label) it ends
 *  with an Open on GitHub link, the caption's one focusable node, which the
 *  body's click dispatch opens. */
function imageCaption(
  doc: Document,
  name: string,
  reason: ImageCaptionReason,
  webUrl: string | null,
): HTMLSpanElement {
  const caption = doc.createElement("span");
  caption.setAttribute("data-repo-image-caption", "");
  const glyph = doc.createElementNS(SVG_NS, "svg");
  glyph.setAttribute("viewBox", IMAGE_ICON_VIEWBOX);
  glyph.setAttribute("fill", "currentColor");
  glyph.setAttribute("aria-hidden", "true");
  const path = doc.createElementNS(SVG_NS, "path");
  path.setAttribute("d", IMAGE_ICON_PATH);
  glyph.append(path);
  const text = doc.createElement("span");
  text.textContent = `${name} · ${IMAGE_CAPTION_REASON[reason]}`;
  caption.append(glyph, text);
  if (webUrl !== null) {
    const link = doc.createElement("a");
    link.setAttribute("href", webUrl);
    link.textContent = OPEN_ON_GITHUB;
    caption.append(doc.createTextNode(" "), link);
  }
  return caption;
}

/** A srcset to write, with the owned value behind each candidate (writtenRaws). */
interface KeptSrcset {
  srcset: string;
  raws: (string | null)[];
}

const NOTHING_KEPT: KeptSrcset = { srcset: "", raws: [] };

/** `kept` as the element's srcset, or none at all when every candidate went;
 *  the record of its owned values goes and comes with it. */
function writeSrcset(el: Element, kept: KeptSrcset) {
  if (kept.srcset === "") {
    el.removeAttribute("srcset");
    writtenRaws.delete(el);
  } else {
    el.setAttribute("srcset", kept.srcset);
    writtenRaws.set(el, kept.raws);
  }
}

/**
 * Writes one unit from its settled outcomes and stamps it with `runKey`. A unit
 * already showing an image keeps it through a failed read (keepsShownImage).
 * Otherwise each srcset keeps its absolute candidates and the relative ones that
 * loaded, and imageFate decides the image: kept (taking a source's candidate as
 * its src when its own failed), or replaced, with any `<picture>` around it, by
 * a caption that remembers the original so a later run can put it back. Every
 * node kept keeps its `data-repo-*` value, which the lightbox names it from and
 * the next run re-reads.
 */
function applyImageUnit(
  unit: ImageUnit,
  outcomeOf: (raw: string) => ImageOutcome | undefined,
  runKey: string,
  home: HTMLElement,
  owns: Owns,
) {
  // A staged image (a blob: src) is never kept through a failure: it belonged to
  // the previous staged source, which a re-walk under a new one replaces.
  const showing =
    unit.slot === unit.root &&
    unit.root.hasAttribute(RUN_ATTR) &&
    !unit.img?.getAttribute("src")?.startsWith("blob:");
  const failures = unitRelativeUrls(unit, owns).flatMap((raw) => {
    const outcome = outcomeOf(raw);
    return outcome && "reason" in outcome ? [outcome.reason] : [];
  });
  if (keepsShownImage(showing, failures)) {
    unit.root.setAttribute(RUN_ATTR, runKey);
    return;
  }
  const keep = (raw: string | undefined): KeptSrcset | null => {
    if (raw === undefined) return null;
    const kept: SrcsetCandidate[] = [];
    const raws: (string | null)[] = [];
    for (const c of parseSrcset(raw)) {
      if (!owns(c.url)) {
        kept.push(c);
        raws.push(null);
      } else {
        const outcome = outcomeOf(c.url);
        if (outcome && "url" in outcome) {
          kept.push({ url: outcome.url, descriptor: c.descriptor });
          raws.push(c.url);
        }
      }
    }
    return { srcset: serializeSrcset(kept), raws };
  };
  // The root goes back in place of a caption only once it is fully written;
  // focus on the caption's link lands on the body, never `<body>`.
  const place = () => {
    if (unit.slot !== unit.root) {
      const active = unit.slot.ownerDocument.activeElement;
      const heldFocus = active !== null && unit.slot.contains(active);
      unit.slot.replaceWith(unit.root);
      if (heldFocus && focusIsLost()) rescueFocus(home);
    }
    unit.root.setAttribute(RUN_ATTR, runKey);
  };
  for (const source of unit.sources)
    writeSrcset(source, keep(source.dataset.repoSrcset) ?? NOTHING_KEPT);
  const { img } = unit;
  if (!img) {
    place();
    return;
  }
  const keptOwn = keep(img.dataset.repoSrcset);
  if (keptOwn !== null) writeSrcset(img, keptOwn);
  const rawSrc = img.dataset.repoSrc;
  let own: ImageOwnSrc;
  if (rawSrc === undefined) own = img.hasAttribute("src") ? "absolute" : "none";
  else {
    const outcome = outcomeOf(rawSrc);
    own = outcome && "url" in outcome ? { loaded: outcome.url } : "failed";
  }
  const fate = imageFate({
    own,
    ownSrcset: img.getAttribute("srcset") ?? "",
    sourceSrcsets: Array.from(
      unit.root.querySelectorAll("source"),
      (s) => s.getAttribute("srcset") ?? "",
    ),
  });
  if (fate !== "caption") {
    // Setting src in place leaves focus where it is; the lightbox reconciles its
    // marks when the new src loads.
    if (fate !== "keep") img.src = fate.keepWithSrc;
    else if (rawSrc !== undefined) img.removeAttribute("src");
    const shown =
      own === "failed" && fate !== "keep"
        ? fallbackCandidate(unit, fate.keepWithSrc, outcomeOf, owns)
        : undefined;
    if (shown === undefined) img.removeAttribute(SHOWN_SRC_ATTR);
    else img.setAttribute(SHOWN_SRC_ATTR, shown);
    place();
    return;
  }
  const urls = [
    ...imgRelativeUrls(img, owns),
    ...unit.sources.flatMap((s) =>
      relativeCandidates(s.dataset.repoSrcset, owns),
    ),
  ];
  let reason: ImageCaptionReason = "notImage";
  for (const raw of urls) {
    const outcome = outcomeOf(raw);
    if (outcome && "reason" in outcome) {
      reason = captionReason(outcome.reason);
      break;
    }
  }
  // The caption's one web URL: the value that names it, when hosted.
  const webUrl = hostedWebUrl(undefined, urls[0], undefined, owns);
  const name =
    webUrl === null
      ? captionName(img.alt, urls[0] ?? "")
      : img.alt.trim() || "Image";
  // A link inside a link is invalid nesting, and the outer one already acts.
  const link =
    webUrl === null || unit.slot.closest("a") !== null ? null : webUrl;
  const caption = imageCaption(img.ownerDocument, name, reason, link);
  captionedRoots.set(caption, unit.root);
  caption.setAttribute(RUN_ATTR, runKey);
  // Read at the write: only focus still inside the replaced node moves.
  const active = unit.slot.ownerDocument.activeElement;
  const heldFocus = active !== null && unit.slot.contains(active);
  unit.slot.replaceWith(caption);
  // The detached original keeps no lightbox affordance it may not earn back.
  for (const shelved of unit.root.querySelectorAll("img"))
    unmarkLightboxImage(shelved);
  if (unit.root instanceof HTMLImageElement) unmarkLightboxImage(unit.root);
  if (heldFocus && focusIsLost()) rescueFocus(home);
}

/** The relative source candidate whose loaded URL a fallback image took, or
 *  undefined when it took an absolute one, which names itself. */
function fallbackCandidate(
  unit: ImageUnit,
  url: string,
  outcomeOf: (raw: string) => ImageOutcome | undefined,
  owns: Owns,
): string | undefined {
  return unit.sources
    .flatMap((s) => relativeCandidates(s.dataset.repoSrcset, owns))
    .find((raw) => {
      const outcome = outcomeOf(raw);
      return outcome !== undefined && "url" in outcome && outcome.url === url;
    });
}

const NO_REPO: ImageOutcome = { reason: "noRepo" };
const NOT_IMAGE: ImageOutcome = { reason: "notImage" };
const ABSENT: ImageOutcome = { reason: "absent" };
const TOO_LARGE: ImageOutcome = { reason: "tooLarge" };
const OVER_BUDGET: ImageOutcome = { reason: "overBudget" };
const WEB_FAILED: ImageOutcome = { reason: "webFailed" };

/** Each hosted verdict's caption. A refusal (the backend's host pin disagreeing
 *  with the forge status's host, say) reads as a failed load, never as a
 *  sign-in prompt. */
const HOSTED_UNAVAILABLE: Record<HostedImageUnavailable, ImageOutcome> = {
  refused: WEB_FAILED,
  signedOut: { reason: "webSignedOut" },
  missing: { reason: "webMissing" },
  failed: WEB_FAILED,
};

/** A hosted image's read key. A repository path never holds `//`, which every
 *  hosted URL does, so the two namespaces can't collide. */
const WEB_KEY = "web:";

/** The run-key part naming a hosted source: "" without one, so a render
 *  without the prop keys exactly as before; a repo, host, sign-in or reconnect
 *  change re-walks every unit, re-asking any verdict that wasn't bytes. */
function hostedSourceKey(
  repoPath: string | undefined,
  host: string | undefined,
  signIn: string,
  reconnects: number,
): string {
  if (repoPath === undefined || host === undefined) return "";
  return `|web:${host}:${signIn}:${reconnects}:${repoPath}`;
}

/** The sign-in a hosted source's reads ride, from the repo's cached forge
 *  status: authenticated and login. Read from the cache, never observed, so the
 *  body starts no forge-status fetch of its own. */
function forgeSignIn(
  client: ReturnType<typeof useQueryClient>,
  repoPath: string,
): string {
  const status = client.getQueryData<ForgeStatus>([
    "repo",
    repoPath,
    "forge-status",
  ]);
  if (status === undefined) return "";
  return `${status.authenticated ? "in" : "out"}:${status.login ?? ""}`;
}

/** Each rendered body's budget under its refresh key, keyed on the body's
 *  parsed document so a re-parse or a remount starts fresh. */
const budgetFor = createBudgetStore();

/** A stable id per staged-source owner, for the loader's run key. */
const stagedOwnerIds = new WeakMap<WeakKey, number>();
let stagedOwnerSeq = 0;

/** The staged source a render's primitives name, or null without the prop. */
function stagedSourceOf(
  token: string | null,
  draftKey: string | null,
  owner: object | null,
): StagedImageSource | null {
  if (token !== null) return { postToken: token };
  if (draftKey !== null && owner !== null) return { draftKey, owner };
  return null;
}

/** A render without the prop subscribes to nothing. */
const NO_SUBSCRIPTION = () => () => undefined;

/** The run-key part naming a staged source and what it resolves now: "" without
 *  one, so a render without the prop keys exactly as before; a source switch, or
 *  a store change for this source (a stage, a settle, a release), re-walks. */
function stagedSourceKey(
  source: StagedImageSource | null,
  state: string,
): string {
  if (source === null) return "";
  if ("postToken" in source) return `|post:${source.postToken}|${state}`;
  let id = stagedOwnerIds.get(source.owner);
  if (id === undefined) {
    stagedOwnerSeq += 1;
    id = stagedOwnerSeq;
    stagedOwnerIds.set(source.owner, id);
  }
  return `|draft:${id}:${source.draftKey}|${state}`;
}

/**
 * Resolves a body's neutralized images. A staged name resolves first, then a
 * hosted URL (`hosted`, owned on its host) reads through the user's GitHub
 * sign-in, then a relative value reads from the repository. With no repository
 * behind the view, every relative candidate drops and each image left with
 * nothing to show becomes a caption at once. With one, each distinct path is read once, at most
 * REPO_IMAGE_MAX_IN_FLIGHT at a time and within `budget`, the body's budget
 * under `runKey` (budgetFor), and a unit is written once all of its reads settle; a unit
 * whose paths are all unresolvable is written at once. Only units not yet written
 * for `runKey` are walked (unitNeedsWalk). Nothing is written once
 * `isCancelled()` answers true or the unit's node has left the document, so a
 * read settling after a switch or a newer run paints nothing.
 */
function loadRepoImages(
  root: HTMLElement,
  repo: {
    baseDir: string;
    read: (path: string) => Promise<FileBytes | null>;
  } | null,
  runKey: string,
  budget: ImageBudget,
  isCancelled: () => boolean,
  staged: { source: StagedImageSource; text: string } | null,
  hosted: {
    host: string;
    read: (url: string) => Promise<HostedImage>;
  } | null,
) {
  const host = hosted?.host ?? null;
  const owns: Owns = (v) => ownsImageUrl(v, host);
  const outcomes = new Map<string, ImageOutcome>();
  // A name the render's own staged source holds, and its text references by the
  // `](NAME)` rule the chips and the post count, shows that local image and is
  // never read from the repository; any other value takes the arms below (it
  // will not upload). Read once per run, so a unit's walk and write agree.
  const stagedUrls = new Map<string, string | null>();
  const stagedOf = (raw: string): string | null => {
    if (staged === null || !referencesName(staged.text, raw)) return null;
    if (!stagedUrls.has(raw))
      stagedUrls.set(raw, stagedImageUrl(staged.source, raw));
    return stagedUrls.get(raw) ?? null;
  };
  // A hosted URL's read key, or null for any other value.
  const webKeyOf = (raw: string): string | null => {
    const url = hostedWebUrl(undefined, raw, undefined, owns);
    return url === null || !owns(url) ? null : WEB_KEY + url;
  };
  const outcomeOf = (raw: string): ImageOutcome | undefined => {
    const local = stagedOf(raw);
    if (local !== null) return { url: local };
    const web = webKeyOf(raw);
    if (web !== null) return outcomes.get(web);
    if (repo === null) return NO_REPO;
    const path = resolveRepoImagePath(raw, repo.baseDir);
    return path === null ? NOT_IMAGE : outcomes.get(path);
  };
  const apply = (unit: ImageUnit) => {
    if (!isCancelled() && unit.slot.isConnected)
      applyImageUnit(unit, outcomeOf, runKey, root, owns);
  };
  let waiting: { unit: ImageUnit; paths: string[] }[] = [];
  for (const unit of repoImageUnits(root)) {
    if (!unitNeedsWalk(unit.slot.getAttribute(RUN_ATTR) ?? undefined, runKey))
      continue;
    const paths: string[] = [];
    for (const raw of unitRelativeUrls(unit, owns)) {
      if (stagedOf(raw) !== null) continue;
      const web = webKeyOf(raw);
      if (web !== null) {
        paths.push(web);
        continue;
      }
      if (repo === null) continue;
      const path = resolveRepoImagePath(raw, repo.baseDir);
      if (path !== null) paths.push(path);
    }
    if (paths.length === 0) apply(unit);
    else waiting.push({ unit, paths });
  }
  if (waiting.length === 0) return;
  const settle = (path: string, outcome: ImageOutcome) => {
    outcomes.set(path, outcome);
    const ready = waiting.filter((w) => w.paths.every((p) => outcomes.has(p)));
    if (ready.length === 0) return;
    waiting = waiting.filter((w) => !ready.includes(w));
    for (const w of ready) apply(w.unit);
  };
  const paths = [...new Set(waiting.flatMap((w) => w.paths))];
  void runCapped(paths, REPO_IMAGE_MAX_IN_FLIGHT, isCancelled, async (path) => {
    // A path an earlier run under this key admitted still passes: its re-read
    // isn't charged again, and its verdict stands.
    if (budget.exhausted() && !budget.admitted(path)) {
      settle(path, OVER_BUDGET);
      return;
    }
    if (path.startsWith(WEB_KEY)) {
      settle(path, await hostedOutcome(path));
      return;
    }
    if (repo === null) return;
    let outcome: ImageOutcome;
    try {
      const bytes = await repo.read(path);
      if (bytes === null) outcome = ABSENT;
      else if (
        !budget.admit(
          bytes.base64 === null ? 0 : decodedByteLength(bytes.base64),
          path,
        )
      )
        outcome = OVER_BUDGET;
      else {
        const mime = renderableImageMime(bytes, path);
        if (mime !== null && bytes.base64 !== null)
          outcome = { url: `data:${mime};base64,${bytes.base64}` };
        else outcome = bytes.tooLarge ? TOO_LARGE : NOT_IMAGE;
      }
    } catch (e) {
      outcome =
        isAppError(e) && e.kind === "invalidArgument"
          ? NOT_IMAGE
          : { reason: "readFailed" };
    }
    settle(path, outcome);
  });

  // Charged to the body's budget under its read key, like a repository read.
  async function hostedOutcome(key: string): Promise<ImageOutcome> {
    if (hosted === null) return WEB_FAILED;
    let result: HostedImage;
    try {
      result = await hosted.read(key.slice(WEB_KEY.length));
    } catch {
      return WEB_FAILED;
    }
    const { bytes } = result;
    if (bytes === null)
      return HOSTED_UNAVAILABLE[result.unavailable ?? "failed"];
    const size = bytes.base64 === null ? 0 : decodedByteLength(bytes.base64);
    if (!budget.admit(size, key)) return OVER_BUDGET;
    // An empty path: the backend ships sniffed rasters only, never SVG.
    const mime = renderableImageMime(bytes, "");
    if (mime !== null && bytes.base64 !== null)
      return { url: `data:${mime};base64,${bytes.base64}` };
    return bytes.tooLarge ? TOO_LARGE : NOT_IMAGE;
  }
}

/**
 * Renders GitHub-flavored Markdown (PR descriptions, comments, AI output).
 *
 * GitHub comments routinely embed raw HTML — Dependabot and netlify use
 * <details>/<summary>, tables, and <img> badges — so we render through marked
 * (markdown → HTML) and sanitize with DOMPurify before injecting. Fenced code
 * blocks are syntax-highlighted with highlight.js (see `md` above).
 *
 * No link navigates the webview: web and mail links open in the system browser,
 * a repository-relative one opens the file on the forge, and an href this body
 * can't place is inert.
 */
export function Markdown({
  children,
  className,
  refs,
  repoImages,
  stagedImages,
  hostedImages,
  streaming = false,
}: {
  children: string;
  className?: string;
  /** This body's text may still change (a reply mid-stream). While true a new
   *  or changed mermaid fence is held as code, since one paused mid-stream
   *  would otherwise be drawn half-written; a diagram already drawn from an
   *  unchanged fence stays drawn. A code block gets its copy button once its
   *  fence is closed. Feeds those two passes only, never the parse. */
  streaming?: boolean;
  /** Forge context that linkifies `#N` / `!N` / `@user` and routes a click on
   *  one in-app. Omitted (or before forge status resolves) the body renders
   *  exactly as it did without the extension. */
  refs?: MarkdownRefs;
  /** The repository version a document's relative images load from. Omitted,
   *  no repository stands behind the view, and each such image shows a caption
   *  instead. */
  repoImages?: MarkdownRepoImages;
  /** Where this render may show staged images from: a bare staged name the
   *  source holds loads its local copy. Omitted, no staged image resolves, so a
   *  body from anyone else can never reach the user's local images. */
  stagedImages?: StagedImageSource;
  /** Where this render's GitHub-hosted images load from (hostedImagesFor).
   *  Omitted, every such URL stays on the webview exactly as before. */
  hostedImages?: MarkdownHostedImages;
}) {
  const queryClient = useQueryClient();
  const hostedRepo = hostedImages?.repoPath;
  const hostedHost = hostedImages?.host;
  // Only a render with the source watches the cache; its snapshot changes only
  // when the repo's sign-in does.
  const hostedSignIn = useSyncExternalStore(
    hostedRepo === undefined
      ? NO_SUBSCRIPTION
      : (notify: () => void) => queryClient.getQueryCache().subscribe(notify),
    () =>
      hostedRepo === undefined ? "" : forgeSignIn(queryClient, hostedRepo),
  );
  // A verdict read while the link was dying is cached as data with no observer
  // to refetch it, so each reconnect re-walks the hosted units.
  const hostedReconnects = useSyncExternalStore(
    hostedRepo === undefined ? NO_SUBSCRIPTION : reconnectStore.subscribe,
    () => (hostedRepo === undefined ? 0 : reconnectStore.getSnapshot()),
  );
  // Primitives, so a caller building the object each render re-runs nothing.
  const imagesRepo = repoImages?.repoPath;
  const imagesRev = repoImages?.rev;
  const imagesBase = repoImages?.baseDir;
  const imagesRefresh = repoImages?.refreshKey;
  const stagedDraftKey =
    stagedImages && "draftKey" in stagedImages ? stagedImages.draftKey : null;
  const stagedOwner =
    stagedImages && "owner" in stagedImages ? stagedImages.owner : null;
  const stagedToken =
    stagedImages && "postToken" in stagedImages ? stagedImages.postToken : null;
  const hasStaged = stagedToken !== null || stagedDraftKey !== null;
  // Only a render with the prop subscribes; its snapshot changes only when what
  // its own source resolves changes, so another draft's activity re-walks nothing.
  const stagedState = useSyncExternalStore(
    hasStaged ? subscribeAttachments : NO_SUBSCRIPTION,
    () => {
      const source = stagedSourceOf(stagedToken, stagedDraftKey, stagedOwner);
      return source === null ? "" : stagedSourceState(source);
    },
  );
  const stagedText = hasStaged ? children : null;
  // Whether this body has forge context, as a primitive: every consumer of the
  // classifier reads THIS rather than re-testing `refs`, so the card, the click,
  // and the cursor walk can't disagree about it — and the walk effect gets a
  // dependency that changes when context arrives. Truthiness, matching the
  // `!refs` guards elsewhere in the file rather than an `undefined` test.
  const hasRefs = !!refs;
  // Cold list caches are the norm on local surfaces, so the resolve fetch can be
  // the only gap between click and navigation. The fetch is cache-first, so the
  // cursor plus aria-busy is the whole affordance: a spinner or a toast would be
  // louder than this warrants.
  const [resolving, setResolving] = useState(false);
  // An <Activity> hide runs the cleanup too, which counts as leaving the body.
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // Subscribe to the highlight.js upgrade: when a fence's exotic language pulls
  // in the full build, this snapshot changes, re-parsing so the previously-plain
  // fence highlights. (Module state read during render is invisible to the React
  // Compiler — the store subscription is the sanctioned reactive path.)
  const hljsVersion = useSyncExternalStore(
    hljsUpgradeStore.subscribe,
    hljsUpgradeStore.getSnapshot,
    hljsUpgradeStore.getServerSnapshot,
  );
  // hljsVersion is a deliberate rebuild trigger: marked reads the now-upgraded
  // hljs during parse via module state, not a value passed in, so bumping it is
  // what forces the re-parse that highlights the previously-plain fence.
  // The ref deps are the three primitives rather than `refs` itself, so a caller
  // rebuilding the object each render can't re-parse every body.
  // biome-ignore lint/correctness/useExhaustiveDependencies: hljsVersion is an intentional rebuild trigger, and `refs` is deliberately tracked by its primitives
  const html = useMemo(() => {
    const neutralize = neutralizeImages(hostedHost ?? null);
    setActiveMarkdownRefs(refs ?? null);
    ownKey = mintOwnKey();
    codeBudget = MARKDOWN_BODY_CODE_MAX_CHARS;
    try {
      const raw = md.parse(children, { async: false }) as string;
      // Hooks live on this module's own instance, so the image hook is
      // installed around this one call and removed with the refs context.
      // DOMPurify removes a hook by identity: both calls take this one closure.
      purify.addHook("afterSanitizeAttributes", neutralize);
      return purify.sanitize(raw, SANITIZE_CONFIG);
    } finally {
      purify.removeHook("afterSanitizeAttributes", neutralize);
      setActiveMarkdownRefs(null);
    }
  }, [
    children,
    hljsVersion,
    refs?.provider,
    refs?.repoPath,
    refs?.lens,
    hostedHost,
  ]);
  // React <=19.2 diffs `dangerouslySetInnerHTML` by the WRAPPER OBJECT's
  // identity, not the string inside (probed live: commitUpdate re-set an
  // equal-content innerHTML on every re-render, replacing every injected node —
  // which detached the hovercard's anchor and cycled it closed). 19.3 compares
  // the string first; one object per parse keeps the body's DOM stable on both.
  const htmlProp = useMemo(() => ({ __html: html }), [html]);

  // Repository images load from the version shown. A layout effect, so every
  // caption the walk can decide without a read lands before the first paint.
  // Each run owns its reads: its cleanup stops new ones from being issued and
  // keeps any still in flight from writing into the document. A run walks only
  // units not yet written for the refresh key, so a re-run under the same key
  // (an `<Activity>` re-show) reads only the units a cancelled run left
  // unwritten, within the budget that run had spent, and a new key re-reads them
  // all. A changed repo, rev or directory under identical text needs a fresh
  // body, which the caller provides by keying this component on them.
  useLayoutEffect(() => {
    const root = bodyRef.current;
    if (!root) return;
    let cancelled = false;
    const repo =
      imagesRepo === undefined || imagesBase === undefined
        ? null
        : {
            baseDir: imagesBase,
            read: async (path: string) => {
              // gcTime 0: image bytes leave the cache once read. query-core
              // keeps the longest gcTime a key has seen, so a key an image diff
              // side also reads keeps that side's.
              const options = {
                ...fileAtRevOptions(imagesRepo, imagesRev ?? null, path, {
                  probeSize: true,
                }),
                gcTime: 0,
              };
              // fetchQuery joins a read already in flight, which may have
              // started before this key's change: read again once it settles,
              // fresh. Nothing is cancelled, since another observer (an image
              // diff of the same file) may be waiting on that read.
              const joined =
                queryClient.getQueryState(options.queryKey)?.fetchStatus ===
                "fetching";
              const bytes = await queryClient.fetchQuery(options);
              if (!joined || cancelled) return bytes;
              return queryClient.fetchQuery({ ...options, staleTime: 0 });
            },
          };
    const source = stagedSourceOf(stagedToken, stagedDraftKey, stagedOwner);
    // The source and its state are part of the key: a switch under identical
    // text, or a change in what it resolves, re-walks every unit.
    const sourceAt = (reconnects: number) =>
      hostedSourceKey(hostedRepo, hostedHost, hostedSignIn, reconnects);
    const webSource = sourceAt(hostedReconnects);
    const runKey =
      String(imagesRefresh ?? 0) +
      stagedSourceKey(source, stagedState) +
      webSource;
    const budget = budgetFor(htmlProp, runKey);
    const staged =
      source === null || stagedText === null
        ? null
        : { source, text: stagedText };
    // Every hosted read this run started and has not settled: the cleanup lets
    // them go, which withdraws any read no other walk still holds.
    const holds = new Set<() => void>();
    const hosted =
      hostedRepo === undefined || hostedHost === undefined
        ? null
        : {
            host: hostedHost,
            read: async (url: string) => {
              const options = hostedImageOptions(
                hostedRepo,
                hostedHost,
                url,
                sourceAt,
              );
              // Held from before the first fetch through the re-ask, so another
              // walk letting the key go never cancels a read this one awaits.
              const release = holdHostedRead(queryClient, hostedHost, url);
              holds.add(release);
              try {
                // Bytes stand (assets are immutable), and so does a verdict
                // asked under this walk's own source key, joined or cached; one
                // asked under another (an older sign-in, another repo, before a
                // reconnect) is asked once more, fresh.
                const result = await queryClient.fetchQuery(options);
                if (
                  cancelled ||
                  result.bytes !== null ||
                  result.askedUnder === webSource
                )
                  return result;
                return await queryClient.fetchQuery({
                  ...options,
                  staleTime: 0,
                });
              } finally {
                holds.delete(release);
                release();
              }
            },
          };
    loadRepoImages(root, repo, runKey, budget, () => cancelled, staged, hosted);
    return () => {
      cancelled = true;
      for (const release of holds) release();
      holds.clear();
    };
  }, [
    htmlProp,
    imagesRepo,
    imagesRev,
    imagesBase,
    imagesRefresh,
    queryClient,
    stagedDraftKey,
    stagedOwner,
    stagedToken,
    stagedState,
    stagedText,
    hostedRepo,
    hostedHost,
    hostedSignIn,
    hostedReconnects,
  ]);

  // The preview card's own state, deliberately apart from the click path's
  // `resolving`: hovering a reference must never flip the body's cursors — the
  // card's skeleton is the whole busy affordance for a hover.
  const [cardTarget, setCardTarget] = useState<MarkdownRefTarget | null>(null);
  // Which anchor the card belongs to: the pointer routes compare against it, and
  // the `aria-describedby` effect writes to it. Never the card's geometry —
  // reopening on the SAME element is a state no-op, so a rect derived from it
  // would survive a scroll the reference has already moved under.
  const [cardAnchor, setCardAnchor] = useState<HTMLAnchorElement | null>(null);
  // Measured at each open instead (a fresh DOMRect every time, so the positioner
  // always re-resolves), and kept through the close so the exit animation plays
  // where the card was. The focus route measures a frame late — see the pending
  // frame below — because Tab scrolls its target into view after firing focus.
  const [cardRect, setCardRect] = useState<DOMRect | null>(null);
  const cardTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The focus route's pending open, held so a blur or a re-parse can cancel it
  // rather than measuring an anchor that is gone or no longer where it was.
  const cardFrame = useRef<number | null>(null);
  // WHICH reference the pointer claims: the anchor it rests on, or the open
  // card's own anchor while it rests inside the popup. Null is no claim. The
  // blur path must not close a card the mouse owns, and only the anchor's
  // identity can tell that apart from a claim on some unrelated reference.
  const cardPointerAnchor = useRef<HTMLAnchorElement | null>(null);
  // Built once: the latch compares bodies by this object's identity, so it has
  // to outlive every render.
  const [card] = useState<CardOwner>(() => ({
    timer: cardTimer,
    frame: cardFrame,
    pointerAnchor: cardPointerAnchor,
    setTarget: setCardTarget,
  }));
  const cardId = useId();
  const bodyRef = useRef<HTMLDivElement>(null);
  // A drawn diagram that comes back into the body already loaded gets the
  // marks its `load` would have given it here.
  const markDiagram = (img: HTMLImageElement) => {
    const root = bodyRef.current;
    if (root)
      reconcileLightboxImage(img, root, (v) =>
        ownsImageUrl(v, hostedHost ?? null),
      );
  };
  useCodeCopy(bodyRef, htmlProp, streaming, rescueFocus);
  useMermaidBlocks(bodyRef, htmlProp, rescueFocus, streaming, markDiagram);
  // Null is closed. The viewer copies src strings rather than nodes, so this
  // holds nothing a re-parse could detach; retaining the last set keeps the
  // close fade from playing over an empty field.
  const [lightbox, setLightbox] = useState<{
    images: LightboxImage[];
    index: number;
  } | null>(null);
  const shownLightbox = useRetained(lightbox);

  // A re-parse replaces every injected anchor (a fence's lazy highlight.js
  // upgrade re-runs it), so an open card would track a detached node, and a
  // viewer opened from the old body no longer describes what's on screen.
  // The anchor and its rect deliberately survive: clearing the rect here would
  // drop the closing card to the origin mid-fade, and the next `showCard`
  // overwrites both anyway.
  // `html` is the trigger, not a value this reads — same shape as the parse memo.
  // biome-ignore lint/correctness/useExhaustiveDependencies: html is the intentional reset trigger
  useEffect(() => {
    closeCardNow();
    setLightbox(null);
    // Unmount (or another re-parse) must drop the claim too: a body that still
    // held it would tear down whichever card claims it next.
    return () => {
      cancelTimer(cardTimer);
      cancelFrame(cardFrame);
      releaseCard(card);
    };
  }, [html]);

  // A settle or release changes what the staged source resolves under the same
  // text (a failed image's name leaves the row; an ended draft's or a released
  // hold's URLs are revoked), so a viewer holding src copies closes. A
  // held row's full-success settle resolves every name to the same URL, an
  // equal snapshot, so an open viewer stays.
  // biome-ignore lint/correctness/useExhaustiveDependencies: stagedState is the intentional reset trigger
  useEffect(() => {
    setLightbox(null);
  }, [stagedState]);

  // The card is pinned to the rect its anchor had when it opened, so anything
  // that moves the reference strands it: the hover routes end at the pointer
  // leaving, but a focused one would sit at stale coordinates while its
  // reference scrolls away. Capture-phase, since a pane's scroll doesn't bubble.
  // The listeners go on a frame late even though the focus route already opens a
  // frame late: Tab's scroll-into-view can land in that same frame, and closing
  // on the very scroll the rect was measured after would shut the card on
  // arrival.
  useEffect(() => {
    if (cardTarget === null) return;
    let subscribed = false;
    const close = () => {
      cancelTimer(cardTimer);
      // The claim describes the card that just closed; a lingering one would
      // block the blur path from closing the NEXT card (pointerover re-arms it).
      cardPointerAnchor.current = null;
      setCardTarget(null);
      // Released explicitly rather than through `resetCard`, which would also
      // cancel a pending focus-open — one measuring AFTER this scroll, so it
      // opens at a rect that is still good.
      releaseCard(card);
    };
    const raf = requestAnimationFrame(() => {
      subscribed = true;
      window.addEventListener("scroll", close, true);
      window.addEventListener("resize", close);
    });
    return () => {
      cancelAnimationFrame(raf);
      if (!subscribed) return;
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [cardTarget, card]);

  // The open card describes its anchor. Set on the node rather than rendered:
  // the anchor is injected HTML, same as the image affordances below. The
  // cleanup covers both a close and a swap to another anchor.
  useEffect(() => {
    if (!cardAnchor || !cardTarget) return;
    cardAnchor.setAttribute("aria-describedby", cardId);
    return () => cardAnchor.removeAttribute("aria-describedby");
  }, [cardAnchor, cardTarget, cardId]);

  // Qualifying images become focus targets in place. Natural size is only known
  // once an image has loaded, so every image gets a `load` listener AND an
  // immediate attempt: the two orders (already decoded, or decoding past this
  // commit) both have to land, and marking is idempotent, so the overlap is
  // free. The listeners come off with the body that owns them.
  // biome-ignore lint/correctness/useExhaustiveDependencies: html is the intentional re-walk trigger
  useEffect(() => {
    const root = bodyRef.current;
    if (!root) return;
    const offs: (() => void)[] = [];
    // A link that won't open shows the help cursor (its card IS how you learn
    // why), so it can't read as a normal pointer link. Keyed on `anyTarget`, not
    // `linkTarget`: a rendered `#123`/`@user` carries `href="#"`, which the
    // classifier alone reads as a fragment — the reference arm has to win here
    // exactly as it does for the card and the click.
    // Marking is two-directional because forge context arrives async: a body
    // with no reference syntax re-parses to an IDENTICAL html string, so these
    // same nodes persist and a mark set while `hasRefs` was false must come off.
    // A fragment whose section exists is NOT dead — the walk refines that
    // verdict with document knowledge the classifier has no access to, by the
    // same test the dispatch runs at click time, so the cursor agrees with what
    // clicking does.
    for (const a of root.querySelectorAll("a")) {
      const target = anyTarget(a);
      if (target?.kind === "inert" && !fragmentSection(target))
        a.dataset.inertLink = "";
      else delete a.dataset.inertLink;
    }
    const owns: Owns = (v) => ownsImageUrl(v, hostedHost ?? null);
    for (const img of root.querySelectorAll("img"))
      markLightboxImage(img, owns);
    // Delegated in capture (`load` and `error` don't bubble), so an image the
    // image loader refreshes, or puts back in place of a caption, is reconciled
    // each time its src settles.
    const onSettle = (e: Event) => {
      if (e.target instanceof HTMLImageElement)
        reconcileLightboxImage(e.target, root, owns);
    };
    for (const type of ["load", "error"]) {
      root.addEventListener(type, onSettle, true);
      offs.push(() => root.removeEventListener(type, onSettle, true));
    }
    // Expanding a `<details>` qualifies the images inside it, which nothing else
    // re-evaluates — a click would open one the keyboard could never reach.
    // `toggle` doesn't bubble, so the root only sees it in capture.
    const onToggle = () => {
      for (const img of root.querySelectorAll("img"))
        markLightboxImage(img, owns);
    };
    root.addEventListener("toggle", onToggle, true);
    offs.push(() => root.removeEventListener("toggle", onToggle, true));
    return () => {
      for (const off of offs) off();
    };
  }, [html, hasRefs, hostedHost]);

  /** Open the viewer on `img`, with every other qualifying image in the body
   *  behind its prev/next. Any hover intent in flight is dropped: a card opening
   *  over the viewer would be positioned against a body the user can't see. */
  function openLightbox(img: HTMLImageElement) {
    const root = bodyRef.current;
    if (!root) return;
    const imgs = lightboxImagesIn(root);
    const index = imgs.indexOf(img);
    if (index < 0) return;
    closeCardNow();
    const owns: Owns = (v) => ownsImageUrl(v, hostedHost ?? null);
    setLightbox({
      images: imgs.map((i) => toLightboxImage(i, owns)),
      index,
    });
  }

  /** Drop the card and every intent behind it — the open one, a pending hover
   *  timer, and a pending focus frame. Every path that takes the user somewhere
   *  else ends here: both anchor branches of the click dispatch, and the
   *  lightbox, which would otherwise position a card against a hidden body. */
  function closeCardNow() {
    resetCard(card);
  }

  /** The one open route — both the hover timer and the focus frame land here, so
   *  claiming the latch here is what makes the card exclusive across bodies.
   *  Re-opening this body's own card is not a takeover: `claimCard` tears down
   *  the previous holder only when it is a different one. */
  function showCard(anchor: HTMLAnchorElement, target: MarkdownRefTarget) {
    claimCard(card);
    cancelTimer(cardTimer);
    setCardAnchor(anchor);
    setCardRect(anchor.getBoundingClientRect());
    setCardTarget(target);
  }

  /** The grace period before an open card goes: re-entering either the anchor or
   *  the popup cancels it. */
  function scheduleCardClose() {
    cancelTimer(cardTimer);
    cardTimer.current = setTimeout(() => {
      cardTimer.current = null;
      cardPointerAnchor.current = null;
      setCardTarget(null);
      releaseCard(card);
    }, CARD_CLOSE_DELAY);
  }

  function onPointerOver(e: React.PointerEvent) {
    const anchor = (e.target as HTMLElement).closest("a");
    const target = anchor && anyTarget(anchor);
    if (!anchor || !target) return;
    cardPointerAnchor.current = anchor;
    // Cancels the close armed on the way out — of the anchor itself, or of the
    // popup the pointer is coming back from.
    cancelTimer(cardTimer);
    // Re-entering the anchor a card already tracks is the whole job; reopening
    // would only restart its resolve.
    if (cardTarget && anchor === cardAnchor) return;
    // A card belonging to some OTHER anchor describes a reference the pointer
    // has already left, and it sits at that anchor — so it goes now rather than
    // lingering misplaced for the length of this one's open delay.
    if (cardTarget) setCardTarget(null);
    cardTimer.current = setTimeout(() => {
      cardTimer.current = null;
      showCard(anchor, target);
    }, CARD_OPEN_DELAY);
  }

  function onPointerOut(e: React.PointerEvent) {
    const anchor = (e.target as HTMLElement).closest("a");
    if (!anchor || !anyTarget(anchor)) return;
    // Crossing into the card is not leaving it. The popup portals outside this
    // wrapper, so the browser reports the move as a plain pointerout on the
    // anchor; treating that as a close would arm a timer the popup's own enter
    // has to race, and losing that race reopens from the anchor and cycles.
    if ((e.relatedTarget as Element | null)?.closest?.(CARD_POPUP_SELECTOR))
      return;
    // The pointer has left a reference for something that isn't the popup, so it
    // holds no claim on any card — including one it never opened, a sweep across
    // a reference too brief to beat the open delay.
    cardPointerAnchor.current = null;
    cancelTimer(cardTimer);
    // Only the anchor the card belongs to may close it. A card opened by
    // keyboard on another reference is not this pointer's to close — doing so
    // would leave it with no way back, the keyboard route reopening only on a
    // fresh focus.
    if (cardTarget && anchor === cardAnchor) scheduleCardClose();
  }

  function onFocusCapture(e: React.FocusEvent) {
    const anchor = (e.target as HTMLElement).closest("a");
    const target = anchor && anyTarget(anchor);
    if (!anchor || !target) return;
    // A Tab arrival is already the deliberate ask the hover delay waits for;
    // `:focus-visible` drops a click's focus, a misfire under the pointer, but
    // a script focus under keyboard modality still matches it.
    if (!anchor.matches(":focus-visible")) return;
    // Inside a popup, only a move from within it or through a Base UI focus
    // guard (from one, or during one's own focus) opens the card. Any other
    // entry from outside (null relatedTarget too) is treated as the popup's
    // opening focus or a focus return, a screen reader's cursor entering from
    // outside included; hover still opens the card.
    const host = (e.currentTarget as Element).closest(FOCUS_HOST_SELECTOR);
    if (host && !inGuardTransfer()) {
      const from = e.relatedTarget;
      const moved =
        from instanceof Element &&
        (host.contains(from) || from.hasAttribute(FOCUS_GUARD_ATTR));
      if (!moved) return;
    }
    // A frame late, so the rect is measured after the browser has scrolled this
    // anchor into view — Tab fires focus first and scrolls during the update
    // that follows, and scroll steps run before animation-frame callbacks.
    // Harmless on an engine that scrolls first, and on an anchor already in view.
    cancelFrame(cardFrame);
    cardFrame.current = requestAnimationFrame(() => {
      cardFrame.current = null;
      showCard(anchor, target);
    });
  }

  function onBlurCapture(e: React.FocusEvent) {
    const anchor = (e.target as HTMLElement).closest("a");
    if (!anchor || !anyTarget(anchor)) return;
    // A pending focus-open belongs to the anchor being blurred, so it dies here
    // whatever the pointer is doing — otherwise it would open a card for a
    // reference the keyboard has already left.
    cancelFrame(cardFrame);
    // The keyboard's claim on the card ends here — card content is
    // non-interactive, so focus cannot have moved into it. What survives is a
    // pointer claim on THIS card: the pointer resting on the card's own anchor,
    // or inside the popup (which claims that same anchor). A claim on some other
    // reference is not a reason to keep this card, which is how a keyboard card
    // on B closes while the mouse sits on A.
    const claim = cardPointerAnchor.current;
    if (claim !== null && claim === cardAnchor) return;
    cancelTimer(cardTimer);
    setCardTarget(null);
    // Released explicitly, not via `resetCard`: a pointer claim on some OTHER
    // reference has to survive this close (that is what lets a keyboard card on
    // B close while the mouse rests on A).
    releaseCard(card);
  }

  /**
   * The reference this anchor addresses, or null when it isn't one this body can
   * act on. The sanitizer leaves `data-ref` on this renderer's anchors alone;
   * the kind is still checked against THIS forge's row and every value against
   * the grammar the renderer emits. Synchronous because the click handler
   * decides whether to claim the event on its answer.
   */
  function refTarget(anchor: HTMLAnchorElement): MarkdownForgeTarget | null {
    if (!refs) return null;
    const kind = anchor.dataset.ref;
    if (!isEmittableRefKind(refs.provider, kind)) return null;
    if (kind === "user") {
      const user = anchor.dataset.refUser;
      return isValidRefUser(user) ? ({ kind, user } as const) : null;
    }
    const refNum = anchor.dataset.refNum;
    return isValidRefNum(refNum)
      ? ({ kind, number: Number(refNum) } as const)
      : null;
  }

  /** Whatever this anchor opens a preview card for. A forge reference wins over
   *  the link it also is — a rendered `#12` carries an href too, and its card
   *  describes the item, not the URL. Every hover and focus route reads this
   *  one answer, so the card opens on the same set of anchors either way. */
  function anyTarget(anchor: HTMLAnchorElement): MarkdownRefTarget | null {
    return refTarget(anchor) ?? linkTarget(anchor, hasRefs);
  }

  /** The element a fragment target actually addresses in THIS body, or null. The
   *  one refinement the classifier can't make: it never sees the document, and a
   *  body's own raw HTML can carry `<h2 id="x">` (sanitized to the prefixed id).
   *  The cursor walk and the click dispatch both ask HERE, so a fragment that
   *  scrolls can never render as a dead link. */
  function fragmentSection(
    target: MarkdownRefTarget | null,
  ): HTMLElement | null {
    if (target?.kind !== "inert" || target.variant !== "fragment") return null;
    const root = bodyRef.current;
    const raw = target.href.slice(1);
    if (!root || !raw) return null;
    // Only the prefixed form, which only a body's element carries.
    const prefixed = (id: string) =>
      root.querySelector<HTMLElement>(`#${CSS.escape(BODY_ID_PREFIX + id)}`);
    // A link copied from GitHub names the prefixed id itself.
    const byId = (id: string) =>
      prefixed(id) ??
      (id.startsWith(BODY_ID_PREFIX)
        ? prefixed(id.slice(BODY_ID_PREFIX.length))
        : null);
    // Native fragment navigation tries the id exactly as written FIRST, then
    // percent-decoded (measured against a real browser, both ids present and
    // each alone) — so `#caf%C3%A9` finds `id="caf%C3%A9"` before `id="café"`.
    const asWritten = byId(raw);
    if (asWritten) return asWritten;
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      // Not an encoding at all (`id="50%"` is a legal id) — nothing to fall back to.
      return null;
    }
    return decoded === raw ? null : byId(decoded);
  }

  /** Navigate to whatever a validated reference target points at. */
  async function openRef(target: MarkdownForgeTarget) {
    if (!refs) return;
    const { repoPath, lens } = refs;
    const { kind } = target;
    if (kind === "user") {
      const { user } = target;
      setResolving(true);
      try {
        // Origin off the repo's web URL, so this needs no separate host table —
        // github.com and GitLab (including self-managed) resolve from the origin
        // remote directly; GitHub Enterprise still round-trips through `gh`. An
        // instance served under a path prefix loses that prefix here.
        const origin = new URL(await forgeRepoUrl(repoPath)).origin;
        await openExternalUrl(`${origin}/${encodeURIComponent(user)}`);
      } catch (e) {
        toastError(e);
      } finally {
        setResolving(false);
      }
      return;
    }
    const { number } = target;
    // Fire-time reads of stable store actions: subscribing would put a listener
    // per action on every rendered body, most of which never carry a reference.
    // Both open through their align: a list's state tab can't contain every PR
    // or issue a body links to, so the panel resolves the real state and aligns.
    // Each opener marks the select it makes as a link hop, so Back returns here.
    const { selectPrWithAlign, selectIssueWithAlign, setRepoTab, markLinkHop } =
      useUiStore.getState();
    const openPr = () => {
      markLinkHop();
      selectPrWithAlign({ kind: "remote", id: String(number) });
      setRepoTab("pulls");
    };
    const openIssue = () => {
      markLinkHop();
      selectIssueWithAlign({ kind: "remote", id: String(number) });
      setRepoTab("issues");
    };
    // GitLab's two kinds skip the lens check below: the origin/upstream lens is
    // GitHub-fork-only, so a mismatch can't arise here.
    if (kind === "mr") {
      openPr();
      return;
    }
    if (kind === "issue") {
      openIssue();
      return;
    }
    // selectPr/selectIssue hand over a bare number that the destination view
    // resolves under the repo's ACTIVE lens, so a body rendered under the other
    // one (a local view, or any surface pinned to origin) can only reach the
    // right item by leaving the app. Read through the same gate as useRepoLens;
    // until all of its inputs have answered its lens is a default, so the
    // browser takes the click then too.
    const activeLens = cachedRepoLens(queryClient, repoPath);
    if (
      activeLens !== lens ||
      !cachedLensInputsComplete(queryClient, repoPath)
    ) {
      setResolving(true);
      try {
        const details = await queryClient.fetchQuery(
          issueDetailsOptions(repoPath, number, lens),
        );
        await openExternalUrl(details.url);
      } catch (e) {
        toastError(e);
      } finally {
        setResolving(false);
      }
      return;
    }
    // GitHub's `#N` addresses one number space, so the kind resolves here — by
    // the same two steps the preview card takes, off the same helpers.
    const cached = cachedRefKind(queryClient, repoPath, lens, number);
    if (cached === "pr") {
      openPr();
      return;
    }
    if (cached === "issue") {
      openIssue();
      return;
    }
    // The lookup outlives the click, which claims its own epoch so a newer click
    // or navigation strands it; it navigates only while the body is still
    // mounted, on that epoch, repo and lens. (The browser-only arms need none.)
    useUiStore.getState().noteUserInteraction();
    const clickEpoch = useUiStore.getState().interactionEpoch;
    setResolving(true);
    try {
      const issue = await queryClient.fetchQuery(
        issueDetailsOptions(repoPath, number, lens),
      );
      const live = useUiStore.getState();
      const liveLens = cachedRepoLens(queryClient, repoPath);
      if (
        !mountedRef.current ||
        live.interactionEpoch !== clickEpoch ||
        live.repoPath !== repoPath ||
        liveLens !== lens
      )
        return;
      if (!cachedLensInputsComplete(queryClient, repoPath)) {
        await openExternalUrl(issue.url);
        return;
      }
      if (isPullRefUrl(issue.url)) openPr();
      else openIssue();
    } catch (e) {
      toastError(e);
    } finally {
      setResolving(false);
    }
  }

  /** Open a repository-relative href on the forge. The base is built at click
   *  time off the repo's web URL — a local `origin`-remote parse for github.com
   *  and GitLab (including self-managed), a `gh` round-trip for GitHub
   *  Enterprise and the `upstream` lens — so this needs no separate host table.
   *  The origin gate is a backstop under the classifier, not a duplicate: only a
   *  URL still on the repo's own host is opened, and the scheme test rides with
   *  it because opaque origins compare equal. */
  async function openRepoFile(path: string) {
    if (!refs) return;
    const { repoPath, provider, lens } = refs;
    setResolving(true);
    try {
      // Through the body's OWN lens: a fork's body rendered under `upstream`
      // names paths that live in the parent, not in the fork.
      const repoUrl = (await forgeRepoUrl(repoPath, lens)).replace(
        TRAILING_SLASH,
        "",
      );
      const base = `${repoUrl}/${BLOB_PATH[provider]}`;
      // `path` arrives already stripped and normalized by the classifier — the
      // one string both it and this resolver judge.
      const resolved = new URL(path, base);
      if (
        (resolved.protocol === "http:" || resolved.protocol === "https:") &&
        resolved.origin === new URL(base).origin
      ) {
        await openExternalUrl(resolved);
      }
    } catch (e) {
      toastError(e);
    } finally {
      setResolving(false);
    }
  }

  /** Every anchor branch of the dispatch: a forge reference navigates in-app,
   *  and every other anchor obeys `linkTarget` — the same verdict the card
   *  opens on, so the two can't admit different sets. The reference branch
   *  claims the event only for a target that fully validates, so a `data-ref`
   *  this renderer didn't emit falls through to its href like any other link. */
  function dispatchAnchor(
    e: React.MouseEvent,
    anchor: HTMLAnchorElement,
    /** True on the middle-click route, which suppresses rather than activates:
     *  a reference's in-app navigation is a primary action, and firing it from
     *  the third button would move the view the user meant to leave alone. */
    aux: boolean,
  ) {
    const target = refTarget(anchor);
    if (target) {
      e.preventDefault();
      if (aux) return;
      // Same reason as the link branches below: `@user` and the cross-lens
      // number path both hand off to the system browser, and the in-app ones
      // switch the view out from under the card either way.
      closeCardNow();
      void openRef(target);
      return;
    }
    // No href at all is not a link and keeps whatever the anchor already did.
    // Every real href is claimed, `href=""` included — marked emits that for
    // `[a]()`, and its default navigation reloads the app's own document.
    // Claimed BEFORE the classifier and the async resolve behind it, so the
    // webview can never navigate while one is in flight.
    if (anchor.getAttribute("href") === null) return;
    e.preventDefault();
    const link = linkTarget(anchor, hasRefs);
    if (!link) return;
    // A fragment that resolves in this body scrolls to its section; one that
    // names nothing (marked's own headings carry no ids) falls through to the
    // inert card, whose "Points to a section of this page" reads true either
    // way. Never on the aux route, which suppresses rather than activates.
    const section = aux ? null : fragmentSection(link);
    if (section) {
      section.scrollIntoView({ block: "start" });
      // Native fragment navigation moves the sequential-focus start to the
      // target, so Tab continues from the section, not from the link. Only a
      // non-focusable one is made programmatically focusable (assigning to an
      // element already in the tab order would take it out), and preventScroll
      // keeps focus from re-doing the scroll just performed.
      if (section.tabIndex < 0) section.tabIndex = -1;
      section.focus({ preventScroll: true });
      return;
    }
    // An inert link is claimed (the preventDefault above) but opens nothing —
    // its card is the whole affordance. Everything the classifier admits to a
    // destination opens; the rest stays put with an explanation.
    if (link.kind === "inert") return;
    // The system browser takes focus from here, so a card that is open (or one
    // frame from opening) would hang over an app the user has left.
    closeCardNow();
    if (link.kind === "external") void openExternalUrl(link.href);
    else void openRepoFile(link.path);
  }

  // Event delegation over the rendered body: anchors first, then an unlinked
  // image big enough to be worth seeing opens fullscreen. An image under an
  // anchor stays that anchor's, which is what makes the image branch last.
  function onClick(e: React.MouseEvent) {
    const el = e.target as HTMLElement;
    const anchor = el.closest("a");
    if (anchor) {
      dispatchAnchor(e, anchor, false);
      return;
    }
    const img = el.closest("img");
    if (img && isLightboxImage(img)) {
      e.preventDefault();
      openLightbox(img);
    }
  }

  /** A middle click's default open rides `auxclick`, which never fires `click` —
   *  so the anchor dispatch has to be reachable from here too, or every branch
   *  it claims would navigate the webview on the third button. The image branch
   *  has no middle-click behavior to displace. */
  function onAuxClick(e: React.MouseEvent) {
    if (e.button !== 1) return;
    const anchor = (e.target as HTMLElement).closest("a");
    if (anchor) dispatchAnchor(e, anchor, true);
  }

  /** The image branch's keyboard twin — the anchors above are real links and
   *  already answer Enter themselves. */
  function onKeyDown(e: React.KeyboardEvent) {
    if (hasChordModifier(e)) return;
    if (e.key !== "Enter" && e.key !== " ") return;
    const img = (e.target as HTMLElement).closest("img");
    if (!img || !isLightboxImage(img)) return;
    // Space would scroll the pane out from under the image otherwise.
    e.preventDefault();
    openLightbox(img);
  }

  return (
    <>
      <div
        ref={bodyRef}
        onClick={onClick}
        onAuxClick={onAuxClick}
        onKeyDown={onKeyDown}
        onPointerOver={onPointerOver}
        onPointerOut={onPointerOut}
        onFocusCapture={onFocusCapture}
        onBlurCapture={onBlurCapture}
        // The cursor can't reach a keyboard or screen-reader user; aria-busy is
        // the same signal for them.
        aria-busy={resolving}
        className={cn(
          // outline-none: the image loader may make the root a focus target.
          "markdown-body text-xs/relaxed break-words outline-none",
          BODY_CLIP,
          // Margins collapse at the edges so previews/comments have no leading or
          // trailing gap (matches GitHub's rendered-markdown reset).
          "[&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
          // Heading scale with GitHub-style underlines on h1/h2 for clear hierarchy.
          "[&_h1]:mt-5 [&_h1]:mb-3 [&_h1]:border-b [&_h1]:border-border [&_h1]:pb-1.5 [&_h1]:font-heading [&_h1]:text-xl [&_h1]:font-semibold",
          "[&_h2]:mt-5 [&_h2]:mb-3 [&_h2]:border-b [&_h2]:border-border [&_h2]:pb-1.5 [&_h2]:font-heading [&_h2]:text-lg [&_h2]:font-semibold",
          "[&_h3]:mt-4 [&_h3]:mb-2 [&_h3]:font-heading [&_h3]:text-base [&_h3]:font-semibold",
          "[&_h4]:mt-4 [&_h4]:mb-2 [&_h4]:font-heading [&_h4]:text-sm [&_h4]:font-semibold",
          "[&_h5]:mt-4 [&_h5]:mb-2 [&_h5]:font-heading [&_h5]:text-xs [&_h5]:font-semibold",
          "[&_h6]:mt-4 [&_h6]:mb-2 [&_h6]:font-heading [&_h6]:text-xs [&_h6]:font-semibold [&_h6]:text-muted-foreground",
          "[&_p]:my-2.5 [&_ul]:my-2.5 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-2.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-1",
          // Nested lists hug their parent item rather than opening a full gap.
          "[&_li_ul]:my-1 [&_li_ol]:my-1",
          "[&_a]:cursor-pointer [&_a]:text-primary [&_a]:underline [&_a]:underline-offset-2 [&_a:hover]:text-foreground",
          // AFTER the anchor block, not before: tw-merge keeps the later of two
          // `[&_a]:cursor-*` classes, so listing this first leaves the anchor on
          // cursor-pointer and the busy state invisible where the pointer actually is.
          resolving && "cursor-progress [&_a]:cursor-progress",
          // A link that won't open shows the help cursor, since hovering is how
          // its card explains why. After the anchor block, matching the image
          // affordance below: `a[data-inert-link]` outranks the bare `[&_a]`
          // cursor by specificity, so this wins wherever the walk marked it.
          "[&_a[data-inert-link]]:cursor-help",
          "[&_code]:rounded-none [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.85em]",
          "[&_pre]:my-2.5 [&_pre]:overflow-x-auto [&_pre]:border [&_pre]:border-border [&_pre]:bg-muted [&_pre]:p-3 [&_pre]:text-[0.85em] [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_pre_code]:text-[1em]",
          "[&_blockquote]:my-2.5 [&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground",
          "[&_hr]:my-4 [&_hr]:border-border [&_strong]:font-semibold [&_em]:italic",
          "[&_table]:my-2.5 [&_table]:block [&_table]:overflow-x-auto [&_th]:border [&_th]:border-border [&_th]:px-3 [&_th]:py-1.5 [&_th]:text-left [&_th]:font-semibold [&_td]:border [&_td]:border-border [&_td]:px-3 [&_td]:py-1.5",
          // Task lists (`- [ ]`) render as checkboxes with no bullet, like GitHub.
          "[&_input[type=checkbox]]:mr-1.5 [&_input[type=checkbox]]:align-middle [&_li:has(input[type=checkbox])]:list-none [&_li:has(input[type=checkbox])]:-ml-5",
          // Collapsible details blocks (release notes, changelogs, command lists)
          "[&_details]:my-2.5 [&_summary]:cursor-pointer [&_summary]:py-1 [&_summary]:font-medium [&_summary]:select-none",
          // Inline badges (compatibility score) and embedded previews (QR codes)
          "[&_img]:my-1 [&_img]:inline-block [&_img]:max-w-full",
          // A `width` attribute sets a real width on these, and a `nobr` never
          // wraps: BODY_CLIP hides the drawing, not the scroll range it gives the pane.
          "[&_canvas]:max-w-full [&_hr]:max-w-full [&_marquee]:max-w-full [&_table]:max-w-full [&_nobr]:whitespace-normal",
          // The zoom affordance for an image the viewer will open, keyed on the
          // attribute the marking effect sets. Authored here rather than added to
          // the element's own class list so it shares a layer with the rules
          // above and outranks the `[&_img]:` block instead of tying with it.
          "[&_img[data-lightbox]]:cursor-zoom-in [&_img[data-lightbox]]:outline-none",
          "[&_img[data-lightbox]:focus-visible]:ring-1 [&_img[data-lightbox]:focus-visible]:ring-ring/50",
          // A repository image still waiting on its read shows nothing rather
          // than its alt text; it has a src or srcset once anything loads.
          "[&_img[data-repo-src]:not([src]):not([srcset])]:hidden [&_img[data-repo-srcset]:not([src]):not([srcset])]:hidden",
          // The caption the image loader puts in place of an image it can't show.
          "[&_[data-repo-image-caption]]:inline-flex [&_[data-repo-image-caption]]:max-w-full [&_[data-repo-image-caption]]:items-center [&_[data-repo-image-caption]]:gap-1 [&_[data-repo-image-caption]]:rounded [&_[data-repo-image-caption]]:border [&_[data-repo-image-caption]]:border-border [&_[data-repo-image-caption]]:bg-muted/40 [&_[data-repo-image-caption]]:px-1.5 [&_[data-repo-image-caption]]:py-0.5 [&_[data-repo-image-caption]]:align-middle [&_[data-repo-image-caption]]:text-xs [&_[data-repo-image-caption]]:text-muted-foreground",
          "[&_[data-repo-image-caption]>svg]:size-3 [&_[data-repo-image-caption]>svg]:shrink-0 [&_[data-repo-image-caption]>span]:min-w-0 [&_[data-repo-image-caption]>span]:line-clamp-2 [&_[data-repo-image-caption]>a]:shrink-0 [&_[data-repo-image-caption]>a]:whitespace-nowrap",
          className,
        )}
        dangerouslySetInnerHTML={htmlProp}
      />
      {/* Portalled so the body div above stays its parent's ONLY in-flow child:
          the card's trigger span is always mounted, and a `space-y-*` parent
          (Tailwind compiles it to `> :not(:last-child)`) would otherwise hang a
          phantom margin off the body. Context crosses a portal, so the popup's
          own `usePanelPortalContainer()` still scopes it to the panel. */}
      {/* Unconditional: an external link previews on every surface, including
          the ones with no forge context at all (the help screen, AI output).
          The card takes `refs` only for the reference kinds, which can't arise
          without it. */}
      {createPortal(
        <MarkdownRefCard
          id={cardId}
          refs={refs}
          target={cardTarget}
          rect={cardRect}
          onOpenChange={(open) => {
            if (open) return;
            cancelTimer(cardTimer);
            cardPointerAnchor.current = null;
            setCardTarget(null);
            // Explicit release rather than `resetCard`, which would also cancel
            // a pending focus-open the dismissal never addressed.
            releaseCard(card);
          }}
          onPointerEnter={() => {
            // Inside the popup the pointer claims the card, so it claims the
            // anchor the card belongs to — the blur path compares identities.
            cardPointerAnchor.current = cardAnchor;
            cancelTimer(cardTimer);
          }}
          onPointerLeave={() => {
            cardPointerAnchor.current = null;
            scheduleCardClose();
          }}
        />,
        document.body,
      )}
      <ImageLightbox
        images={shownLightbox?.images ?? NO_IMAGES}
        index={shownLightbox?.index ?? 0}
        onIndexChange={(index) =>
          setLightbox((shown) => (shown ? { ...shown, index } : shown))
        }
        open={lightbox !== null}
        onOpenChange={(open) => {
          if (!open) setLightbox(null);
        }}
      />
    </>
  );
}
