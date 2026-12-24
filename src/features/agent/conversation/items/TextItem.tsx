import { useDeferredValue } from "react";
import { Markdown } from "@/components/markdown/markdown";
import type { Access, Item } from "@/features/agent/contract";
import { useStepScope } from "../context";
import { AgentNarration } from "./AgentNarration";
import { PictureGate } from "./PictureGate";

/** The agent's own Markdown; its pictures wait for a press. Research links to no local
 *  files, as its reports are read away from the repository. */
export function AgentText({
  text,
  access,
  streaming = false,
}: {
  text: string;
  access: Access;
  streaming?: boolean;
}) {
  const { folder } = useStepScope();
  return (
    <PictureGate text={text}>
      {(gated) =>
        access === "research" ? (
          <Markdown className="px-0.5" streaming={streaming}>
            {gated}
          </Markdown>
        ) : (
          <AgentNarration text={gated} baseDir={folder} streaming={streaming} />
        )
      }
    </PictureGate>
  );
}

/** Text that still grows is parsed whole on every delta, so typing and scrolling go
 *  first. */
export function TextItem({
  item,
  access,
  live,
}: {
  item: Extract<Item, { type: "text" }>;
  access: Access;
  /** Its turn still runs. One that broke off leaves text that is never `final`. */
  live: boolean;
}) {
  const deferred = useDeferredValue(item.text);
  const growing = live && !item.final;
  return (
    <div className="max-w-180">
      <AgentText
        text={growing ? deferred : item.text}
        access={access}
        streaming={growing}
      />
    </div>
  );
}
