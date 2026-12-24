import { PaperclipIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import {
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { useMentionAutocomplete } from "@/components/mention-autocomplete";
import type { Agent, Capabilities } from "@/features/agent/contract";
import {
  type DraftKey,
  type DraftPatch,
  useAgentStore,
  useDraft,
} from "@/features/agent/store";
import { hasContent } from "@/features/agent/store/drafts";
import { useFileDrop } from "@/features/agent/store/drop";
import { useFocusOnControlsSwap } from "@/features/diff/use-hidden-trigger-focus";
import { closeBeside } from "@/features/find/find-store";
import { clampHighlight } from "@/features/shortcuts/palette-highlight";
import type { SlashCommand } from "@/lib/ai/slash";
import { fitTextareaHeight } from "@/lib/fit-textarea-height";
import { eventToBinding } from "@/lib/hotkeys/binding";
import { useSpaceAbove } from "@/lib/use-space-above";
import { cn } from "@/lib/utils";
import { addFiles, attachHold, chooseFiles } from "./attachments";
import { Chips } from "./Chips";
import {
  addReference,
  type ComposerMentions,
  type Reference,
  type ReferenceKind,
} from "./mention-source";
import { say, useBoxState } from "./pending";
import { newerEntry, olderEntry, type Recall } from "./recall";
import { SlashMenu, slashOptionId } from "./SlashMenu";
import { type Slash, slashQuery } from "./use-slash";

const MAX_HEIGHT_PX = 160;
/** The longest placeholders that fit on one line of a narrow and of a wider pane. */
const ONE_LINE = 36;
const ONE_WIDE_LINE = 56;

export interface MessageBoxHandle {
  /** Types the trigger that lists issues, or pull requests, at the caret. */
  openReferences: (kind: ReferenceKind) => void;
}

/** What the box does in the state its session is in. */
export interface BoxKeys {
  submit: (chord: "enter" | "modEnter") => void;
  /** False = Escape has nothing to leave. */
  escape: () => boolean;
}

/** Replaces the selection as typing would, so one undo takes it back. */
function typeInto(textarea: HTMLTextAreaElement, text: string): boolean {
  textarea.focus({ preventScroll: true });
  return document.execCommand?.("insertText", false, text) ?? false;
}

/** The one text field of the composer: its text, chips and menus, over a row of
 *  controls. */
export function MessageBox({
  draftKey,
  repoPath,
  mentions,
  slash,
  agent,
  capabilities,
  placeholder,
  readOnly = false,
  frozen = false,
  hold,
  entries,
  recall,
  onRecall,
  onTake,
  onType,
  keys,
  inputRef,
  describedBy,
  meaning,
  controlsKey,
  tall = false,
  aside = false,
  label = tall ? "What the agent should do" : "Message to the agent",
  onOnly,
  onReference,
  ref,
  left,
  right,
}: {
  draftKey: DraftKey;
  repoPath: string;
  mentions: ComposerMentions;
  slash: Slash;
  agent: Agent;
  capabilities: Capabilities | undefined;
  placeholder: string;
  readOnly?: boolean;
  /** What the box holds is on its way out, so nothing of it changes for now. */
  frozen?: boolean;
  /** Why a message can't go now. */
  hold: string | null;
  /** What Up walks through, oldest first. */
  entries: string[];
  recall: Recall | null;
  onRecall: (recall: Recall | null) => void;
  /** Takes the newest unsent text into an empty box; absent when there is none. */
  onTake?: () => void;
  /** Before a change of the text by the user reaches the draft; answers what changes in it
   *  along with the text. */
  onType?: (text: string) => DraftPatch;
  keys: BoxKeys;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  describedBy?: string;
  /** What the text is for, drawn right above it. */
  meaning?: ReactNode;
  /** Changes when a control that may hold focus is replaced: focus then comes here. */
  controlsKey: string;
  tall?: boolean;
  /** It stands in the side chat's half of the screen. */
  aside?: boolean;
  /** The box's name. */
  label?: string;
  /** Narrows the reference list to one kind until it closes. */
  onOnly: (kind: ReferenceKind | null) => void;
  /** One was picked from the list; it joins the draft by itself. */
  onReference?: (reference: Reference) => void;
  ref?: RefObject<MessageBoxHandle | null>;
  left: ReactNode;
  right: ReactNode;
}) {
  const draft = useDraft(draftKey);
  const setDraft = useAgentStore((s) => s.setDraft);
  const { notice: said, held } = useBoxState(draftKey);
  const notice = said ?? held;
  const queryClient = useQueryClient();
  const listId = useId();
  const noticeId = useId();
  const text = recall?.text ?? draft.text;
  const attaching = attachHold(capabilities, agent);
  const isLocked = readOnly || frozen;

  // A reason goes when it stops being one, or is another by now.
  useEffect(() => {
    if (held !== null && held !== hold) say(draftKey, null);
  }, [held, hold, draftKey]);

  // ------------------------------------------------------------ the text

  /** While the mention list writes its pick: what stands behind the caret. */
  const picking = useRef<string | null>(null);

  function change(next: string) {
    const along = onType?.(next);
    onRecall(null);
    setDraft(draftKey, { ...along, text: next });
    say(draftKey, null);
    if (picking.current === null) return;
    const upToPick = next.slice(0, next.length - picking.current.length);
    // Only where the list opens on one: `notes#42` is a file.
    const token = /(?:^|\s)([#!][0-9]+)[ ]?$/.exec(upToPick)?.[1];
    const reference = token && mentions.referenceOf(token);
    if (!reference) return;
    void addReference(
      queryClient,
      draftKey,
      { repoPath, lens: mentions.lens },
      reference,
    );
    onReference?.(reference);
  }

  useFocusOnControlsSwap(controlsKey, inputRef);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the height follows the text.
  useLayoutEffect(() => {
    if (inputRef.current) fitTextareaHeight(inputRef.current, MAX_HEIGHT_PX);
  }, [text, inputRef]);
  // A narrower box, or the app's font arriving, wraps the same text onto more lines.
  useEffect(() => {
    const textarea = inputRef.current;
    if (!textarea) return;
    const fit = () => fitTextareaHeight(textarea, MAX_HEIGHT_PX);
    void document.fonts?.ready.then(fit);
    let width = textarea.clientWidth;
    const observer = new ResizeObserver(() => {
      if (textarea.clientWidth === width) return;
      width = textarea.clientWidth;
      fit();
    });
    observer.observe(textarea);
    return () => observer.disconnect();
  }, [inputRef]);

  // ------------------------------------------------------------ the menus

  const mention = useMentionAutocomplete({
    mentions: mentions.source,
    textareaRef: inputRef,
    value: text,
    onChange: change,
    suspended: isLocked,
  });
  const menuOpen = mention.textareaProps?.["aria-controls"] !== undefined;
  useEffect(() => {
    if (!menuOpen) onOnly(null);
  }, [menuOpen, onOnly]);

  const [slashTyped, setSlashTyped] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const query = slashTyped && !isLocked && !recall ? slashQuery(text) : null;
  const commands = query === null ? [] : slash.matching(query);
  const active = clampHighlight(slashIndex, commands.length);
  const [anchorRef, place] = useSpaceAbove<HTMLDivElement>(query !== null);

  function pickCommand(command: SlashCommand) {
    setSlashTyped(false);
    change(command.action === "clear" ? "" : `/${command.name} `);
    inputRef.current?.focus({ preventScroll: true });
  }

  /** The `/` list's keys; false = the key isn't its. */
  function slashKey(e: KeyboardEvent): boolean {
    if (query === null) return false;
    if (eventToBinding(e) === "escape") {
      setSlashTyped(false);
      return true;
    }
    const isTab = eventToBinding(e) === "tab";
    const { length } = commands;
    if (length === 0) return isTab;
    if (isTab || eventToBinding(e) === "enter") {
      pickCommand(commands[active]);
      return true;
    }
    const isUp = eventToBinding(e) === "up";
    if (!isUp && eventToBinding(e) !== "down") return false;
    setSlashIndex((active + (isUp ? length - 1 : 1)) % length);
    return true;
  }

  const handle: MessageBoxHandle = {
    openReferences: (kind) => {
      const trigger = mentions.triggerFor(kind);
      const textarea = inputRef.current;
      if (!trigger || !textarea) return;
      onOnly(kind);
      const at = textarea.selectionStart;
      const typed = `${/[^ \n\t]$/.test(text.slice(0, at)) ? " " : ""}${trigger}`;
      if (typeInto(textarea, typed)) return;
      const next =
        text.slice(0, at) + typed + text.slice(textarea.selectionEnd);
      change(next);
      mention.sync(next, at + typed.length);
    },
  };
  useLayoutEffect(() => {
    if (ref) ref.current = handle;
  });

  // ------------------------------------------------------------ the keys

  /** Up and Down through what was sent before; false = the caret moves. */
  function recallKey(e: KeyboardEvent<HTMLTextAreaElement>): boolean {
    const { selectionStart, selectionEnd } = e.currentTarget;
    if (eventToBinding(e) === "up") {
      const isOnFirstLine =
        selectionStart === selectionEnd &&
        !text.slice(0, selectionStart).includes("\n");
      // A key held down brings one text, not whatever comes before it too.
      if (e.repeat && !recall) return isOnFirstLine;
      if (onTake && !recall && !hasContent(draft)) {
        onTake();
        return true;
      }
      const older = olderEntry(entries, recall);
      if (!older || (!recall && !isOnFirstLine)) return false;
      onRecall(older);
      return true;
    }
    if (!recall || eventToBinding(e) !== "down") return false;
    onRecall(newerEntry(entries, recall));
    return true;
  }

  /** What Escape leaves once no list is open: the find bar of this conversation first. */
  function escapeKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (!closeBeside(e.currentTarget) && (isLocked || !keys.escape())) return;
    e.preventDefault();
    e.stopPropagation();
  }

  // A key the input method owns is no chord here, and the mention list notes it.
  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (isLocked) {
      if (eventToBinding(e) === "escape") escapeKey(e);
      // Says why nothing happens.
      if (frozen && !readOnly && eventToBinding(e) === "enter" && !e.repeat)
        keys.submit("enter");
      return;
    }
    if (slashKey(e)) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    picking.current = text.slice(e.currentTarget.selectionStart);
    const taken = mention.onKeyDown(e);
    picking.current = null;
    if (taken) return;
    const isSecond = eventToBinding(e) === "mod+enter";
    if (isSecond || eventToBinding(e) === "enter") {
      e.preventDefault();
      if (!e.repeat) keys.submit(isSecond ? "modEnter" : "enter");
      return;
    }
    if (eventToBinding(e) === "escape") {
      escapeKey(e);
      return;
    }
    if (recallKey(e)) e.preventDefault();
  }

  function onChange(e: ChangeEvent<HTMLTextAreaElement>) {
    const { value, selectionStart } = e.target;
    change(value);
    setSlashTyped(true);
    setSlashIndex(0);
    mention.sync(value, selectionStart ?? value.length);
  }

  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const { files, types } = e.clipboardData;
    // An office program puts a picture of the text beside the text.
    if (files.length === 0 || types.includes("text/plain") || isLocked) return;
    e.preventDefault();
    void addFiles(draftKey, [...files], attaching);
  }
  const isDropOver = useFileDrop(
    isLocked ? null : (paths) => void addFiles(draftKey, paths, attaching),
    aside ? "side" : "session",
  );

  return (
    <div
      ref={anchorRef}
      data-drop-over={isDropOver || undefined}
      className={cn(
        "flex flex-col gap-2 border border-input bg-background px-3 py-2.5 focus-within:border-ring dark:bg-input/10",
        readOnly && "bg-muted/40 dark:bg-muted/40",
        "data-drop-over:outline-2 data-drop-over:outline-ring",
      )}
    >
      <textarea
        {...mention.textareaProps}
        ref={inputRef}
        data-agent-composer-input=""
        aria-label={label}
        aria-describedby={
          [describedBy, notice ? noticeId : null].filter(Boolean).join(" ") ||
          undefined
        }
        {...(query === null
          ? {}
          : {
              "aria-autocomplete": "list" as const,
              "aria-controls": listId,
              "aria-activedescendant":
                active < 0 ? undefined : slashOptionId(listId, active),
            })}
        rows={1}
        readOnly={isLocked}
        value={text}
        placeholder={placeholder}
        onChange={onChange}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onBlur={() => {
          mention.textareaProps?.onBlur();
          setSlashTyped(false);
        }}
        className={cn(
          "max-h-40 w-full resize-none bg-transparent text-xs leading-4.5 outline-none placeholder:text-muted-foreground short-pane:max-h-18",
          tall ? "min-h-18" : "min-h-4.5",
          placeholder.length > ONE_LINE &&
            "@max-[30rem]/composer:placeholder-shown:min-h-9",
          placeholder.length > ONE_WIDE_LINE &&
            "@max-[42rem]/composer:placeholder-shown:min-h-9",
        )}
      />
      {/* Drawn above the text and reached after it, so that Shift+Tab goes from the text
          straight to what is above the box. */}
      <Chips draftKey={draftKey} inputRef={inputRef} readOnly={isLocked} />
      {meaning}
      {/* A press on a row of the list writes before it bubbles here. */}
      <span
        className="contents"
        onMouseDownCapture={() => {
          picking.current = text.slice(inputRef.current?.selectionStart ?? 0);
        }}
        onMouseDown={() => {
          picking.current = null;
        }}
      >
        {mention.popover}
      </span>
      {query === null ? null : (
        <SlashMenu
          listId={listId}
          place={place}
          commands={commands}
          active={active}
          loading={slash.loading}
          query={query}
          onPick={pickCommand}
          onHover={setSlashIndex}
        />
      )}
      <p
        id={noticeId}
        role="status"
        className={cn("text-[11px] text-pretty", !notice && "sr-only")}
      >
        {notice}
      </p>
      {readOnly ? null : (
        <div className="flex flex-wrap items-center gap-1.5 border-t pt-2 @max-[30rem]/composer:gap-x-1">
          {left}
          <DisabledReasonButton
            variant="ghost"
            size="icon-xs"
            className="size-6.5 text-muted-foreground [&_svg]:size-3.5!"
            aria-label="Attach files"
            title="Attach files"
            disabled={frozen || attaching.both !== null}
            reason={frozen ? hold : attaching.both}
            onClick={() => void chooseFiles(draftKey, attaching)}
          >
            <PaperclipIcon />
          </DisabledReasonButton>
          <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
            {right}
          </div>
        </div>
      )}
    </div>
  );
}
