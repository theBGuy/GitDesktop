import {
  type Query,
  type UseQueryOptions,
  type UseQueryResult,
  useQuery,
} from "@tanstack/react-query";
import { renderableImageMime } from "@/components/markdown/markdown-images";
import { wholeFileOptions } from "@/features/diff/content-source";
import { base64Bytes } from "@/features/diff/forge-whitespace";
import { decodeBase64Bytes, type FileBytes, gitPathAtRev } from "@/lib/git/api";
import { isImmutableRev } from "@/lib/git/queries";
import { isAppError } from "@/lib/tauri/invoke";
import {
  decodeFileText,
  isLfsPointer,
  LFS_POINTER_MAX_CHARS,
} from "./file-text";
import type { Shown, ViewedFile, ViewTarget } from "./viewed-file";

const POLL_MS = 5_000;
/** A larger file is read again on focus only. */
const POLL_BELOW_BYTES = 1_000_000;
/** A closed file can hold 20 MB of text, and reading it again is cheap. */
const LOCAL_GC_MS = 60_000;
/** Longer than a local one, since reading it again is a request to the forge, and shorter than its
 *  bytes', since the decoded text and its lines are a second, larger copy. */
const FORGE_GC_MS = 5 * 60_000;
/** How often one read starts over when the path changes under it. */
const READ_ROUNDS = 3;

function viewOfBytes(file: FileBytes, path: string, shown: Shown): ViewedFile {
  // A refusal with neither a size nor a type is a picture whose header can't be read. A file of the
  // working tree that grows past the cap within one read answers the same, until it is read again.
  if (file.tooLarge && file.size === null && file.mime === null)
    return { kind: "unreadable", shown };
  if (file.tooLarge) return { kind: "tooLarge", size: file.size, shown };
  const { base64 } = file;
  if (base64 === null) throw new Error("The file came without its content.");
  const length = base64Bytes(base64);
  const size = file.size ?? length;
  const mime = renderableImageMime(file, path);
  // A pointer is asked for ahead of the image, since it stands in for one more than anything else.
  const text =
    mime === null || length <= LFS_POINTER_MAX_CHARS
      ? decodeFileText(decodeBase64Bytes(base64))
      : null;
  if (text !== null && isLfsPointer(text))
    return { kind: "lfsPointer", text, size, shown };
  if (mime !== null) return { kind: "image", base64, mime, size, shown };
  if (text === null) return { kind: "binary", size, shown };
  return { kind: "text", text, size, shown };
}

/** What sits at one local revision; null when nothing does. Where the path can change between the
 *  reads, its kind is asked again after the bytes: the byte read follows a link made meanwhile,
 *  and reads a link's target as a file's bytes at a branch that moved onto one. */
async function readLocalSide(
  target: ViewTarget,
  shown: Shown,
): Promise<ViewedFile | null> {
  const { repoPath, path, source } = target;
  const { rev } = shown;
  const canChange = rev === null || !isImmutableRev(rev);
  // The options' own function, never the shared cache entry: a poll that wrote it would redraw
  // the diff under the viewer from a file newer than its hunks.
  const read = wholeFileOptions({ repo: repoPath, source, rev, path }).queryFn;
  let lastError: unknown;
  for (let round = 0; round < READ_ROUNDS; round++) {
    const at = await gitPathAtRev(repoPath, rev, path);
    if (at === null) return null;
    const { kind } = at;
    if (kind === "link") return { kind, target: at.target, shown };
    if (kind !== "file") return { kind, shown };
    let bytes: FileBytes | null;
    try {
      bytes = await read();
    } catch (e) {
      // On disk a refusal means that the path is a link or a folder by now.
      if (rev !== null || !isAppError(e) || e.kind !== "invalidArgument")
        throw e;
      lastError = e;
      continue;
    }
    if (bytes === null) {
      if (canChange) continue;
      throw new Error("Git listed this file but has no content for it.");
    }
    if (!canChange) return viewOfBytes(bytes, path, shown);
    const after = await gitPathAtRev(repoPath, rev, path);
    if (after?.kind === "file") return viewOfBytes(bytes, path, shown);
  }
  throw lastError ?? new Error("This file keeps changing. Try again.");
}

