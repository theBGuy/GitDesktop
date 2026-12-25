import {
  ChatTextIcon,
  type Icon,
  NoteIcon,
  PaperclipIcon,
} from "@phosphor-icons/react";
import type { ReactNode } from "react";
import type { Prompt } from "@/features/agent/contract";
import { clipTitleFromText } from "@/lib/clip-title";
import { formatBytes } from "@/lib/format-bytes";
import { baseName } from "../paths";

function Chip({
  icon: ChipIcon,
  children,
}: {
  icon: Icon;
  children: ReactNode;
}) {
  return (
    <li className="flex h-6 max-w-full min-w-0 items-center gap-1.5 bg-accent px-2 text-[11px] text-accent-foreground">
      <ChipIcon aria-hidden className="size-3 shrink-0" />
      {children}
    </li>
  );
}

/** What went along with a message, by name only: a context block's text is not the user's
 *  own words. */
function PromptChips({ prompt }: { prompt: Prompt }) {
  const { attachments, comments } = prompt;
  // Every turn of a goal carries it, and the strip above the box says it.
  const context = prompt.context.filter(({ type }) => type !== "goal");
  if (attachments.length + comments.length + context.length === 0) return null;
  return (
    <ul aria-label="Sent along" className="flex flex-wrap gap-1.5">
      {attachments.map(({ id, name, bytes }) => (
        <Chip key={id} icon={PaperclipIcon}>
          <span onMouseEnter={clipTitleFromText} className="min-w-0 truncate">
            {name}
          </span>
          <span className="shrink-0 opacity-80">{formatBytes(bytes)}</span>
        </Chip>
      ))}
      {comments.map(({ path, line, text }, index) => (
        <Chip key={index} icon={ChatTextIcon}>
          <span title={`${path}:${line}\n${text}`} className="min-w-0 truncate">
            <span className="sr-only">Comment on </span>
            {`${baseName(path)}:${line}`}
          </span>
        </Chip>
      ))}
      {context.map(({ title }, index) => (
        <Chip key={index} icon={NoteIcon}>
          <span onMouseEnter={clipTitleFromText} className="min-w-0 truncate">
            {title}
          </span>
        </Chip>
      ))}
    </ul>
  );
}

/** Something the user said, under a line that tells who or what sent it. */
export function Bubble({
  label,
  detail,
  prompt,
}: {
  label: string;
  detail?: ReactNode;
  prompt: Prompt;
}) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-x-2 text-[11px] leading-4 text-muted-foreground">
        <span className="font-medium">{label}</span>
        {detail}
      </div>
      {prompt.text && (
        <div
          dir="auto"
          className="max-w-180 bg-muted/60 px-3 py-2 text-xs leading-4.5 wrap-break-word whitespace-pre-wrap"
        >
          {prompt.text}
        </div>
      )}
      <PromptChips prompt={prompt} />
    </div>
  );
}
