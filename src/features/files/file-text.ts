// A file's bytes as text: encoding, byte-order mark, lines, Git LFS pointers. Imports types only,
// so scripts/file-text.test.mjs loads it under Node's type stripping.
import type { FileText } from "./viewed-file.ts";

/** How far a NUL is looked for: git's own rule for calling a file binary, so a file that the diff
 *  shows as text is text here too. */
const BINARY_SNIFF = 8_000;

/** Bytes with no meaning in the encoding become replacement characters, and `lossy` says so. */
function decodeAs(
  bytes: Uint8Array,
  encoding: FileText["encoding"],
): { text: string; lossy: boolean } {
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    return { text, lossy: false };
  } catch {
    return { text: new TextDecoder(encoding).decode(bytes), lossy: true };
  }
}

/** Split at LF or CRLF alone, as git, Blame and the diffs count lines: a CR on its own stays in
 *  its line. A final terminator adds no empty line. */
export function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** A file's bytes as text; null when they are binary. No encoding is guessed: without a
 *  byte-order mark it is UTF-8. */
export function decodeFileText(bytes: Uint8Array): FileText | null {
  // The mark comes first, because UTF-16 text is full of NULs.
  const utf16 =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? "utf-16le"
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? "utf-16be"
        : null;
  if (utf16 !== null) {
    const { text, lossy } = decodeAs(bytes, utf16);
    // UTF-32, or a binary file that happens to start like the mark.
    if (text.slice(0, BINARY_SNIFF).includes("\0")) return null;
    return { text, lines: splitLines(text), lossy, encoding: utf16, bom: true };
  }
  if (bytes.subarray(0, BINARY_SNIFF).includes(0)) return null;
  const { text, lossy } = decodeAs(bytes, "utf-8");
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  return { text, lines: splitLines(text), lossy, encoding: "utf-8", bom };
}

/** A pointer is ASCII, so this counts its bytes too. */
export const LFS_POINTER_MAX_CHARS = 1_024;
const LFS_POINTER =
  /^version https:\/\/(?:git-lfs|hawser)\.github\.com\/spec\/v1\r?\n(?:ext-\d-[^\r\n]*\r?\n)*oid sha256:[0-9a-f]{64}\r?\nsize \d+(?:\r?\n)?$/;

/** Whether the whole text is a Git LFS pointer; a document that quotes one is not. */
export function isLfsPointer(file: FileText): boolean {
  return (
    file.encoding === "utf-8" &&
    !file.bom &&
    !file.lossy &&
    file.text.length <= LFS_POINTER_MAX_CHARS &&
    LFS_POINTER.test(file.text)
  );
}
