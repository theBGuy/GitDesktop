// Files on their way into a draft: what is refused before it is sent anywhere, and what
// the draft waits for.
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type {
  Agent,
  Attachment,
  Capabilities,
  Queued,
} from "@/features/agent/contract";
import type { DraftKey } from "@/features/agent/store";
import { attach } from "@/features/agent/store/actions";
import { AGENT_LABEL } from "@/features/agent/words/copy";
import { readTextFile } from "@/lib/git/api";
import { toastError } from "@/lib/toast";
import { isWaiting, say, startWaiting, stopWaiting, untilOff } from "./pending";
import { notesFor } from "./start-choices";

/** As the backend caps a file. */
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

/** What an agent takes less of than the engine does. KEEP IN SYNC with `IMAGE_BYTES`,
 *  `TEXT_BYTES` and `image_type` in src-tauri/src/live/opencode/server.rs, which refuses the
 *  whole message for a file past them. */
export const AGENT_LIMITS: Partial<
  Record<
    Agent,
    {
      imageBytes: number;
      textBytes: number;
      images: RegExp;
      says: { image: string; text: string };
    }
  >
> = {
  opencode: {
    imageBytes: 3_932_160,
    textBytes: 256 * 1024,
    images: /^image[/](png|jpeg|gif|webp)$/,
    says: { image: "3.75 MB", text: "256 KB" },
  },
};

const IMAGE_NAME = /[.](png|jpe?g|gif|webp|bmp)$/i;

const isText = (bytes: Uint8Array): boolean => {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
};

/** The same for a file on disk. One the engine can't read, or finds too large to, counts as no
 *  text. */
const isTextAt = (path: string): Promise<boolean> =>
  readTextFile(path).then(
    (text) => !text.includes(String.fromCharCode(0)),
    () => false,
  );

/** Why the agent can't be sent this file, though it takes some of its kind. */
function limitHold(
  { name, mime, bytes }: Pick<Attachment, "name" | "mime" | "bytes">,
  agent: Agent,
  isPlain = true,
): string | null {
  const limits = AGENT_LIMITS[agent];
  if (!limits) return null;
  const { imageBytes, textBytes, images, says } = limits;
  const refused = (what: string) =>
    `${name} can't go along: ${AGENT_LABEL[agent]} takes ${what}.`;
  if (isImageOf(name, mime))
    return bytes > imageBytes || (mime !== "" && !images.test(mime))
      ? refused(`pictures up to ${says.image} (PNG, JPEG, GIF or WebP)`)
      : null;
  return bytes > textBytes || mime === "application/pdf" || !isPlain
    ? refused(`text files up to ${says.text}`)
    : null;
}

/** Bytes from the clipboard, or a path from the file dialog, whose size only the backend
 *  can see. */
type Added = File | string;

const nameOf = (added: Added) =>
  typeof added === "string"
    ? (added.split(/[/\\]/).at(-1) ?? added)
    : added.name || "Pasted file";

const isImageOf = (name: string, mime: string) =>
  mime
    ? mime.startsWith("image/") && mime !== "image/svg+xml"
    : IMAGE_NAME.test(name);

const isImage = (added: Added) =>
  isImageOf(nameOf(added), typeof added === "string" ? "" : added.type);

/** Why the agent takes no images, no other files, or neither. */
export interface AttachHold {
  images: string | null;
  files: string | null;
  both: string | null;
  /** Whose limits one of a kind it takes is held against. */
  agent: Agent;
}

export function attachHold(
  capabilities: Capabilities | undefined,
  agent: Agent,
): AttachHold {
  if (!capabilities) {
    const wait = `Checking what ${AGENT_LABEL[agent]} can read.`;
    return { images: wait, files: wait, both: wait, agent };
  }
  const { attachments } = capabilities;
  const why = (kind: "images" | "files") =>
    attachments[kind]
      ? null
      : (notesFor(
          capabilities,
          `attachments.${kind}`,
          kind,
          "attachments",
        )[0] ?? `${AGENT_LABEL[agent]} can't read ${kind} here.`);
  const [images, files] = [why("images"), why("files")];
  return { images, files, both: images && files, agent };
}

/** Why the agent can't be sent the files a draft holds; null while it hasn't said. */
export function attachedHold(
  attachments: Attachment[],
  capabilities: Capabilities | undefined,
  agent: Agent,
): string | null {
  if (!capabilities) return null;
  const hold = attachHold(capabilities, agent);
  for (const one of attachments) {
    const why =
      hold[isImageOf(one.name, one.mime) ? "images" : "files"] ??
      limitHold(one, agent);
    if (why) return why;
  }
  return null;
}

/** Why an agent can't take over the messages that wait for the next turns. */
export function queuedHold(
  queue: Queued[],
  capabilities: Capabilities,
  agent: Agent,
): string | null {
  for (const { prompt } of queue) {
    const why = attachedHold(prompt.attachments, capabilities, agent);
    if (why)
      return `${why} A message in the queue has such a file. Send or remove that one first.`;
  }
  return null;
}

/** Adds them to the draft that was open at the call, one after the other so they keep
 *  their order. The store says why one failed. One can hang for good: taken off, it no
 *  longer holds up the next. */
export async function addFiles(
  key: DraftKey,
  added: Added[],
  hold: AttachHold,
): Promise<void> {
  const refused = new Set<string>();
  const taken: { added: Added; id: string; name: string }[] = [];
  for (const one of added) {
    const name = nameOf(one);
    const why =
      typeof one !== "string" && one.size > MAX_ATTACHMENT_BYTES
        ? `${name} is larger than 50 MB.`
        : hold[isImage(one) ? "images" : "files"];
    if (why) {
      refused.add(why);
      continue;
    }
    const id = crypto.randomUUID();
    startWaiting(key, "files", { id, label: name });
    taken.push({ added: one, id, name });
  }
  say(key, [...refused].join(" ") || null);
  const add = async ({ added: one, id, name }: (typeof taken)[number]) => {
    const isWanted = () => isWaiting(key, "files", id);
    /** What only the file itself tells. */
    const isTaken = (file: Attachment, isPlain?: boolean) => {
      const why = limitHold(file, hold.agent, isPlain);
      if (why && isWanted()) say(key, [...refused.add(why)].join(" "));
      return why === null;
    };
    try {
      const readsText = !!AGENT_LIMITS[hold.agent] && !isImage(one);
      let content: Uint8Array | undefined;
      if (typeof one !== "string") {
        content = new Uint8Array(await one.arrayBuffer());
        const file = { id, name, mime: one.type, bytes: one.size };
        if (!isTaken(file, readsText ? isText(content) : undefined)) return;
      }
      const isPlain =
        typeof one === "string" && readsText ? await isTextAt(one) : undefined;
      const source = content ? { bytes: content } : { path: one as string };
      if (isWanted())
        await attach(
          key,
          name,
          source,
          (arrived) => isWanted() && isTaken(arrived, isPlain),
        );
    } catch (error) {
      if (isWanted()) toastError(error);
    } finally {
      stopWaiting(key, "files", id);
    }
  };
  for (const one of taken)
    if (isWaiting(key, "files", one.id))
      await Promise.race([add(one), untilOff(key, "files", one.id)]);
}

export async function chooseFiles(
  key: DraftKey,
  hold: AttachHold,
): Promise<void> {
  try {
    const picked = await openDialog({ multiple: true, title: "Attach files" });
    if (picked) await addFiles(key, picked, hold);
  } catch (error) {
    toastError(error);
  }
}