/** A forge read has the bytes only: it can't tell a link or a submodule from a file. */
async function forgeSide(
  { repoPath, path, source }: ViewTarget,
  shown: Shown,
): Promise<ViewedFile | null> {
  const { rev } = shown;
  const read = wholeFileOptions({ repo: repoPath, source, rev, path }).queryFn;
  const bytes = await read();
  return bytes === null ? null : viewOfBytes(bytes, path, shown);
}

/** Reads `rev`, then `olderRev` when a read answered that the file isn't at `rev`: nothing is, or
 *  what took its place, a folder or a link over one of its folders. */
async function readSides(
  target: ViewTarget,
  side: (target: ViewTarget, shown: Shown) => Promise<ViewedFile | null>,
): Promise<ViewedFile> {
  const { rev, olderRev } = target;
  const current = await side(target, { rev, older: false });
  // Not a link over a folder of the working tree: git lists the files under a junction as modified
  // and those under a symlink as deleted, and the disk alone doesn't say which.
  const replaced =
    current?.kind === "folder" ||
    (current?.kind === "behindLink" && rev !== null);
  if ((current !== null && !replaced) || typeof olderRev !== "string")
    return current ?? { kind: "absent" };
  const older = await side(target, { rev: olderRev, older: true });
  if (replaced && (older?.kind === "folder" || older?.kind === "behindLink"))
    return current;
  return older ?? current ?? { kind: "absent" };
}

const readLocalFile = (target: ViewTarget) => readSides(target, readLocalSide);
const forgeViewedFile = (target: ViewTarget) => readSides(target, forgeSide);

/** Everything of a view that a reader could see change, as plain values. */
function visibleParts(view: ViewedFile): readonly unknown[] {
  if (view.kind === "absent") return [view.kind];
  const parts = [view.kind, view.shown.rev, view.shown.older];
  switch (view.kind) {
    case "text":
    case "lfsPointer": {
      // The text alone, never its lines: they follow from it, one entry each.
      const { text, encoding, bom, lossy } = view.text;
      return [...parts, view.size, encoding, bom, lossy, text];
    }
    case "image":
      return [...parts, view.size, view.mime, view.base64];
    case "binary":
    case "tooLarge":
      return [...parts, view.size];
    case "link":
      return [...parts, view.target];
    default:
      return parts;
  }
}

/** The old view when the new one reads the same, so an unchanged file redraws nothing. */
function keepSameView(old: unknown, next: unknown): unknown {
  if (old === undefined) return next;
  const before = visibleParts(old as ViewedFile);
  const after = visibleParts(next as ViewedFile);
  return before.length === after.length &&
    before.every((part, i) => part === after[i])
    ? old
    : next;
}

/** Nothing is polled before a first answer: a failed first read goes back to pending on every
 *  refetch, so a poll would make its error blink. */
function pollEvery({ state: { data } }: Query<ViewedFile>): number | false {
  if (data === undefined) return false;
  if (data.kind === "absent" || data.kind === "link") return POLL_MS;
  const size = "size" in data ? data.size : null;
  return size !== null && size < POLL_BELOW_BYTES ? POLL_MS : false;
}

/** What the file viewer shows of one path at one version. `data` keeps the last good answer
 *  through a failed refresh. */
export function useViewedFile(
  target: ViewTarget,
  enabled: boolean,
): UseQueryResult<ViewedFile> {
  const { repoPath: repo, path, rev, source, olderRev = null } = target;
  const bytes = wholeFileOptions({ repo, source, rev, path });
  // Extends the byte read's key, so whatever refreshes that read refreshes this one.
  const queryKey = [...bytes.queryKey, "viewed", olderRev];
  const immutable =
    rev !== null &&
    isImmutableRev(rev) &&
    (olderRev === null || isImmutableRev(olderRev));
  const options: UseQueryOptions<ViewedFile> =
    source === "local"
      ? {
          queryKey,
          queryFn: () => readLocalFile(target),
          networkMode: "always",
          staleTime: immutable ? Infinity : 0,
          gcTime: LOCAL_GC_MS,
          retry: bytes.retry,
          refetchInterval: rev === null ? pollEvery : false,
          refetchIntervalInBackground: true,
          structuralSharing: keepSameView,
        }
      : {
          ...bytes,
          queryKey,
          queryFn: () => forgeViewedFile(target),
          gcTime: FORGE_GC_MS,
          structuralSharing: keepSameView,
        };
  return useQuery({ ...options, enabled });
}
