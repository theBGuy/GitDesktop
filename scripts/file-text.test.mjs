// Pins the file viewer's text reader (src/features/files/file-text.ts): encodings and byte-order
// marks, binary files, lines and Git LFS pointers. The import reaches into src/ under Node's type
// stripping (the module imports types only); no install.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  decodeFileText,
  isLfsPointer,
  splitLines,
} from "../src/features/files/file-text.ts";

const utf8 = (text) => new TextEncoder().encode(text);
const utf16 = (text, littleEndian) => {
  const view = new DataView(new ArrayBuffer(text.length * 2));
  for (let i = 0; i < text.length; i++)
    view.setUint16(i * 2, text.charCodeAt(i), littleEndian);
  return new Uint8Array(view.buffer);
};
const joined = (...parts) => Uint8Array.from(parts.flatMap((p) => [...p]));
const MARK = {
  utf8: [0xef, 0xbb, 0xbf],
  le: [0xff, 0xfe],
  be: [0xfe, 0xff],
};
const NEL = String.fromCharCode(0x85);
const LINE_SEPARATOR = String.fromCharCode(0x2028);
const REPLACEMENT = String.fromCharCode(0xfffd);

test("lines end at LF or CRLF alone, and a final one adds no empty line", () => {
  for (const [text, lines] of [
    ["", []],
    ["a", ["a"]],
    ["a\n", ["a"]],
    ["\n", [""]],
    ["a\n\n", ["a", ""]],
    ["a\r\nb\r\n", ["a", "b"]],
    ["a\rb", ["a\rb"]],
    ["a\r\r\nb", ["a\r", "b"]],
    ["a\r", ["a\r"]],
    [`a${LINE_SEPARATOR}b${NEL}c\fd`, [`a${LINE_SEPARATOR}b${NEL}c\fd`]],
  ]) {
    assert.deepEqual(splitLines(text), lines, JSON.stringify(text));
    assert.deepEqual(decodeFileText(utf8(text)).lines, lines);
  }
});

test("each encoding is read with its mark taken off and remembered", () => {
  const text = "caf\u00e9 \u{1f600}\nb\n";
  for (const [name, bytes, encoding, bom] of [
    ["UTF-8", utf8(text), "utf-8", false],
    ["UTF-8 with a mark", joined(MARK.utf8, utf8(text)), "utf-8", true],
    ["UTF-16LE", joined(MARK.le, utf16(text, true)), "utf-16le", true],
    ["UTF-16BE", joined(MARK.be, utf16(text, false)), "utf-16be", true],
  ])
    assert.deepEqual(
      decodeFileText(bytes),
      {
        text,
        lines: ["caf\u00e9 \u{1f600}", "b"],
        lossy: false,
        encoding,
        bom,
      },
      name,
    );
});

test("only one mark is taken off", () => {
  const twice = decodeFileText(joined(MARK.utf8, MARK.utf8, utf8("a")));
  assert.equal(twice.text, `${String.fromCharCode(0xfeff)}a`);
});

test("UTF-16 without a mark is binary, and with one its NUL bytes are text", () => {
  const text = "plain ascii\n".repeat(2_000);
  assert.equal(decodeFileText(utf16(text, true)), null);
  assert.equal(decodeFileText(utf16(text, false)), null);
  assert.equal(decodeFileText(joined(MARK.le, utf16(text, true))).text, text);
});

test("UTF-32LE is binary, though it starts like UTF-16LE", () => {
  assert.equal(
    decodeFileText(Uint8Array.from([0xff, 0xfe, 0, 0, 0x61, 0, 0, 0])),
    null,
  );
});

test("a NUL makes a file binary within the first 8,000 bytes only", () => {
  const withNulAt = (at) => {
    const bytes = new Uint8Array(8_010).fill(0x61);
    bytes[at] = 0;
    return bytes;
  };
  assert.equal(decodeFileText(withNulAt(0)), null);
  assert.equal(decodeFileText(withNulAt(7_999)), null);
  assert.equal(decodeFileText(withNulAt(8_000)).text.length, 8_010);
});

test("bytes with no meaning are replaced, and the rest is kept", () => {
  const latin1 = decodeFileText(joined(utf8("caf"), [0xe9], utf8("\nb")));
  assert.equal(latin1.text, `caf${REPLACEMENT}\nb`);
  assert.equal(latin1.lossy, true);
  assert.equal(latin1.encoding, "utf-8");
  const odd = decodeFileText(joined(MARK.le, utf16("ab", true), [0x63]));
  assert.equal(odd.text, `ab${REPLACEMENT}`);
  assert.equal(odd.lossy, true);
});

test("an empty file is text with no lines", () => {
  assert.deepEqual(decodeFileText(new Uint8Array(0)), {
    text: "",
    lines: [],
    lossy: false,
    encoding: "utf-8",
    bom: false,
  });
});

const HEX = "0123456789abcdef".repeat(4);
const pointer = ({
  host = "git-lfs",
  ext = "",
  oid = HEX,
  size = "12345",
  end = "\n",
} = {}) =>
  `version https://${host}.github.com/spec/v1\n${ext}oid sha256:${oid}\nsize ${size}${end}`;
const isPointer = (text) => isLfsPointer(decodeFileText(utf8(text)));

test("a Git LFS pointer is recognized in every form it is written in", () => {
  for (const [name, text] of [
    ["as written", pointer()],
    ["without a final newline", pointer({ end: "" })],
    ["with the older host", pointer({ host: "hawser" })],
    ["with an extension", pointer({ ext: `ext-0-foo sha256:${HEX}\n` })],
    ["with CRLF", pointer().replaceAll("\n", "\r\n")],
  ])
    assert.equal(isPointer(text), true, name);
});

test("a text that only resembles a Git LFS pointer is not one", () => {
  for (const [name, text] of [
    ["an id one digit short", pointer({ oid: HEX.slice(1) })],
    ["text after the size", pointer({ size: "12345 bytes" })],
    ["a document that opens like one", `${pointer()}\nThat is a pointer.\n`],
    ["a document that quotes one", `A pointer:\n${pointer()}`],
    ["over the length", pointer({ size: "1".repeat(1_024) })],
    ["an empty file", ""],
  ])
    assert.equal(isPointer(text), false, name);
  const file = decodeFileText(joined(MARK.utf8, utf8(pointer())));
  assert.equal(isLfsPointer(file), false, "with a mark");
});
