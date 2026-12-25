import type { ReactNode } from "react";
import type { Approval, Request } from "@/features/agent/contract";
import { Visible } from "@/features/agent/requests/visible";
import { clipTitleFromText } from "@/lib/clip-title";
import type { ComposerView } from "./state";
import { LineButton } from "./Workspace";

/** What a no is said to, as its card shows it. */
function Subject({ command, paths, title }: Approval) {
  const line = command
    ?.split("\n")
    .map((one) => one.trim())
    .find(Boolean);
  if (line) return <Visible text={line} as="command" />;
  return paths?.length === 1 ? (
    <Visible text={paths[0]} as="path" />
  ) : (
    <>
      “<Visible text={title} />”
    </>
  );
}

const [DECLINES, SAY_WHY] = ["Declines", ": say why"];
/** What is left of the line in whole characters, all of one width here: a cut text would
 *  leave a gap before the colon otherwise. The rest keeps the last one from being cut. */
const WHOLE_CHARS = `calc(round(down, 100cqw - ${DECLINES.length + 1 + SAY_WHY.length}ch, 1ch) + 0.1px)`;

function Sentence({ request }: { request: Request }) {
  const [before, subject, after]: ReactNode[] =
    request.type === "approval"
      ? [DECLINES, <Subject key="subject" {...request} />, SAY_WHY]
      : [
          "Answers:",
          <Visible key="subject" text={request.questions[0]?.text ?? ""} />,
          null,
        ];
  return (
    <>
      <span className="shrink-0 whitespace-pre">{before} </span>
      <span
        className="truncate font-medium"
        style={after ? { maxWidth: WHOLE_CHARS } : undefined}
        onMouseEnter={clipTitleFromText}
      >
        {subject}
      </span>
      {after ? <span className="shrink-0">{after}</span> : null}
    </>
  );
}

/** Above the text: which request it is for, with a way to make it a message. */
export function Meaning({
  id,
  about,
  hasText,
  onMessage,
}: {
  id: string;
  about: NonNullable<ComposerView["about"]>;
  hasText: boolean;
  onMessage: () => void;
}) {
  return (
    // Reached after the text, like the chips, so Shift+Tab goes straight to the card.
    <div className="order-first flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px]">
      <p id={id} className="@container flex min-w-0 flex-1 basis-40">
        {about === "gone" ? null : <Sentence request={about} />}
        {/* Always there, so that what comes into it is read out. */}
        <span role="status" className="text-pretty">
          {about === "gone"
            ? hasText
              ? "The request you wrote this for is no longer open."
              : "The request you picked is no longer open."
            : null}
        </span>
      </p>
      <LineButton onClick={onMessage}>
        {hasText ? "Make it a message" : "Write a message instead"}
      </LineButton>
    </div>
  );
}
